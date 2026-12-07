import React, { useLayoutEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  GripVertical,
  Keyboard,
  Maximize2,
  Minimize2,
  Monitor,
  Pin,
  PinOff,
  Power,
  Scan,
  ShieldAlert,
  SlidersHorizontal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { classifyLinkHealth } from '../lib/diagnostics';
import { clampToolbarPixelX, clampToolbarX } from '../lib/floatingMenu';
import { t, type Locale } from '../lib/i18n';
import type { ViewMode } from '../lib/mapping';
import type { DisplayInfo } from '../lib/protocol';
import { ConfirmDialog } from './RestartAction';

import { useTelemetry, type TelemetryStore } from '../lib/sessionStats';

interface SessionHandleProps {
  locale: Locale;
  handleX: number;
  stageWidth: number;
  expanded: boolean;
  pinned: boolean;
  hostTitle: string;
  rtt?: number;
  telemetryStore?: TelemetryStore;
  diagnosticsOpen?: boolean;
  displays: DisplayInfo[];
  activeDisplay: number;
  viewMode: ViewMode;
  audioEnabled?: boolean;
  isFullscreen?: boolean;
  hasWarning: boolean;
  onMoveHandle: (nextX: number) => void;
  onSetExpanded: (expanded: boolean) => void;
  onTogglePinned: () => void;
  onToggleDiagnostics?: () => void;
  onSwitchDisplay: (index: number) => void;
  onToggleViewMode: () => void;
  onToggleFullscreen?: () => void;
  onToggleAudio?: () => void;
  onToggleKeyboard: () => void;
  onCtrlAltDel?: () => void;
  onOpenMenu: () => void;
  onDisconnect: () => void;
}

export function SessionHandle({
  locale,
  handleX,
  stageWidth,
  expanded,
  pinned,
  hostTitle,
  rtt: propRtt = 0,
  telemetryStore,
  diagnosticsOpen = false,
  displays,
  activeDisplay,
  viewMode,
  audioEnabled = false,
  isFullscreen = false,
  hasWarning,
  onMoveHandle,
  onSetExpanded,
  onTogglePinned,
  onToggleDiagnostics,
  onSwitchDisplay,
  onToggleViewMode,
  onToggleFullscreen,
  onToggleAudio,
  onToggleKeyboard,
  onCtrlAltDel,
  onOpenMenu,
  onDisconnect,
}: SessionHandleProps) {
  const telemetry = useTelemetry(telemetryStore);
  const rtt = telemetry?.rtt ?? propRtt;
  const linkHealth = telemetry?.gatewayVideo?.recovering
    ? 'recovering'
    : (telemetry?.diagSummary.health ?? (rtt > 0 ? classifyLinkHealth(rtt, 0, null) : 'waiting'));
  const healthLabelKeys = {
    waiting: 'diagQualityWaiting',
    good: 'diagQualityGood',
    fair: 'diagQualityFair',
    poor: 'diagQualityPoor',
    recovering: 'diagRecovering',
  } as const;
  const qualityText = t(locale, healthLabelKeys[linkHealth]);
  const showCtrlAltDel = Boolean(onCtrlAltDel);
  const dragRef = useRef<{ startX: number; origin: number; moved: boolean } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const entryRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const [barWidth, setBarWidth] = useState(0);
  const [pendingConfirm, setPendingConfirm] = useState<'cad' | 'disconnect' | null>(null);

  useLayoutEffect(() => {
    if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      entryRef.current?.focus({ preventScroll: true });
    }
    const bar = barRef.current;
    if (!expanded || !bar) return;
    const measure = () => setBarWidth(bar.offsetWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar, { box: 'border-box' });
    return () => observer.disconnect();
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
        aria-expanded="false"
        aria-keyshortcuts="Control+Alt+Shift+M"
        title={`${t(locale, 'toolbarExpand')} (Ctrl+Alt+Shift+M)`}
        style={{ left: `${clampToolbarX(handleX) * 100}%` }}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={(e) => endDrag(e, () => onSetExpanded(true))}
        onPointerCancel={cancelDrag}
        onClick={(e) => {
          if (e.detail !== 0) return;
          restoreFocusRef.current = true;
          onSetExpanded(true);
        }}
      >
        <span className="pull-pill">
          <ChevronDown size={13} strokeWidth={2.2} />
          <span>{t(locale, 'menuLabel')}</span>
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
      style={leftPx !== undefined ? { left: `${leftPx}px` } : { left: '50%' }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {/* Drag grip + remote host title */}
      <div
        className="rd-toolbar-drag"
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={(e) => endDrag(e)}
        onPointerCancel={cancelDrag}
      >
        <GripVertical size={16} className="shrink-0 opacity-60" />
        <span className="rd-toolbar-host">{hostTitle}</span>
      </div>

      <button
        ref={entryRef}
        type="button"
        className={`rd-toolbar-rtt font-mono-tabular${diagnosticsOpen ? ' active' : ''}`}
        data-testid="live-connection-badge"
        data-health={linkHealth}
        data-session-toolbar-entry
        aria-label={t(locale, 'diagTitle')}
        aria-pressed={Boolean(diagnosticsOpen)}
        data-tooltip={t(locale, 'diagTitle')}
        data-tooltip-pos="bottom"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={onToggleDiagnostics}
      >
        <span data-testid="toolbar-rtt">
          {rtt > 0 ? `${qualityText} ${Math.round(rtt)}ms` : qualityText}
        </span>
      </button>

      <span className="rd-toolbar-sep" aria-hidden="true" />

      {/* Multi-monitor quick switch */}
      {hasMultipleDisplays && (
        <>
          <div className="flex flex-wrap items-center gap-0.5" role="group" aria-label={t(locale, 'displays')}>
            {displays.map((d) => (
              <button
                key={d.index}
                type="button"
                disabled={d.online === false}
                className={`rd-toolbar-btn rd-toolbar-monitor${activeDisplay === d.index ? ' active' : ''}`}
                data-testid={`toolbar-display-${d.index}`}
                aria-pressed={activeDisplay === d.index}
                data-tooltip={`${d.name || `${t(locale, 'displayFallback')} ${d.index + 1}`} (${d.width}×${d.height})`}
                data-tooltip-pos="bottom"
                onClick={() => onSwitchDisplay(d.index)}
              >
                <Monitor size={18} />
                <span className="font-mono-tabular">{d.index + 1}</span>
              </button>
            ))}
          </div>
          <span className="rd-toolbar-sep" aria-hidden="true" />
        </>
      )}

      {/* Frequent 1-click actions */}
      <button
        type="button"
        className={`rd-toolbar-btn${viewMode === 'original' ? ' active' : ''}`}
        data-testid="toolbar-view-toggle"
        aria-label={t(locale, viewMode === 'fit' ? 'viewStyleOriginal' : 'viewStyleFit')}
        data-tooltip={t(locale, viewMode === 'fit' ? 'viewStyleOriginal' : 'viewStyleFit')}
        data-tooltip-pos="bottom"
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
          aria-label={t(locale, isFullscreen ? 'exitFullscreen' : 'fullscreen')}
          data-tooltip={t(locale, isFullscreen ? 'exitFullscreen' : 'fullscreen')}
          data-tooltip-pos="bottom"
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
          data-tooltip={t(locale, audioEnabled ? 'remoteAudioOff' : 'remoteAudio')}
          data-tooltip-pos="bottom"
          onClick={onToggleAudio}
        >
          {audioEnabled ? <Volume2 size={18} /> : <VolumeX size={18} />}
        </button>
      )}

      {showCtrlAltDel && (
        <button
          type="button"
          className="rd-toolbar-btn"
          data-testid="toolbar-cad"
          aria-label="Ctrl+Alt+Del"
          data-tooltip="Ctrl+Alt+Del"
          data-tooltip-pos="bottom"
          onClick={() => setPendingConfirm('cad')}
        >
          <ShieldAlert size={18} />
        </button>
      )}

      <button
        type="button"
        className="rd-toolbar-btn"
        data-testid="toolbar-keyboard"
        aria-label={t(locale, 'keyboard')}
        data-tooltip={t(locale, 'keyboard')}
        data-tooltip-pos="bottom"
        onClick={onToggleKeyboard}
      >
        <Keyboard size={18} />
      </button>

      <span className="rd-toolbar-sep" aria-hidden="true" />

      {/* Open full categorized menu */}
      <button
        type="button"
        className={`rd-toolbar-btn rd-toolbar-menu-btn${hasWarning ? ' warn' : ''}`}
        data-testid="toolbar-open-menu"
        aria-label={t(locale, 'toolbarMore')}
        onClick={onOpenMenu}
      >
        <SlidersHorizontal size={18} />
        <span className="font-medium">{t(locale, 'menuLabel')}</span>
      </button>

      {/* Pin / Auto-hide */}
      <button
        type="button"
        className={`rd-toolbar-btn${pinned ? ' active' : ''}`}
        data-testid="toolbar-pin"
        aria-pressed={pinned}
        aria-label={pinned ? t(locale, 'toolbarUnpin') : t(locale, 'toolbarPin')}
        data-tooltip={pinned ? t(locale, 'toolbarUnpin') : t(locale, 'toolbarPin')}
        data-tooltip-pos="bottom"
        onClick={onTogglePinned}
      >
        {pinned ? <Pin size={18} /> : <PinOff size={18} />}
      </button>

      {/* Disconnect */}
      <button
        type="button"
        className="rd-toolbar-btn danger"
        data-testid="toolbar-disconnect"
        aria-label={t(locale, 'disconnect')}
        data-tooltip={t(locale, 'disconnect')}
        data-tooltip-pos="bottom-end"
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
        title={pendingConfirm === 'cad' ? 'Ctrl+Alt+Del' : t(locale, 'disconnectRemote')}
        description={t(locale, pendingConfirm === 'cad' ? 'confirmCtrlAltDel' : 'confirmDisconnect')}
        confirmLabel={pendingConfirm === 'cad' ? 'Ctrl+Alt+Del' : t(locale, 'disconnect')}
        onClose={() => setPendingConfirm(null)}
        onConfirm={() => {
          if (pendingConfirm === 'cad') onCtrlAltDel?.();
          else if (pendingConfirm === 'disconnect') onDisconnect();
        }}
      />
    </div>
  );
}
