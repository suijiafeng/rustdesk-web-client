import React, { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
  LayoutGrid,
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
import { connectionHealth, healthLabelKeys } from '../lib/diagnostics';
import { clampToolbarX } from '../lib/floatingMenu';
import { t } from '../lib/i18n';
import { allWindowsShortcut } from '../lib/keys';
import type { ViewMode } from '../lib/mapping';
import { formatBitrate } from '../lib/protocol';
import { SessionContext, SessionUIContext } from './SessionContext';
import { useOpenSessionDetails } from './SessionActions';
import { ConfirmDialog } from './RestartAction';

import { useSessionStats, useTelemetryBadge } from '../lib/sessionStats';

interface SessionHandleProps {
  handleX: number;
  onMoveHandle: (nextX: number) => void;
  stageWidth: number;
  hostTitle: string;
  viewMode: ViewMode;
  zoom: number;
  onToggleViewMode: () => void;
}

function LiveConnectionMetrics({ entryRef, hostTitle }: { entryRef: React.RefObject<HTMLButtonElement | null>; hostTitle: string }) {
  const { locale, telemetryStore } = useContext(SessionContext)!;
  const { diagnosticsOpen, setDiagnosticsOpen } = useContext(SessionUIContext)!;
  const openDetails = useOpenSessionDetails();
  const telemetry = useTelemetryBadge(telemetryStore, diagnosticsOpen);
  const stats = useSessionStats(telemetryStore.statsStore);
  const rtt = telemetry?.rtt ?? 0;
  const linkHealth = connectionHealth(
    rtt, diagnosticsOpen && telemetry ? telemetry : undefined, stats, telemetry?.recovering,
  );
  const qualityText = t(locale, healthLabelKeys[linkHealth]);

  const parts: string[] = [];
  if (Number.isFinite(rtt) && rtt > 0) parts.push(`${Math.round(rtt)}ms`);
  if (stats.streamState !== 'waiting') {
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
      aria-label={`${t(locale, 'diagTitle')} · ${hostTitle} · ${metricsText}`}
      aria-pressed={Boolean(diagnosticsOpen)}
      title={`${hostTitle} · ${t(locale, 'diagTitle')} · ${qualityText} · ${metricsText}`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={diagnosticsOpen ? () => setDiagnosticsOpen(false) : openDetails}
    >
      <Activity className="rd-toolbar-health" size={18} aria-hidden="true" />
      <span className="rd-toolbar-labels">
        <span className="rd-toolbar-host">{hostTitle}</span>
        <span data-testid="toolbar-rtt">{metricsText}</span>
      </span>
    </button>
  );
}

// The toolbar and desktop menu are mutually exclusive. Keep the same actions
// and keyboard behavior when they move into the Session tab on narrow windows.
export function SessionToolbarActions({ inMenu = false }: { inMenu?: boolean }) {
  const { locale, peer, displayPrefs, audio, clipboard, files, toggleRemoteIme, quickKey } = useContext(SessionContext)!;
  const { softKeys: keyboardOpen, toggleSoftKeyboard } = useContext(SessionUIContext)!;
  const { useRemoteIme, viewOnly } = displayPrefs;
  const allWindowsLabel = `${t(locale, 'toolbarAllWindows')} (${allWindowsShortcut(peer?.platform).label})`;
  return (
    <div className="rd-toolbar-actions" role="group" aria-label={t(locale, 'sessionToolbar')}>
      <button
        type="button"
        className={`rd-toolbar-btn${audio.enabled ? ' active' : ''}`}
        data-testid="toolbar-audio"
        aria-pressed={audio.enabled}
        aria-label={t(locale, audio.enabled ? 'remoteAudioOff' : 'remoteAudio')}
        title={t(locale, audio.enabled ? 'remoteAudioOff' : 'remoteAudio')}
        onClick={audio.toggle}
      >
        {audio.enabled ? <Volume2 size={18} /> : <VolumeX size={18} />}
        {inMenu && <span>{t(locale, 'sessionAudio')}</span>}
      </button>

      {!viewOnly && peer?.keyboardAllowed !== false && (
        <>
          <span className="rd-toolbar-sep" aria-hidden="true" />
          <button
            type="button"
            className={`rd-toolbar-btn${keyboardOpen ? ' active' : ''}`}
            data-testid="toolbar-virtual-keyboard"
            aria-pressed={keyboardOpen}
            aria-label={t(locale, 'toolbarVirtualKeyboard')}
            title={t(locale, 'toolbarVirtualKeyboard')}
            onClick={toggleSoftKeyboard}
          >
            <Keyboard size={18} aria-hidden="true" />
            {inMenu && <span>{t(locale, 'keyboard')}</span>}
          </button>

          <button
            type="button"
            className={`rd-toolbar-btn${useRemoteIme ? ' active' : ''}`}
            data-testid="toolbar-remote-ime"
            aria-label={t(locale, 'optUseRemoteIme')}
            title={t(locale, 'optUseRemoteIme')}
            aria-pressed={useRemoteIme}
            onClick={toggleRemoteIme}
          >
            <Languages size={18} aria-hidden="true" />
            {inMenu && <span>{t(locale, 'sessionIme')}</span>}
          </button>

          <button
            type="button"
            className="rd-toolbar-btn"
            data-testid="toolbar-all-windows"
            aria-label={allWindowsLabel}
            title={allWindowsLabel}
            onClick={() => quickKey('AllWindows')}
          >
            <LayoutGrid size={18} aria-hidden="true" />
            {inMenu && <span>{t(locale, 'sessionWindows')}</span>}
          </button>
        </>
      )}

      <span className="rd-toolbar-sep" aria-hidden="true" />
      <button
        type="button"
        className={`rd-toolbar-btn${clipboard.enabled && clipboard.allowed ? ' active' : ''}`}
        data-testid="toolbar-clipboard"
        disabled={!clipboard.allowed}
        aria-pressed={clipboard.enabled && clipboard.allowed}
        aria-label={t(locale, 'clipSync')}
        aria-description={clipboard.disabledReason ?? t(locale, 'clipSyncScope')}
        title={[t(locale, 'clipSync'), clipboard.disabledReason ?? t(locale, 'clipSyncScope')].join(' · ')}
        onClick={clipboard.toggle}
      >
        <Clipboard size={18} />
        {inMenu && <span>{t(locale, 'clipboard')}</span>}
      </button>

      {files.open && (
        <button
          type="button"
          className={`rd-toolbar-btn${files.activity !== undefined ? ' active' : ''}`}
          data-testid="toolbar-files"
          disabled={viewOnly}
          aria-label={files.label}
          title={files.label}
          onClick={files.open}
        >
          {files.activity?.endsWith('%') ? <span className="text-xs tabular-nums">{files.activity}</span> : <FolderOpen size={18} />}
          {inMenu && <span>{t(locale, 'dockTransfer')}</span>}
        </button>
      )}
    </div>
  );
}

export function SessionHandle({
  handleX, onMoveHandle, stageWidth, hostTitle, viewMode, zoom, onToggleViewMode,
}: SessionHandleProps) {
  const {
    locale, peer, sessionWarning, displayPrefs, display, privacy,
    resetZoom, disconnect,
  } = useContext(SessionContext)!;
  const {
    toolbarExpanded: expanded, setToolbarExpanded: onSetExpanded, toolbarPinned: pinned,
    openMenu, isFullscreen, toggleFullscreen,
  } = useContext(SessionUIContext)!;
  const { viewOnly } = displayPrefs;
  const { current: activeDisplay, pending: pendingDisplay } = display;
  const displays = peer?.displays ?? [];
  const hasWarning = Boolean(sessionWarning);
  const dragRef = useRef<{ pointerId: number; startX: number; origin: number; moved: boolean } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const entryRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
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
      // The containing width changes immediately with the viewport. Publish the
      // measured half-width in this same layout phase, without another React
      // state update that could move a visible button after it was hit-tested.
      bar.style.setProperty('--toolbar-edge', `${bar.offsetWidth / 2 + 12}px`);
      // Keep notices below the toolbar when its height changes at a breakpoint.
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
    if (!e.isPrimary || e.button !== 0) return;
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore NotFoundError on synthetic pointers
    }
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      origin: handleX,
      moved: false,
    };
  };

  const moveDrag = (e: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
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
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    e.stopPropagation();
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!drag.moved && onTap) {
      onTap();
    }
  };

  const cancelDrag = (e: React.PointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId !== e.pointerId) return;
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
        data-input-scope="local"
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
        onLostPointerCapture={cancelDrag}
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

  const hasMultipleDisplays = displays.length > 1;

  return (
    <div
      ref={barRef}
      className="rd-desktop-toolbar"
      data-testid="desktop-toolbar"
      data-session-toolbar
      data-input-scope="local"
      role="toolbar"
      aria-label={t(locale, 'session')}
      aria-description={t(locale, 'toolbarReturnHint')}
      aria-keyshortcuts="Escape"
      style={{ '--toolbar-center': `${clampToolbarX(handleX) * 100}%` } as React.CSSProperties}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        // Mouse clicks must not move focus off the hidden remote capture input; otherwise
        // typing stops reaching the host and Space/Enter re-trigger the clicked button.
        if (e.target instanceof Element && e.target.closest('button')) e.preventDefault();
      }}
      onMouseEnter={clearAutoHide}
      onMouseLeave={scheduleAutoHide}
    >
      <div className="rd-toolbar-identity">
        <div
          className="rd-toolbar-drag"
          title={hostTitle}
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={(e) => endDrag(e)}
          onPointerCancel={cancelDrag}
          onLostPointerCapture={cancelDrag}
        >
          <GripVertical size={16} className="shrink-0 opacity-60" />
        </div>
        <LiveConnectionMetrics entryRef={entryRef} hostTitle={hostTitle} />
      </div>

      <span className="rd-toolbar-sep" aria-hidden="true" />

      {hasMultipleDisplays && (
        <>
          <div className="rd-toolbar-displays" role="group" aria-label={t(locale, 'displays')}>
            {displays.map((d) => (
              <button
                key={d.index}
                type="button"
                disabled={d.online === false}
                aria-disabled={pendingDisplay != null || undefined}
                aria-busy={pendingDisplay === d.index || undefined}
                className={`rd-toolbar-btn${activeDisplay === d.index ? ' active' : ''}`}
                data-testid={`toolbar-display-${d.index}`}
                aria-pressed={activeDisplay === d.index}
                title={`${d.name || `${t(locale, 'displayFallback')} ${d.index + 1}`} (${d.width}×${d.height})`}
                onClick={pendingDisplay == null ? () => display.switchTo(d.index) : undefined}
              >
                {pendingDisplay === d.index ? <Loader2 size={18} className="motion-safe:animate-spin" /> : <Monitor size={18} />}
                <span className="font-mono-tabular">{d.index + 1}</span>
              </button>
            ))}
          </div>
          <span className="rd-toolbar-sep" aria-hidden="true" />
        </>
      )}

      {Math.abs(zoom - 1) > 0.01 && (
        <button
          type="button"
          className="rd-toolbar-btn rd-toolbar-zoom font-mono-tabular active"
          data-testid="toolbar-zoom-reset"
          aria-label={t(locale, 'resetZoom')}
          title={t(locale, 'resetZoom')}
          onClick={resetZoom}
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

      <button
        type="button"
        className={`rd-toolbar-btn${isFullscreen ? ' active' : ''}`}
        data-testid="toolbar-fullscreen"
        aria-pressed={isFullscreen}
        aria-keyshortcuts="Control+Alt+Shift+F"
        aria-label={t(locale, isFullscreen ? 'exitFullscreen' : 'fullscreen')}
        title={`${t(locale, isFullscreen ? 'exitFullscreen' : 'fullscreen')} (Ctrl+Alt+Shift+F)`}
        onClick={toggleFullscreen}
      >
        {isFullscreen ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
      </button>

      <SessionToolbarActions />

      {peer?.privacyAllowed && (
        <button
          type="button"
          className={`rd-toolbar-btn rd-toolbar-privacy${privacy.enabled ? ' active' : ''}`}
          data-testid="toolbar-privacy"
          disabled={viewOnly || privacy.pending || peer.keyboardAllowed === false}
          aria-busy={privacy.pending || undefined}
          aria-pressed={privacy.enabled}
          aria-label={t(locale, 'privacyMode')}
          title={t(locale, 'privacyModeHint')}
          onClick={privacy.toggle}
        >
          {privacy.pending ? <Loader2 size={18} className="motion-safe:animate-spin" /> : <EyeOff size={18} />}
        </button>
      )}

      <span className="rd-toolbar-sep" aria-hidden="true" />

      <button
        type="button"
        className={`rd-toolbar-btn rd-toolbar-menu-btn${hasWarning ? ' warn' : ''}`}
        data-testid="toolbar-open-menu"
        aria-label={t(locale, 'toolbarMore')}
        title={t(locale, 'toolbarMore')}
        onClick={openMenu}
      >
        <SlidersHorizontal size={18} />
        <span className="font-medium">{t(locale, 'menuLabel')}</span>
      </button>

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
        variant="remote-action"
        open={pendingConfirm !== null}
        locale={locale}
        title={t(locale, 'disconnectRemote')}
        description={t(locale, 'confirmDisconnect')}
        confirmLabel={t(locale, 'disconnect')}
        onClose={() => setPendingConfirm(null)}
        onConfirm={disconnect}
      />
    </div>
  );
}
