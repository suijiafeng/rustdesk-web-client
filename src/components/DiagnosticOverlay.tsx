import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Activity, Lock, Monitor, Signal, SignalLow, SignalMedium, X } from 'lucide-react';
import { connectionHealth, healthLabelKeys, type DiagnosticsSummary } from '../lib/diagnostics';
import { formatCodecLabel, normalizeCodecName, type PreferredCodec } from '../lib/displayPrefs';
import { t, type Locale } from '../lib/i18n';
import { DiagnosticTrends } from './DiagnosticTrends';
import { diagnosticValues } from '../lib/diagnosticTrends';
import type { GatewayVideoStats, PeerMessage } from '../lib/protocol';
import { isBrowserRoute, routeLabelKeyFor } from '../lib/routeDiagnostics';
import { readSafeArea } from '../lib/safeArea';
import { useSessionStats, useTelemetry, type SessionStatsStore, type TelemetryStore } from '../lib/sessionStats';

interface DiagnosticOverlayProps {
  mobile?: boolean;
  statsStore: SessionStatsStore;
  telemetryStore?: TelemetryStore;
  locale: Locale;
  summary?: DiagnosticsSummary;
  route: PeerMessage['route'];
  gatewayFamily?: PeerMessage['gatewayFamily'];
  gatewayTransport?: PeerMessage['gatewayTransport'];
  encrypted?: boolean;
  preferredCodec?: PreferredCodec;
  gatewayVideo?: GatewayVideoStats;
  onClose: (keyboard?: boolean) => void;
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

export function DiagnosticOverlay({
  mobile, locale, statsStore, telemetryStore, summary: propSummary, route, gatewayFamily, gatewayTransport,
  encrypted, preferredCodec, gatewayVideo: propGatewayVideo, onClose,
}: DiagnosticOverlayProps) {
  const stats = useSessionStats(statsStore);
  const telemetry = useTelemetry(telemetryStore);
  const timings = telemetry?.timings;
  const summary = telemetry?.diagSummary ?? propSummary!;
  const gatewayVideo = telemetry ? telemetry.gatewayVideo : propGatewayVideo;
  const routeLabel = t(locale, routeLabelKeyFor(route, gatewayTransport) ?? 'routeUnknown');
  const title = route === 'direct' || route === 'relay'
    ? `${routeLabel} · ${telemetry?.mediaTransport === 'webrtc' ? 'WebRTC' : 'WebSocket'}`
    : routeLabel;
  const path = telemetry?.icePath;
  const protocol = [path?.family, path?.protocol].filter(Boolean).join(' ');
  const gatewayHop = telemetry?.mediaTransport === 'webrtc' ? protocol || 'WebRTC' : 'TCP';
  const hostProtocol = route === 'direct' && gatewayTransport === 'udp-kcp' ? 'UDP/KCP' : 'TCP';
  const detail = route === 'direct' || route === 'relay'
    ? [gatewayHop, t(locale, 'routeGatewayHop'), [gatewayFamily, hostProtocol].filter(Boolean).join(' ')].join(' → ')
    : route === 'wss-relay' ? 'TCP'
    : route === 'webrtc-direct' || route === 'webrtc-relay'
      ? [path?.lan && t(locale, 'routeLanHint'), path?.family, path?.protocol,
          route === 'webrtc-direct' ? 'P2P' : 'TURN'].filter(Boolean).join(' · ')
      : '';
  const firstSequence = useRef(summary.latestProbe?.seq ?? summary.totalSent);
  const overlayRef = useRef<HTMLElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(readSavedDiagPos);
  const posRef = useRef(pos);
  posRef.current = pos;
  const dragRef = useRef<{
    pointerId: number;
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
    // A saved portrait position can otherwise land behind the landscape dock.
    const dock = stage.querySelector<HTMLElement>(':scope > .remote-tools, :scope > .remote-capsule');
    const maxTop = (dock?.offsetTop ?? stage.clientHeight - safe.bottom) - el.offsetHeight - 8;
    return {
      left: Math.max(safe.left + 8, Math.min(maxLeft, left)),
      top: Math.max(safe.top + 8, Math.min(maxTop, top)),
    };
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest('button')) return;
    event.stopPropagation();
    const el = overlayRef.current;
    if (!el) return;
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore NotFoundError on synthetic pointers
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originLeft: el.offsetLeft,
      originTop: el.offsetTop,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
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
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    dragRef.current = null;
    if (posRef.current) {
      try {
        window.localStorage.setItem(DIAG_POS_STORAGE_KEY, JSON.stringify(posRef.current));
      } catch { /* Ignore storage errors */ }
    }
  };

  const handleLostPointerCapture = (event: ReactPointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
  };

  const values = diagnosticValues(stats, summary);
  // Wait for a new probe before showing a live reading after reopening.
  if ((summary.latestProbe?.seq ?? summary.totalSent) <= firstSequence.current) values.rtt = null;
  const resolution = stats.streamState !== 'waiting' && stats.width > 0 && stats.height > 0
    ? `${stats.width}×${stats.height}` : null;
  const state = connectionHealth(telemetry?.rtt ?? 0, summary, stats, gatewayVideo?.recovering);
  const activity = t(locale, healthLabelKeys[state]);
  const statusIcons = {
    waiting: Activity, good: Signal, fair: SignalMedium, poor: SignalLow, recovering: SignalLow,
  };
  const StatusIcon = statusIcons[state];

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
      data-mobile={mobile || undefined}
      lang={locale}
      data-testid="diagnostic-overlay"
      data-input-scope="local"
      aria-label={t(locale, 'diagTitle')}
      style={pos ?? undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) onClose(true);
        }
      }}
    >
      <div
        className="diag-header"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handleLostPointerCapture}
        onLostPointerCapture={handleLostPointerCapture}
      >
        <span className="diag-status" data-testid="diag-picture-state" data-state={state}
          role="img" aria-label={activity} title={activity} tabIndex={0} data-session-notice>
          <StatusIcon size={16} aria-hidden="true" />
        </span>
        <span className="diag-route">{title}</span>
        {encrypted && !mobile && (
          <span className="diag-encrypted" title={t(locale, 'diagEncrypted')} aria-label={t(locale, 'diagEncrypted')}>
            <Lock size={12} aria-hidden="true" />
          </span>
        )}
        <button type="button" className="diag-close" data-testid="diag-close" data-session-notice
          aria-label={t(locale, 'diagClose')}
          onPointerDown={event => event.stopPropagation()} onPointerMove={event => event.stopPropagation()}
          onPointerUp={event => event.stopPropagation()}
          onClick={event => { event.stopPropagation(); onClose(event.detail === 0); }}><X size={15} /></button>
      </div>
      {detail && <div className="diag-path" data-testid="diag-path">{detail}</div>}
      <div className="diag-format">
        <Monitor size={14} aria-hidden="true" />
        <span>
          <span className="sr-only">{t(locale, 'diagResolution')} </span>
          <span data-testid="diag-value-resolution">{resolution ?? '—'}</span>
          {' · '}
          <span className="sr-only">{t(locale, 'diagCodec')} </span>
          <span data-testid="diag-codec">{codecText}</span>
        </span>
        <span>{t(locale, 'diagHistory')}</span>
      </div>
      <DiagnosticTrends
        locale={locale}
        browserRoute={isBrowserRoute(route)}
        samples={telemetry?.samples ?? []}
        targetQualityRatio={stats.targetQualityRatio}
        values={values}
      />
      {timings && (
        <dl className="diag-startup" aria-label={t(locale, 'diagStartup')} title={t(locale, 'diagStartup')}>
          {([['loginMs', 'diagLogin'], ['firstPaintMs', 'diagFirstPaint'], ['readyMs', 'diagReady']] as const)
            .map(([key, label]) => (
              <div key={key}>
                <dt>{t(locale, label)}</dt>
                <dd data-testid={`diag-${key}`}>{timings[key] === undefined ? '—' : `${timings[key]} ms`}</dd>
              </div>
            ))}
        </dl>
      )}
    </aside>
  );
}
