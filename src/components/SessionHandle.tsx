import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Clipboard,
  EyeOff,
  FolderOpen,
  GripVertical,
  Keyboard,
  Languages,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  Power,
  Scan,
  SlidersHorizontal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { classifyLinkHealth } from '../lib/diagnostics';
import { clampToolbarPixelX, clampToolbarX } from '../lib/floatingMenu';
import { t, type Locale } from '../lib/i18n';
import type { ViewMode } from '../lib/mapping';
import { formatBitrate, type DisplayInfo } from '../lib/protocol';
import { ConfirmDialog } from './RestartAction';

import { useOptionalSessionStats, useTelemetry, type SessionStatsStore, type TelemetryStore } from '../lib/sessionStats';

interface SessionHandleProps {
  locale: Locale;
  handleX: number;
  stageWidth: number;
  expanded: boolean;
  pinned: boolean;
  hostTitle: string;
  rtt?: number;
  statsStore?: SessionStatsStore;
  telemetryStore?: TelemetryStore;
  diagnosticsOpen?: boolean;
  displays: DisplayInfo[];
  activeDisplay: number;
  pendingDisplay?: number | null;
  viewMode: ViewMode;
  audioEnabled?: boolean;
  clipboardSync?: boolean;
  clipboardAllowed?: boolean;
  keyboardOpen: boolean;
  onToggleKeyboard: () => void;
  useRemoteIme: boolean;
  onToggleRemoteIme: () => void;
  privacyAllowed?: boolean;
  privacyEnabled?: boolean;
  privacyPending?: boolean;
  viewOnly?: boolean;
  zoom?: number;
  isFullscreen?: boolean;
  hasWarning: boolean;
  onMoveHandle: (nextX: number) => void;
  onSetExpanded: (expanded: boolean) => void;
  onToggleDiagnostics?: () => void;
  onSwitchDisplay: (index: number) => void;
  onToggleViewMode: () => void;
  onResetZoom?: () => void;
  onToggleFullscreen?: () => void;
  onToggleAudio?: () => void;
  onToggleClipboardSync?: () => void;
  onOpenFiles?: () => void;
  fileLabel?: string;
  fileActivity?: string;
  onTogglePrivacy?: () => void;
  onOpenMenu: () => void;
  onDisconnect: () => void;
}

function LiveConnectionMetrics({
  entryRef,
  locale,
  propRtt,
  statsStore,
  telemetryStore,
  diagnosticsOpen,
  onToggleDiagnostics,
}: {
  entryRef: React.RefObject<HTMLButtonElement | null>;
  locale: Locale;
  propRtt: number;
  statsStore?: SessionStatsStore;
  telemetryStore?: TelemetryStore;
  diagnosticsOpen: boolean;
  onToggleDiagnostics?: () => void;
}) {
  const telemetry = useTelemetry(telemetryStore);
  const stats = useOptionalSessionStats(statsStore);
  const rtt = telemetry?.rtt ?? propRtt;
  const recovering = Boolean(
    ((stats?.inFlightFrames ?? 0) > 0 && (stats?.oldestFrameAgeMs ?? 0) >= 200) ||
      telemetry?.gatewayVideo?.recovering,
  );
  const decodeLatency =
    stats && stats.streamState !== 'waiting' && typeof stats.decodeLatencyMs === 'number' && Number.isFinite(stats.decodeLatencyMs)
      ? stats.decodeLatencyMs
      : null;
  let linkHealth: 'waiting' | 'good' | 'fair' | 'poor' | 'recovering' =
    telemetry?.diagSummary.health ?? (rtt > 0 ? classifyLinkHealth(rtt, 0, null) : 'waiting');
  if (decodeLatency !== null && decodeLatency >= 100) linkHealth = 'poor';
  else if (decodeLatency !== null && decodeLatency >= 50 && linkHealth !== 'poor') linkHealth = 'fair';
  if (recovering) linkHealth = 'recovering';

  const healthLabelKeys = {
    waiting: 'diagQualityWaiting',
    good: 'diagQualityGood',
    fair: 'diagQualityFair',
    poor: 'diagQualityPoor',
    recovering: 'diagRecovering',
  } as const;
  const qualityText = t(locale, healthLabelKeys[linkHealth]);

  const parts: string[] = [];
  if (rtt > 0) parts.push(`${Math.round(rtt)}ms`);
  if (stats && stats.streamState !== 'waiting') {
    if (Number.isFinite(stats.renderFps) && stats.renderFps >= 0) {
      parts.push(`${Math.round(stats.renderFps)} FPS`);
    }
    if (Number.isFinite(stats.bitrate) && stats.bitrate > 0) {
      parts.push(formatBitrate(stats.bitrate));
    }
  }
  const metricsText = parts.length > 0 ? parts.join(' · ') : qualityText;

  return (
    <button
      ref={entryRef}
      type="button"
      className={`rd-toolbar-rtt font-mono-tabular${diagnosticsOpen ? ' active' : ''}`}
      data-testid="live-connection-badge"
      data-health={linkHealth}
      data-session-toolbar-entry
      aria-label={t(locale, 'diagTitle')}
      aria-pressed={Boolean(diagnosticsOpen)}
      title={`${t(locale, 'diagTitle')} · ${qualityText}`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={onToggleDiagnostics}
    >
      <Activity className="rd-toolbar-health" size={18} aria-hidden="true" />
      <span data-testid="toolbar-rtt">{metricsText}</span>
    </button>
  );
}

export function SessionHandle({
  locale,
  handleX,
  stageWidth,
  expanded,
  pinned,
  hostTitle,
  rtt: propRtt = 0,
  statsStore,
  telemetryStore,
  diagnosticsOpen = false,
  displays,
  activeDisplay,
  pendingDisplay,
  viewMode,
  audioEnabled = false,
  clipboardSync = false,
  clipboardAllowed = false,
  keyboardOpen,
  onToggleKeyboard,
  useRemoteIme,
  onToggleRemoteIme,
  privacyAllowed = false,
  privacyEnabled = false,
  privacyPending = false,
  viewOnly = false,
  zoom = 1,
  isFullscreen = false,
  hasWarning,
  onMoveHandle,
  onSetExpanded,
  onToggleDiagnostics,
  onSwitchDisplay,
  onToggleViewMode,
  onResetZoom,
  onToggleFullscreen,
  onToggleAudio,
  onToggleClipboardSync,
  onOpenFiles,
  fileLabel,
  fileActivity,
  onTogglePrivacy,
  onOpenMenu,
  onDisconnect,
}: SessionHandleProps) {
  const dragRef = useRef<{ startX: number; origin: number; moved: boolean } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const entryRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const [barWidth, setBarWidth] = useState(0);
  const [pendingConfirm, setPendingConfirm] = useState<'disconnect' | null>(null);
  const autoHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearAutoHide = () => {
    if (autoHideTimerRef.current !== null) {
      clearTimeout(autoHideTimerRef.current);
      autoHideTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!expanded || pinned || pendingConfirm !== null) {
      clearAutoHide();
    }
    return clearAutoHide;
  }, [expanded, pinned, pendingConfirm]);

  const scheduleAutoHide = () => {
    clearAutoHide();
    if (pinned || pendingConfirm !== null || dragRef.current) return;
    autoHideTimerRef.current = setTimeout(() => {
      autoHideTimerRef.current = null;
      if (!barRef.current?.contains(document.activeElement)) onSetExpanded(false);
    }, 1200);
  };

  useLayoutEffect(() => {
    if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      entryRef.current?.focus({ preventScroll: true });
    }
    const bar = barRef.current;
    if (!expanded || !bar) return;
    const stage = bar.parentElement;
    const measure = () => {
      setBarWidth(bar.offsetWidth);
      // Keep notices below the toolbar even when its buttons wrap in a narrow window.
      stage?.style.setProperty('--toolbar-bottom', `${bar.offsetTop + bar.offsetHeight}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar, { box: 'border-box' });
    return () => {
      observer.disconnect();
      stage?.style.removeProperty('--toolbar-bottom');
    };
  }, [expanded]);

  const startDrag = (e: React.PointerEvent<HTMLElement>) => {
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore NotFoundError on synthetic pointers
    }
    dragRef.current = {
      startX: e.clientX,
      origin: handleX,
      moved: false,
    };
  };

  const moveDrag = (e: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    e.stopPropagation();
    const dx = e.clientX - drag.startX;
    if (Math.abs(dx) > 4) {
      drag.moved = true;
    }
    const width = Math.max(1, stageWidth);
    onMoveHandle(clampToolbarX(drag.origin + dx / width));
  };

  const endDrag = (e: React.PointerEvent<HTMLElement>, onTap?: () => void) => {
    const drag = dragRef.current;
    dragRef.current = null;
    e.stopPropagation();
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (drag && !drag.moved && onTap) {
      onTap();
    }
  };

  const cancelDrag = (e: React.PointerEvent<HTMLElement>) => {
    dragRef.current = null;
    e.stopPropagation();
  };

  if (!expanded) {
    return (
      <button
        ref={entryRef}
        type="button"
        className={`pull${hasWarning ? ' warn' : ''}`}
        data-testid="session-handle"
        data-session-toolbar
        data-session-toolbar-entry
        aria-label={t(locale, 'toolbarExpand')}
        aria-description={t(locale, 'toolbarReturnHint')}
        aria-expanded="false"
        aria-keyshortcuts="Control+Alt+Shift+M"
        title={`${t(locale, 'toolbarExpand')} (Ctrl+Alt+Shift+M)`}
        style={{ left: `${clampToolbarX(handleX) * 100}%` }}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={(e) => endDrag(e, () => onSetExpanded(true))}
        onPointerCancel={cancelDrag}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          if (e.detail !== 0) return;
          restoreFocusRef.current = true;
          onSetExpanded(true);
        }}
      >
        <span className="pull-pill">
          <ChevronDown size={13} strokeWidth={2.2} />
        </span>
      </button>
    );
  }

  const leftPx =
    stageWidth > 0 ? clampToolbarPixelX(handleX, barWidth, stageWidth, 12) : undefined;
  const hasMultipleDisplays = displays.length > 1;

  return (
    <div
      ref={barRef}
      className="rd-desktop-toolbar"
      data-testid="desktop-toolbar"
      data-session-toolbar
      role="toolbar"
      aria-label={t(locale, 'session')}
      aria-description={t(locale, 'toolbarReturnHint')}
      aria-keyshortcuts="Escape"
      style={leftPx !== undefined ? { left: `${leftPx}px` } : { left: '50%' }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        // Mouse clicks must not move focus off the hidden remote capture input; otherwise
        // typing stops reaching the host and Space/Enter re-trigger the clicked button.
        if (e.target instanceof Element && e.target.closest('button')) e.preventDefault();
      }}
      onMouseEnter={clearAutoHide}
      onMouseLeave={scheduleAutoHide}
    >
      {/* Drag grip + remote host title */}
      <div
        className="rd-toolbar-drag"
        title={hostTitle}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={(e) => endDrag(e)}
        onPointerCancel={cancelDrag}
      >
        <GripVertical size={16} className="shrink-0 opacity-60" />
        <span className="rd-toolbar-host">{hostTitle}</span>
      </div>

      <LiveConnectionMetrics
        entryRef={entryRef}
        locale={locale}
        propRtt={propRtt}
        statsStore={statsStore}
        telemetryStore={telemetryStore}
        diagnosticsOpen={diagnosticsOpen}
        onToggleDiagnostics={onToggleDiagnostics}
      />

      <span className="rd-toolbar-sep" aria-hidden="true" />

      {/* Multi-monitor quick switch */}
      {hasMultipleDisplays && (
        <>
          <div className="rd-toolbar-displays flex flex-wrap items-center gap-0.5" role="group" aria-label={t(locale, 'displays')}>
            {displays.map((d) => (
              <button
                key={d.index}
                type="button"
                disabled={d.online === false}
                aria-disabled={pendingDisplay != null || undefined}
                aria-busy={pendingDisplay === d.index || undefined}
                className={`rd-toolbar-btn rd-toolbar-monitor${activeDisplay === d.index ? ' active' : ''}`}
                data-testid={`toolbar-display-${d.index}`}
                aria-pressed={activeDisplay === d.index}
                title={`${d.name || `${t(locale, 'displayFallback')} ${d.index + 1}`} (${d.width}×${d.height})`}
                onClick={pendingDisplay == null ? () => onSwitchDisplay(d.index) : undefined}
              >
                {pendingDisplay === d.index ? <Loader2 size={18} className="motion-safe:animate-spin" /> : <Monitor size={18} />}
                <span className="font-mono-tabular">{d.index + 1}</span>
              </button>
            ))}
          </div>
          <span className="rd-toolbar-sep" aria-hidden="true" />
        </>
      )}

      {/* Frequent 1-click actions */}
      {Math.abs(zoom - 1) > 0.01 && onResetZoom && (
        <button
          type="button"
          className="rd-toolbar-btn font-mono-tabular active"
          data-testid="toolbar-zoom-reset"
          aria-label={t(locale, 'resetZoom')}
          title={t(locale, 'resetZoom')}
          onClick={onResetZoom}
        >
          <span>{Math.round(zoom * 100)}%</span>
        </button>
      )}

      <button
        type="button"
        className={`rd-toolbar-btn${viewMode === 'original' ? ' active' : ''}`}
        data-testid="toolbar-view-toggle"
        aria-label={t(locale, viewMode === 'fit' ? 'viewStyleOriginal' : 'viewStyleFit')}
        title={t(locale, viewMode === 'fit' ? 'viewStyleOriginal' : 'viewStyleFit')}
        onClick={onToggleViewMode}
      >
        <Scan size={18} />
      </button>

      {onToggleFullscreen && (
        <button
          type="button"
          className={`rd-toolbar-btn${isFullscreen ? ' active' : ''}`}
          data-testid="toolbar-fullscreen"
          aria-pressed={isFullscreen}
          aria-keyshortcuts="Control+Alt+Shift+F"
          aria-label={t(locale, isFullscreen ? 'exitFullscreen' : 'fullscreen')}
          title={`${t(locale, isFullscreen ? 'exitFullscreen' : 'fullscreen')} (Ctrl+Alt+Shift+F)`}
          onClick={onToggleFullscreen}
        >
          {isFullscreen ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
        </button>
      )}

      {onToggleAudio && (
        <button
          type="button"
          className={`rd-toolbar-btn${audioEnabled ? ' active' : ''}`}
          data-testid="toolbar-audio"
          aria-pressed={audioEnabled}
          aria-label={t(locale, audioEnabled ? 'remoteAudioOff' : 'remoteAudio')}
          title={t(locale, audioEnabled ? 'remoteAudioOff' : 'remoteAudio')}
          onClick={onToggleAudio}
        >
          {audioEnabled ? <Volume2 size={18} /> : <VolumeX size={18} />}
        </button>
      )}

      {!viewOnly && (
        <button
          type="button"
          className={`rd-toolbar-btn${keyboardOpen ? ' active' : ''}`}
          data-testid="toolbar-virtual-keyboard"
          aria-pressed={keyboardOpen}
          aria-label={t(locale, 'toolbarVirtualKeyboard')}
          title={t(locale, 'toolbarVirtualKeyboard')}
          onClick={onToggleKeyboard}
        >
          <Keyboard size={18} aria-hidden="true" />
        </button>
      )}

      <button
        type="button"
        className={`rd-toolbar-btn${useRemoteIme ? ' active' : ''}`}
        data-testid="toolbar-remote-ime"
        aria-label={t(locale, 'optUseRemoteIme')}
        title={t(locale, 'optUseRemoteIme')}
        aria-pressed={useRemoteIme}
        onClick={onToggleRemoteIme}
      >
        <Languages size={18} aria-hidden="true" />
      </button>

      {onToggleClipboardSync && (
        <button
          type="button"
          className={`rd-toolbar-btn${clipboardSync ? ' active' : ''}`}
          data-testid="toolbar-clipboard"
          disabled={!clipboardAllowed}
          aria-pressed={clipboardSync}
          aria-label={t(locale, 'clipSync')}
          title={t(locale, 'clipSync')}
          onClick={onToggleClipboardSync}
        >
          <Clipboard size={18} />
        </button>
      )}

      {onOpenFiles && (
        <button
          type="button"
          className={`rd-toolbar-btn${fileActivity !== undefined ? ' active' : ''}`}
          data-testid="toolbar-files"
          disabled={viewOnly}
          aria-label={fileLabel ?? t(locale, 'fileTransfer')}
          title={fileLabel ?? t(locale, 'fileTransfer')}
          onClick={onOpenFiles}
        >
          {fileActivity?.endsWith('%') ? <span className="text-xs tabular-nums">{fileActivity}</span> : <FolderOpen size={18} />}
        </button>
      )}

      {privacyAllowed && onTogglePrivacy && (
        <button
          type="button"
          className={`rd-toolbar-btn${privacyEnabled ? ' active' : ''}`}
          data-testid="toolbar-privacy"
          disabled={viewOnly || privacyPending}
          aria-pressed={privacyEnabled}
          aria-label={t(locale, 'privacyMode')}
          title={t(locale, 'privacyMode')}
          onClick={onTogglePrivacy}
        >
          <EyeOff size={18} />
        </button>
      )}

      <span className="rd-toolbar-sep" aria-hidden="true" />

      {/* Open full categorized menu */}
      <button
        type="button"
        className={`rd-toolbar-btn rd-toolbar-menu-btn${hasWarning ? ' warn' : ''}`}
        data-testid="toolbar-open-menu"
        aria-label={t(locale, 'toolbarMore')}
        title={t(locale, 'toolbarMore')}
        onClick={onOpenMenu}
      >
        <SlidersHorizontal size={18} />
        <span className="font-medium">{t(locale, 'menuLabel')}</span>
      </button>

      {/* Disconnect */}
      <button
        type="button"
        className="rd-toolbar-btn danger"
        data-testid="toolbar-disconnect"
        aria-label={t(locale, 'disconnect')}
        title={t(locale, 'disconnect')}
        onClick={() => setPendingConfirm('disconnect')}
      >
        <Power size={18} />
      </button>

      {/* Collapse back to top pull tab */}
      <button
        type="button"
        className="rd-toolbar-btn"
        data-testid="toolbar-collapse"
        aria-label={t(locale, 'toolbarCollapse')}
        title={t(locale, 'toolbarCollapse')}
        onClick={(e) => {
          restoreFocusRef.current = e.detail === 0;
          onSetExpanded(false);
        }}
      >
        <ChevronUp size={18} />
      </button>

      <ConfirmDialog
        open={pendingConfirm !== null}
        locale={locale}
        title={t(locale, 'disconnectRemote')}
        description={t(locale, 'confirmDisconnect')}
        confirmLabel={t(locale, 'disconnect')}
        onClose={() => setPendingConfirm(null)}
        onConfirm={() => {
          onDisconnect();
        }}
      />
    </div>
  );
}
