import { lazy, type Dispatch, type SetStateAction } from 'react';
import { formatPrimaryId, type ConnectionTarget } from '../lib/devices';
import type { DisplayPrefs } from '../lib/displayPrefs';
import type { SessionWarning } from '../lib/errors';
import { switchedToPage, t, type Locale, type SessionTip } from '../lib/i18n';
import type { ViewMode } from '../lib/mapping';
import type { ClientMessage, CodecSupport, PeerMessage, QualityLevel, ServerMessage } from '../lib/protocol';
import { isBrowserRoute, routeLabelKeyFor } from '../lib/routeDiagnostics';
import type { SessionStatsStore, TelemetryStore } from '../lib/sessionStats';
import type { ConnectionPhase, MobilePanel } from '../types';
import { LazyBoundary } from './LazyBoundary';
import { modifierMappingLabel } from './ModifierMappingSelect';
import type { MouseControls } from './MousePanel';
import { ViewOnlyBanner } from './StageOverlays';

const DiagnosticOverlay = lazy(() =>
  import('./DiagnosticOverlay').then((m) => ({ default: m.DiagnosticOverlay })),
);
const MobileDock = lazy(() =>
  import('./MobileDock').then((m) => ({ default: m.MobileDock })),
);
const SessionHandle = lazy(() =>
  import('./SessionHandle').then((m) => ({ default: m.SessionHandle })),
);
const SessionMenu = lazy(() =>
  import('./SessionMenu').then((m) => ({ default: m.SessionMenu })),
);

type Setter<T> = Dispatch<SetStateAction<T>>;

const mobilePageLabels = {
  toolbar: 'sessionToolbar',
  display: 'screens',
  actions: 'moreActions',
  monitor: 'dockMonitor',
} as const;

export interface ActiveChromeControls {
  send: (message: ClientMessage) => boolean;
  display: number;
  pendingDisplay: number | null;
  requestDisplay: (index: number) => void;
  resolutionOptions: Extract<ServerMessage, { type: 'resolutions' }> | null;
  quality: QualityLevel;
  targetFps: number;
  onResetZoom: () => void;
  onToggleViewMode: () => 'fit' | 'original';
  privacy: {
    enabled: boolean;
    pending: boolean;
    allowed: boolean;
    toggle: () => void;
  };
  clipboardSync: boolean;
  clipboardAllowed: boolean;
  toggleClipboardSync: () => void;
  audioEnabled: boolean;
  toggleAudio: () => Promise<void>;
  showCtrlAltDel: boolean;
}

export interface ActiveChromeState {
  handleX: number;
  setHandleX: Setter<number>;
  toolbarExpanded: boolean;
  setToolbarExpanded: Setter<boolean>;
  toolbarPinned: boolean;
  setToolbarPinned: Setter<boolean>;
  mobilePanel: MobilePanel;
  setMobilePanel: Setter<MobilePanel>;
  menuOpen: boolean;
  setMenuOpen: Setter<boolean>;
  setConnectDialog: Setter<boolean>;
  softKeys: boolean;
  closeChrome: () => void;
  toggleSoftKeyboard: () => void;
  isCoarseDevice: boolean;
  isTouchLayout: boolean;
  touchKeyboard: boolean;
  isFullscreen?: boolean;
  toggleFullscreen?: () => void;
}

export interface SessionActiveChromeProps {
  locale: Locale;
  phase: ConnectionPhase;
  peer: PeerMessage | null;
  liveTarget?: ConnectionTarget;
  effectiveDisplayPrefs: DisplayPrefs;
  handleUpdateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
  statsStore: SessionStatsStore;
  telemetryStore: TelemetryStore;
  sessionWarning: SessionWarning | null;
  codecSupport: CodecSupport | null;
  stageWidth: number;
  viewMode: ViewMode;
  zoom: number;
  touchMode: boolean;
  handleToggleTouchMode: () => void;
  mousePanel: Omit<MouseControls, 'prefs' | 'save'>;
  handleQuickKey: (name: 'Esc' | 'Tab' | 'Ctrl+C' | 'Ctrl+V' | 'Ctrl+Alt+Del' | 'Lock') => void;
  openDesktopFiles?: () => void;
  filesMinimized: boolean;
  fileActivityLabel: string;
  disconnect: () => void;
  onRestart: () => void;
  showSessionTip: (message: SessionTip['message'], error?: boolean) => void;
  diagnosticsOpen: boolean;
  setDiagnosticsOpen: Setter<boolean>;
  showHandle: boolean;
  showMobileDock: boolean;
  showSessionMenu: boolean;
  locked: boolean;
  controls: ActiveChromeControls;
  chrome: ActiveChromeState;
}

/**
 * Renders the active-session floating chrome: desktop SessionHandle, DiagnosticOverlay,
 * ViewOnlyBanner, MobileDock, and SessionMenu (desktop & mobile panels).
 */
export function SessionActiveChrome({
  locale, phase, peer, liveTarget, effectiveDisplayPrefs, handleUpdateDisplayPrefs,
  statsStore, telemetryStore, sessionWarning, codecSupport, stageWidth, viewMode, zoom,
  touchMode, handleToggleTouchMode, mousePanel, handleQuickKey,
  openDesktopFiles, filesMinimized, fileActivityLabel, disconnect, onRestart, showSessionTip,
  diagnosticsOpen, setDiagnosticsOpen, showHandle, showMobileDock, showSessionMenu, locked,
  controls, chrome,
}: SessionActiveChromeProps) {
  const {
    send, display, pendingDisplay, requestDisplay, resolutionOptions, quality, targetFps,
    onResetZoom, onToggleViewMode, privacy, clipboardSync, clipboardAllowed,
    toggleClipboardSync, audioEnabled, toggleAudio, showCtrlAltDel,
  } = controls;
  const {
    handleX, setHandleX, toolbarExpanded, setToolbarExpanded, toolbarPinned, setToolbarPinned,
    mobilePanel, setMobilePanel, menuOpen, setMenuOpen, setConnectDialog,
    softKeys, closeChrome, toggleSoftKeyboard, isCoarseDevice, isTouchLayout, touchKeyboard,
    isFullscreen, toggleFullscreen,
  } = chrome;

  const openMobilePage = (page: MobilePanel | 'monitor') => {
    const current = diagnosticsOpen ? 'monitor' : menuOpen ? mobilePanel : null;
    const next = page === current ? 'toolbar' : page;
    if (current === next) return;
    setMobilePanel(next === 'monitor' ? 'toolbar' : next);
    setDiagnosticsOpen(next === 'monitor');
    setMenuOpen(true);
    showSessionTip(switchedToPage(mobilePageLabels[next]));
  };
  const closeMonitor = () => {
    setDiagnosticsOpen(false);
    showSessionTip(showMobileDock && menuOpen ? switchedToPage(mobilePageLabels[mobilePanel]) : 'monitorClosed');
  };
  const liveHostTitle =
    peer?.hostname || peer?.username || (liveTarget && formatPrimaryId(liveTarget)) || t(locale, 'remoteDevice');
  const routeLabel = t(locale, routeLabelKeyFor(peer?.route) ?? 'routeUnknown');
  const toggleRemoteIme = () => {
    const enabled = !effectiveDisplayPrefs.useRemoteIme;
    handleUpdateDisplayPrefs({ useRemoteIme: enabled });
    showSessionTip((language) => `${t(language, 'optUseRemoteIme')} · ${t(language, enabled ? 'optionOn' : 'optionOff')}`);
  };
  const changeViewOnly = (viewOnly: boolean) => {
    if (viewOnly === effectiveDisplayPrefs.viewOnly) return;
    handleUpdateDisplayPrefs({ viewOnly });
    showSessionTip(viewOnly ? 'viewOnlyActive' : 'controlResumed');
  };
  const switchDisplay = (index: number) => {
    const monitor = peer?.displays.find((item) => item.index === index);
    if (monitor && monitor.online !== false) requestDisplay(index);
  };
  const resetZoom = () => {
    onResetZoom();
    showSessionTip(isTouchLayout ? 'fitToScreen' : 'viewStyleFit');
  };
  const toggleViewMode = () => {
    const nextStyle = onToggleViewMode();
    showSessionTip(nextStyle === 'original' ? 'viewStyleOriginal' : isTouchLayout ? 'fitToScreen' : 'viewStyleFit');
  };
  const fileLabel = filesMinimized && fileActivityLabel ? `${t(locale, 'fileTransfer')} · ${fileActivityLabel}` : t(locale, 'fileTransfer');

  return (
    <>
      {showHandle && (
        <LazyBoundary locale={locale} variant="inline" resetKey={phase}>
          <SessionHandle
            locale={locale}
            handleX={handleX}
            stageWidth={stageWidth}
            expanded={toolbarExpanded}
            pinned={toolbarPinned}
            hostTitle={liveHostTitle}
            statsStore={statsStore}
            telemetryStore={telemetryStore}
            diagnosticsOpen={diagnosticsOpen}
            displays={peer?.displays ?? []}
            activeDisplay={display}
            pendingDisplay={pendingDisplay}
            viewMode={viewMode}
            audioEnabled={audioEnabled}
            clipboardSync={clipboardSync}
            clipboardAllowed={clipboardAllowed}
            keyboardOpen={softKeys}
            onToggleKeyboard={toggleSoftKeyboard}
            useRemoteIme={effectiveDisplayPrefs.useRemoteIme}
            onToggleRemoteIme={toggleRemoteIme}
            privacyAllowed={privacy.allowed}
            privacyEnabled={privacy.enabled}
            privacyPending={privacy.pending}
            viewOnly={effectiveDisplayPrefs.viewOnly}
            zoom={zoom}
            isFullscreen={isFullscreen}
            hasWarning={Boolean(sessionWarning)}
            onMoveHandle={setHandleX}
            onSetExpanded={setToolbarExpanded}
            onToggleDiagnostics={() => {
              if (diagnosticsOpen) closeMonitor();
              else {
                setDiagnosticsOpen(true);
                showSessionTip(switchedToPage('dockMonitor'));
              }
            }}
            onSwitchDisplay={switchDisplay}
            onToggleViewMode={toggleViewMode}
            onResetZoom={resetZoom}
            onToggleFullscreen={toggleFullscreen}
            onToggleAudio={() => { void toggleAudio(); }}
            onToggleClipboardSync={toggleClipboardSync}
            onOpenFiles={openDesktopFiles}
            fileLabel={fileLabel}
            fileActivity={filesMinimized ? fileActivityLabel : undefined}
            onTogglePrivacy={privacy.toggle}
            onOpenMenu={() => {
              setMenuOpen(true);
              showSessionTip(switchedToPage('menuTabControl'));
            }}
            onDisconnect={disconnect}
          />
        </LazyBoundary>
      )}

      {!locked && diagnosticsOpen && phase === 'live' && (
        <LazyBoundary locale={locale} variant="inline" onClose={closeMonitor} resetKey={diagnosticsOpen}>
          <DiagnosticOverlay
            locale={locale}
            statsStore={statsStore}
            telemetryStore={telemetryStore}
            routeLabel={routeLabel}
            browserDirect={isBrowserRoute(peer?.route)}
            encrypted={peer?.encrypted}
            preferredCodec={effectiveDisplayPrefs.codec}
            onClose={closeMonitor}
          />
        </LazyBoundary>
      )}

      {showHandle && effectiveDisplayPrefs.viewOnly && (
        <ViewOnlyBanner locale={locale} onResumeControl={() => changeViewOnly(false)} />
      )}

      {showMobileDock && (
        <LazyBoundary locale={locale} variant="inline" resetKey={phase}>
          <MobileDock
            locale={locale}
            activePanel={menuOpen ? mobilePanel : null}
            mousePanel={{
              ...mousePanel,
              prefs: effectiveDisplayPrefs.mousePanel,
              save: (nextMousePanel) => handleUpdateDisplayPrefs({ mousePanel: nextMousePanel }),
            }}
            useRemoteIme={effectiveDisplayPrefs.useRemoteIme}
            onToggleRemoteIme={touchKeyboard ? undefined : toggleRemoteIme}
            touchMode={touchMode}
            diagnosticsOpen={diagnosticsOpen}
            viewOnly={effectiveDisplayPrefs.viewOnly}
            onResumeControl={() => changeViewOnly(false)}
            onToggleDiagnostics={() => openMobilePage('monitor')}
            onToggleTouchMode={isCoarseDevice ? () => {
              const nextTouch = !touchMode;
              handleToggleTouchMode();
              setMobilePanel('toolbar');
              showSessionTip(nextTouch ? 'switchedToTouch' : 'switchedToMouse');
            } : undefined}
            onToggleKeyboard={toggleSoftKeyboard}
            onCollapse={closeChrome}
            onOpenMenu={openMobilePage}
          />
        </LazyBoundary>
      )}

      {menuOpen && phase === 'live' && !locked && (
        <LazyBoundary locale={locale} variant="dialog" onClose={closeChrome} resetKey={menuOpen}>
          <SessionMenu
            visible={showSessionMenu}
            clipboardSync={clipboardSync && clipboardAllowed}
            clipboardAllowed={clipboardAllowed}
            onToggleClipboardSync={toggleClipboardSync}
            onNotify={showSessionTip}
            onRestart={onRestart}
            mobilePanel={mobilePanel}
            onFitToScreen={() => {
              resetZoom();
              closeChrome();
            }}
            virtualMouse={!touchMode && !effectiveDisplayPrefs.viewOnly ? {
              enabled: mousePanel.open,
              toggle: () => {
                closeChrome();
                mousePanel.toggle();
              },
            } : undefined}
            remoteIme={touchKeyboard ? { enabled: effectiveDisplayPrefs.useRemoteIme, toggle: toggleRemoteIme } : undefined}
            locale={locale}
            audioEnabled={audioEnabled}
            onToggleAudio={toggleAudio}
            mobileLayout={isTouchLayout}
            followWindow={effectiveDisplayPrefs.followWindow}
            onToggleFollowWindow={() => handleUpdateDisplayPrefs({ followWindow: !effectiveDisplayPrefs.followWindow })}
            phase={phase}
            peer={peer}
            sessionWarning={sessionWarning}
            display={display}
            pendingDisplay={pendingDisplay}
            touchMode={touchMode}
            viewOnly={effectiveDisplayPrefs.viewOnly}
            onToggleViewOnly={() => {
              changeViewOnly(!effectiveDisplayPrefs.viewOnly);
              closeChrome();
            }}
            sizes={resolutionOptions?.display === display ? resolutionOptions.sizes : []}
            onResolution={(width, height) => send({ type: 'resolution', display, width, height })}
            statsStore={statsStore}
            telemetryStore={telemetryStore}
            quality={quality}
            customQuality={effectiveDisplayPrefs.customBitrate}
            targetFps={targetFps}
            preferredCodec={effectiveDisplayPrefs.codec}
            trueColor={effectiveDisplayPrefs.trueColor}
            codecSupport={codecSupport}
            privacyEnabled={privacy.enabled}
            privacyPending={privacy.pending}
            onTogglePrivacy={privacy.toggle}
            onClose={closeChrome}
            onOpenFiles={openDesktopFiles}
            fileLabel={fileLabel}
            onOpenConnection={() => {
              setMenuOpen(false);
              setConnectDialog(true);
            }}
            onDisconnect={disconnect}
            onToggleTouchMode={isCoarseDevice ? handleToggleTouchMode : undefined}
            reverseScroll={effectiveDisplayPrefs.reverseMouseWheel}
            onReverseScrollChange={(reverseMouseWheel) => {
              handleUpdateDisplayPrefs({ reverseMouseWheel });
              showSessionTip((language) => `${t(language, 'scrollDirection')} · ${t(language, reverseMouseWheel ? 'scrollDirectionReverse' : 'scrollDirectionNatural')}`);
            }}
            modifierMapping={effectiveDisplayPrefs.modifierMapping}
            onModifierMappingChange={(modifierMapping) => {
              handleUpdateDisplayPrefs({ modifierMapping });
              showSessionTip((language) => `${t(language, 'modifierMapping')} · ${modifierMappingLabel(language, modifierMapping, peer?.platform)}`);
            }}
            onSwitchDisplay={switchDisplay}
            onQuickKey={handleQuickKey}
            showCtrlAltDel={showCtrlAltDel}
            toolbarPin={{
              pinned: toolbarPinned,
              toggle: () => {
                setToolbarPinned(!toolbarPinned);
                showSessionTip(toolbarPinned ? 'toolbarUnpinned' : 'toolbarPinned');
              },
            }}
            onChangeQuality={(q, fps, nextCodec, customQuality) => {
              handleUpdateDisplayPrefs({
                qualityPreset: q,
                targetFps: fps,
                ...(nextCodec !== undefined && { codec: nextCodec }),
                ...(customQuality !== undefined && { customBitrate: customQuality }),
              });
            }}
            onToggleTrueColor={(trueColor) => handleUpdateDisplayPrefs({ trueColor })}
          />
        </LazyBoundary>
      )}
    </>
  );
}
