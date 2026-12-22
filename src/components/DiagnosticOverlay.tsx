import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Activity, Lock, Signal, SignalLow, SignalMedium, X } from 'lucide-react';
import { connectionHealth, healthLabelKeys, type DiagnosticsSummary } from '../lib/diagnostics';
import { formatCodecLabel, normalizeCodecName, type PreferredCodec } from '../lib/displayPrefs';
import { t, type Locale } from '../lib/i18n';
import { formatBitrate, type GatewayVideoStats, type PeerMessage } from '../lib/protocol';
import { isBrowserRoute, routeLabelKeyFor } from '../lib/routeDiagnostics';
import { readSafeArea } from '../lib/safeArea';
import { useSessionStats, useTelemetry, type SessionStatsStore, type TelemetryStore } from '../lib/sessionStats';

interface DiagnosticOverlayProps {
  statsStore: SessionStatsStore;
  telemetryStore?: TelemetryStore;
  locale: Locale;
  summary?: DiagnosticsSummary;
  route: PeerMessage['route'];
  encrypted?: boolean;
  preferredCodec?: PreferredCodec;
  gatewayVideo?: GatewayVideoStats;
  onClose: () => void;
}

const DIAG_POS_STORAGE_KEY = 'rd_web_diag_pos';

function readSavedDiagPos(): { left: number; top: number } | null {
  try {
    const raw = window.localStorage.getItem(DIAG_POS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { left?: unknown; top?: unknown };
    if (typeof parsed.left === 'number' && Number.isFinite(parsed.left) &&
        typeof parsed.top === 'number' && Number.isFinite(parsed.top)) {
      return { left: parsed.left, top: parsed.top };
    }
  } catch { /* Ignore storage errors */ }
  return null;
}

const finite = (value: number | null) => value !== null && Number.isFinite(value) && value >= 0 ? value : null;

type MetricLevel = 'good' | 'normal' | 'warn' | 'bad';

function metricLevel(
  value: number | null,
  goodMax: number,
  normalMax: number,
  warnMax: number,
): MetricLevel | undefined {
  if (value === null) return undefined;
  if (value <= goodMax) return 'good';
  if (value <= normalMax) return 'normal';
  if (value <= warnMax) return 'warn';
  return 'bad';
}

export function DiagnosticOverlay({
  locale, statsStore, telemetryStore, summary: propSummary, route, encrypted, preferredCodec, gatewayVideo: propGatewayVideo, onClose,
}: DiagnosticOverlayProps) {
  const stats = useSessionStats(statsStore);
  const telemetry = useTelemetry(telemetryStore);
  const summary = telemetry?.diagSummary ?? propSummary!;
  const gatewayVideo = telemetry ? telemetry.gatewayVideo : propGatewayVideo;
  const routeLabel = t(locale, routeLabelKeyFor(route) ?? 'routeUnknown');
  const title = route === 'direct' || route === 'relay'
    ? `${routeLabel} · ${telemetry?.mediaTransport === 'webrtc' ? 'WebRTC' : 'WebSocket'}`
    : routeLabel;
  const firstSequence = useRef(summary.totalSent);
  const overlayRef = useRef<HTMLElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(readSavedDiagPos);
  const posRef = useRef(pos);
  posRef.current = pos;
  const dragRef = useRef<{
    startX: number;
    startY: number;
    originLeft: number;
    originTop: number;
  } | null>(null);

  const clampPos = (left: number, top: number) => {
    const el = overlayRef.current;
    const stage = el?.parentElement;
    if (!el || !stage) return { left, top };
    const safe = readSafeArea();
    const maxLeft = stage.clientWidth - el.offsetWidth - safe.right - 8;
    const maxTop = stage.clientHeight - el.offsetHeight - safe.bottom - 8;
    return {
      left: Math.max(safe.left + 8, Math.min(maxLeft, left)),
      top: Math.max(safe.top + 8, Math.min(maxTop, top)),
    };
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if ((event.target as HTMLElement | null)?.closest('button')) return;
    event.stopPropagation();
    const el = overlayRef.current;
    if (!el) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      originLeft: el.offsetLeft,
      originTop: el.offsetTop,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    event.stopPropagation();
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.hypot(dx, dy) >= 3 || pos !== null) {
      setPos(clampPos(drag.originLeft + dx, drag.originTop + dy));
    }
  };

  useLayoutEffect(() => {
    const el = overlayRef.current;
    const stage = el?.parentElement;
    if (!el || !stage) return;
    const keepInView = () => {
      const saved = posRef.current;
      if (!saved || !stage.clientWidth || !stage.clientHeight) return;
      const next = clampPos(saved.left, saved.top);
      if (next.left !== saved.left || next.top !== saved.top) setPos(next);
    };
    keepInView();
    const observer = new ResizeObserver(keepInView);
    observer.observe(stage);
    observer.observe(el);
    const orientation = window.screen.orientation;
    orientation?.addEventListener('change', keepInView);
    return () => {
      observer.disconnect();
      orientation?.removeEventListener('change', keepInView);
    };
  }, []);

  const handlePointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    if (!dragRef.current) return;
    event.stopPropagation();
    dragRef.current = null;
    if (posRef.current) {
      try {
        window.localStorage.setItem(DIAG_POS_STORAGE_KEY, JSON.stringify(posRef.current));
      } catch { /* Ignore storage errors */ }
    }
  };

  // The session already publishes ping/pong updates. Do not add a chart timer or
  // present the previous successful probe as the result of a pending/lost probe.
  const probe = summary.history.at(-1);
  const rtt = probe && !probe.lost && probe.seq === summary.totalSent && probe.seq > firstSequence.current
    ? finite(probe.rttMs) : null;
  const jitter = finite(summary.jitterMs);
  const resolution = stats.streamState !== 'waiting' && stats.width > 0 && stats.height > 0
    ? `${stats.width}×${stats.height}` : null;
  const formatFps = (value: number | null) => value === null ? '—' : `${Math.round(value)} ${t(locale, 'diagFramesPerSecond')}`;
  const cap = finite(stats.effectiveFps ?? null);
  const receivedFps = stats.streamState === 'waiting' ? null : finite(stats.rxFps);
  const renderedFps = stats.streamState === 'waiting' ? null : finite(stats.renderFps);
  const bitrate = stats.streamState === 'waiting' ? null : finite(stats.bitrate);
  const packetLossPct = summary.windowReceived + summary.windowLost > 0 ? Math.round(summary.packetLossPct * 10) / 10 : null;
  const packetLoss = packetLossPct !== null ? `${packetLossPct}%` : null;
  const pendingFrames = stats.inFlightFrames ?? 0;
  const decodeBacklog = pendingFrames > 0 && (stats.oldestFrameAgeMs ?? 0) >= 200;
  const decodeLatency = stats.streamState === 'waiting' ? null : finite(stats.decodeLatencyMs ?? null);
  const state = connectionHealth(telemetry?.rtt ?? 0, summary, stats, gatewayVideo?.recovering);
  const activity = t(locale, healthLabelKeys[state]);
  const statusIcons = {
    waiting: Activity, good: Signal, fair: SignalMedium, poor: SignalLow, recovering: SignalLow,
  };
  const StatusIcon = statusIcons[state];

  const rttLevel = metricLevel(rtt, 80, 180, 350);
  const lossLevel = metricLevel(packetLossPct, 0.5, 2, 8);
  const jitterLevel = metricLevel(jitter, 20, 50, 100);
  const decodeLevel = metricLevel(decodeLatency, 30, 60, 120);

  const actualCodec = stats.codec && stats.codec !== '—' ? stats.codec : null;
  const requestedCodec = preferredCodec && preferredCodec !== 'auto' ? preferredCodec : null;
  const actualCodecNorm = actualCodec ? normalizeCodecName(actualCodec) : null;
  const actualCodecLabel = actualCodecNorm ? formatCodecLabel(actualCodecNorm, '') : actualCodec;
  const codecText = !actualCodec
    ? (requestedCodec ? `${formatCodecLabel(requestedCodec, '')}…` : '—')
    : (requestedCodec && actualCodecNorm && actualCodecNorm !== requestedCodec
      ? `${actualCodecLabel} (${t(locale, 'diagCodecReq')} ${formatCodecLabel(requestedCodec, '')})`
      : actualCodecLabel);

  return (
    <aside
      ref={overlayRef}
      className="diag-overlay"
      data-testid="diagnostic-overlay"
      data-input-scope="local"
      aria-label={t(locale, 'diagTitle')}
      style={pos ?? undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div
        className="diag-header"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => { dragRef.current = null; }}
      >
        <span className="diag-status" data-testid="diag-picture-state" data-state={state}
          role="img" aria-label={activity} title={activity} tabIndex={0} data-session-notice>
          <StatusIcon size={16} aria-hidden="true" />
        </span>
        <span className="diag-route">{title}</span>
        {encrypted && (
          <span className="diag-encrypted" title={t(locale, 'diagEncrypted')} aria-label={t(locale, 'diagEncrypted')}>
            <Lock size={12} aria-hidden="true" />
          </span>
        )}
        <button type="button" className="diag-close" data-testid="diag-close" data-session-notice
          aria-label={t(locale, 'diagClose')}
          onPointerDown={event => event.stopPropagation()} onPointerMove={event => event.stopPropagation()}
          onPointerUp={event => event.stopPropagation()}
          onClick={event => { event.stopPropagation(); onClose(); }}><X size={15} /></button>
      </div>
      <dl className="diag-metrics">
        <div>
          <dt>{t(locale, 'diagResolution')}</dt>
          <dd data-testid="diag-value-resolution">{resolution ?? '—'}</dd>
        </div>
        <div>
          <dt>{t(locale, 'diagCodec')}</dt>
          <dd data-testid="diag-codec">{codecText}</dd>
        </div>
        <div>
          <dt>{t(locale, 'diagBandwidth')}</dt>
          <dd data-testid="diag-value-bitrate">{bitrate === null ? '—' : formatBitrate(bitrate)}</dd>
        </div>
      </dl>
      <dl className="diag-metrics">
        <div>
          <dt>{t(locale, 'diagRequestedFps')}</dt>
          <dd data-testid="diag-value-cap">{formatFps(cap || null)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'diagReceivedFps')}</dt>
          <dd data-testid="diag-value-received">{formatFps(receivedFps)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'diagRenderedFps')}</dt>
          <dd data-testid="diag-value-fps">{formatFps(renderedFps)}</dd>
        </div>
        <div>
          <dt>{t(locale, 'diagDecodeLatency')}</dt>
          <dd data-testid="diag-value-decode" data-level={decodeLevel}>{decodeLatency === null ? '—' : `${Math.round(decodeLatency)} ms`}</dd>
        </div>
        {decodeBacklog && (
          <div>
            <dt>{t(locale, 'diagDecodeBacklog')}</dt>
            <dd data-testid="diag-value-backlog">
              {t(locale, pendingFrames === 1 ? 'diagOneFrame' : 'diagFrameCount').replace('{count}', String(pendingFrames))}
            </dd>
          </div>
        )}
      </dl>
      <dl className="diag-metrics">
        <div data-testid="diag-rtt">
          <dt>{t(locale, isBrowserRoute(route) ? 'diagRemoteRoundTrip' : 'diagGatewayRoundTrip')}</dt>
          <dd data-testid="diag-value-rtt" data-level={rttLevel}>{rtt === null ? '—' : `${Math.round(rtt)} ms`}</dd>
        </div>
        <div>
          <dt>{t(locale, 'diagJitter')}</dt>
          <dd data-testid="diag-value-jitter" data-level={jitterLevel}>{jitter === null ? '—' : `${Math.round(jitter * 10) / 10} ms`}</dd>
        </div>
        <div>
          <dt>{t(locale, 'diagPacketLoss')}</dt>
          <dd data-testid="diag-value-loss" data-level={lossLevel}>{packetLoss ?? '—'}</dd>
        </div>
      </dl>
    </aside>
  );
}
