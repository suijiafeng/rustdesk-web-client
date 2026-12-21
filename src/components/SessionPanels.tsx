import type { ErrorPayload } from '../../shared/errors';
import { lazy, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { useClipboardSync } from '../hooks/useClipboardSync';
import type { useGatewaySession } from '../hooks/useGatewaySession';
import type { usePreferences } from '../hooks/usePreferences';
import type { useRemoteKeyboard } from '../hooks/useRemoteKeyboard';
import type { useRemotePointer } from '../hooks/useRemotePointer';
import type { useSavedDevices } from '../hooks/useSavedDevices';
import type { useVideoPipeline } from '../hooks/useVideoPipeline';
import type { useViewTransform } from '../hooks/useViewTransform';
import type { SoftKeyboardMode } from '../hooks/useKeyboardViewport';
import { passwordKeyFor } from '../lib/directWss/profiles';
import { deviceKeyFor, formatPrimaryId, updateDeviceDisplayPrefs, upsertRecentDevice } from '../lib/devices';
import { resolveEffectiveDisplayPrefs, type DisplayPrefs } from '../lib/displayPrefs';
import type { OpenFileConnection } from '../lib/fileTransferSession';
import type { FileDrop } from '../lib/fileTransferDrop';
import { sessionWarningMessage } from '../lib/errors';
import type { TelemetryStore } from '../lib/sessionStats';
import { Eye, LoaderCircle, WifiOff } from 'lucide-react';
import { formatAutoReconnectStatus } from '../lib/autoReconnect';
import { defaultHomeStyle } from '../lib/homeStyles';
import { switchedToPage, t } from '../lib/i18n';
import { isBrowserRoute, routeLabelKeyFor } from '../lib/routeDiagnostics';
import type { ClientMessage, PeerMessage, QualityLevel, ServerMessage } from '../lib/protocol';
import type { ConnectionPhase } from '../types';
import type { MobilePanel } from './MobileSessionPanel';
import { RustDeskShell } from './RustDeskShell';
import { homeViews } from './home/homeViews';
import { HomeStyleContext } from './HomeStyleContext';
import { LazyBoundary } from './LazyBoundary';
import { modifierMappingLabel } from './ModifierMappingSelect';
import { SessionNotices, type SessionTip } from './SessionNotices';
import { SoftKeyboardBar } from './SoftKeyboardBar';
import type { KeyboardPosition } from './KeyboardDragHandle';

const DiagnosticOverlay = lazy(() =>
  import('./DiagnosticOverlay').then((m) => ({ default: m.DiagnosticOverlay }))
);
const MobileDock = lazy(() =>
  import('./MobileDock').then((m) => ({ default: m.MobileDock }))
);
const SessionHandle = lazy(() =>
  import('./SessionHandle').then((m) => ({ default: m.SessionHandle }))
);
const SessionMenu = lazy(() =>
  import('./SessionMenu').then((m) => ({ default: m.SessionMenu }))
);

const SessionFiles = lazy(() => import('./SessionFiles'));

type Setter<T> = Dispatch<SetStateAction<T>>;

const mobilePageLabels = {
  toolbar: 'sessionToolbar',
  display: 'screens',
  actions: 'moreActions',
  monitor: 'dockMonitor',
} as const;

interface SessionPanelsProps {
  preferences: ReturnType<typeof usePreferences>;
  savedDevices: ReturnType<typeof useSavedDevices>;
  viewport: ReturnType<typeof useViewTransform>;
  video: ReturnType<typeof useVideoPipeline>;
  keyboard: ReturnType<typeof useRemoteKeyboard>;
  pointer: ReturnType<typeof useRemotePointer>;
  gateway: ReturnType<typeof useGatewaySession>;
  clipboard: ReturnType<typeof useClipboardSync>;
  connection: {
    phase: ConnectionPhase;
    detail: string;
    connectionError?: ErrorPayload;
    peer: PeerMessage | null;
    authRequired: boolean;
    gatewayTokenNeedsInput: boolean;
    handleUpdateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
    handleResetDefaults: () => void;
  };
  controls: {
    send: (message: ClientMessage) => void;
    display: number;
    pendingDisplay: number | null;
    requestDisplay: (index: number) => void;
    resolutionOptions: Extract<ServerMessage, { type: 'resolutions' }> | null;
    quality: QualityLevel;
    setQuality: Setter<QualityLevel>;
    targetFps: number;
    setTargetFps: Setter<number>;
    privacyEnabled: boolean;
    privacyPending: boolean;
    setPrivacyPending: Setter<boolean>;
    clipboardSync: boolean;
    clipboardAllowed: boolean;
    toggleClipboardSync: () => void;
    audioEnabled: boolean;
    toggleAudio: () => Promise<void>;
    showCtrlAltDel: boolean;
  };
  chrome: {
    homeFileSession: OpenFileConnection | null;
    setHomeFileSession: Setter<OpenFileConnection | null>;
    onFileActivityChange?: (active: boolean) => void;
    fileConnection: OpenFileConnection | null;
    setFileConnection: Setter<OpenFileConnection | null>;
    fileEnqueueRef?: RefObject<((files: readonly File[], skippedDirectories: number) => boolean) | null>;
    filesMinimized: boolean;
    setFilesCollapsed: Setter<boolean>;
    pendingDrop?: FileDrop | null;
    setPendingDrop?: Setter<FileDrop | null>;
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
    connectDialog: boolean;
    setConnectDialog: Setter<boolean>;
    softKeys: boolean;
    softKeyboardMode: SoftKeyboardMode;
    softKeyboardInputRef: RefObject<HTMLInputElement | null>;
    closeChrome: () => void;
    toggleSoftKeyboard: () => void;
    switchSoftKeyboard: (mode: SoftKeyboardMode) => void;
    hideSoftKeyboard: () => void;
    isMobileViewport: boolean;
    isCoarseDevice: boolean;
    isTouchLayout: boolean;
    touchKeyboard: boolean;
    remoteInput: boolean;
    isFullscreen?: boolean;
    toggleFullscreen?: () => void;
  };
  notices: {
    restartState: 'requested' | 'waiting' | null;
    sessionTip: SessionTip | null;
    showSessionTip: (message: SessionTip['message'], error?: boolean) => void;
  };
  diagnostics: {
    diagnosticsOpen: boolean;
    setDiagnosticsOpen: Setter<boolean>;
    telemetryStore: TelemetryStore;
  };
}

export function SessionPanels({
  preferences, savedDevices, viewport, video, keyboard, pointer, gateway, clipboard,
  connection, controls, chrome, notices, diagnostics,
}: SessionPanelsProps) {
  const {
    locale, localePreference, theme, homeStyle, displayPrefs,
    changeLocale, changeTheme, changeHomeStyle, mode, directIpEnabled, host, port, peerId, idServer,
    relayServer, serverKey, forceRelay, setMode, handleToggleDirectIp, setConnectionField,
    webRtcMode, setWebRtcMode, saveServerSettings,
  } = preferences;
  const {
    gatewayAuthenticated, loginGatewaySession, logoutGatewaySession,
    vaultStatus, setupVault, unlockVault, lockVault, changeVaultPassword, resetVault,
    devices, setDevices, savedPasswordKeys, resolveDevicePassword,
    passwordStorageFailed, setPasswordStorageFailed, handleClearSavedPassword,
    handleClearAllSavedPasswords, handleToggleFavorite, handleRenameDevice, handleRemoveDevice,
  } = savedDevices;
  const { pageZoomed, pageZoomResetFailed, pageZoomDismissed, resetPageZoom, dismissPageZoomBanner, box, viewMode, setViewMode, setPan, zoom, setZoom, remoteW, remoteH, keyboardLayout, visibleViewport } = viewport;
  const { statsStore, sessionWarning, hasRenderedFrame } = video;
  const { sendText, sendChord, handleQuickKey } = keyboard;
  const { touchMode, handleToggleTouchMode } = pointer;
  const { connectSession, disconnect, requestRestart, handleDismissError, codecSupport } = gateway;
  const { phase, detail, connectionError, peer, authRequired, gatewayTokenNeedsInput, handleUpdateDisplayPrefs, handleResetDefaults } = connection;
  const keyboardPositionRef = useRef<KeyboardPosition | null>(null);
  useEffect(() => {
    if (phase !== 'live') keyboardPositionRef.current = null;
  }, [phase]);
  const {
    send, display, pendingDisplay, requestDisplay, resolutionOptions, quality, setQuality, targetFps, setTargetFps,
    privacyEnabled, privacyPending, setPrivacyPending, clipboardSync, clipboardAllowed,
    toggleClipboardSync, audioEnabled, toggleAudio, showCtrlAltDel,
  } = controls;
  const {
    handleX, setHandleX, toolbarExpanded, setToolbarExpanded, toolbarPinned, setToolbarPinned,
    mobilePanel, setMobilePanel, menuOpen, setMenuOpen, connectDialog, setConnectDialog,
    softKeys, softKeyboardMode, softKeyboardInputRef, closeChrome, toggleSoftKeyboard,
    switchSoftKeyboard, hideSoftKeyboard, isMobileViewport, isCoarseDevice, isTouchLayout, touchKeyboard, remoteInput,
    isFullscreen, toggleFullscreen,
  } = chrome;
  const { restartState, sessionTip, showSessionTip } = notices;
  const { diagnosticsOpen, setDiagnosticsOpen, telemetryStore } = diagnostics;
  useEffect(() => {
    if (isTouchLayout && phase === 'live' && sessionWarning) {
      showSessionTip(locale => sessionWarningMessage(locale, sessionWarning), true);
    }
  }, [isTouchLayout, phase, sessionWarning, showSessionTip]);
  const locked = vaultStatus === 'locked';
  const inStageReconnect = !locked && ((gateway.reconnectingSession && phase !== 'live') || video.awaitingFreshFrame);
  const retry = gateway.autoReconnect;
  const showConnectSheet = locked || ((phase !== 'live' || connectDialog) && !inStageReconnect);
  const showSession = phase === 'live' && !showConnectSheet && !inStageReconnect;
  const showSessionMenu = menuOpen && showSession;
  const showHandle = showSession && !menuOpen && !isTouchLayout;
  const showMobileDock = showSession && !softKeys && isTouchLayout;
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
    peer?.hostname || peer?.username || (gateway.liveTarget && formatPrimaryId(gateway.liveTarget)) || t(locale, 'remoteDevice');
  const routeLabel = t(locale, routeLabelKeyFor(peer?.route) ?? 'routeUnknown');
  const stageViewport = keyboardLayout.viewport ?? visibleViewport;
  const toggleRemoteIme = () => {
    const enabled = !displayPrefs.useRemoteIme;
    handleUpdateDisplayPrefs({ useRemoteIme: enabled });
    showSessionTip(language => `${t(language, 'optUseRemoteIme')} · ${t(language, enabled ? 'optionOn' : 'optionOff')}`);
  };
  const changeViewOnly = (viewOnly: boolean) => {
    if (viewOnly === displayPrefs.viewOnly) return;
    handleUpdateDisplayPrefs({ viewOnly });
    showSessionTip(viewOnly ? 'viewOnlyActive' : 'controlResumed');
  };
  const switchDisplay = (index: number) => {
    const monitor = peer?.displays.find(item => item.index === index);
    if (monitor && monitor.online !== false) requestDisplay(index);
  };
  const togglePrivacy = () => {
    if (!peer?.privacyAllowed || privacyPending || displayPrefs.viewOnly) return;
    setPrivacyPending(true);
    send({ type: 'privacy', enabled: !privacyEnabled });
    showSessionTip('privacyWaiting');
  };
  const liveDeviceKey = phase === 'live' && gateway.liveTarget ? deviceKeyFor(gateway.liveTarget) : null;
  const activeDevicePrefs = liveDeviceKey ? devices.find(device => device.key === liveDeviceKey)?.prefs : undefined;
  const sessionDisplayPrefs = resolveEffectiveDisplayPrefs(displayPrefs, activeDevicePrefs);
  const resetZoom = () => {
    setViewMode('fit');
    setZoom(1);
    setPan({ panX: 0, panY: 0 });
    if (liveDeviceKey) setDevices(prev => updateDeviceDisplayPrefs(prev, liveDeviceKey, { viewStyle: 'fit', zoom: 1 }));
    showSessionTip(isTouchLayout ? 'fitToScreen' : 'viewStyleFit');
  };

  // Show the optional startup view once, never when returning from a session or switching styles.
  const [showStartup, setShowStartup] = useState(() =>
    vaultStatus === 'unconfigured' && Boolean(homeViews[homeStyle].StartupScreen)
  );
  const [fileActivity, setFileActivity] = useState('');
  const [switchRequested, setSwitchRequested] = useState(false);
  const busyFiles = useRef({ home: false, desktop: false });
  const reportFileActivity = (source: 'home' | 'desktop', active: boolean) => {
    const sessions = busyFiles.current;
    if (sessions[source] === active) return;
    sessions[source] = active;
    chrome.onFileActivityChange?.(sessions.home || sessions.desktop);
  };
  const fileLabel = chrome.filesMinimized && fileActivity ? `${t(locale, 'fileTransfer')} · ${fileActivity}` : t(locale, 'fileTransfer');
  const openDesktopFiles = peer?.fileTransferAllowed === true && !displayPrefs.viewOnly ? () => {
    if (!chrome.fileConnection) {
      const open = gateway.fileConnectionForCurrentDesktop();
      if (!open) return;
      chrome.setPendingDrop?.(null);
      chrome.setFileConnection(() => open);
    }
    chrome.setFilesCollapsed(false);
    setMenuOpen(false);
    setDiagnosticsOpen(false);
  } : undefined;

  return (
    <>
      {!locked && pageZoomed && !pageZoomDismissed && (
        <div
          className="page-zoom-banner"
          data-testid="page-zoom-banner"
          role="status"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <span>{t(locale, pageZoomResetFailed ? 'pageZoomedBlocked' : 'pageZoomedBanner')}</span>
          <button
            type="button"
            className="rd-btn primary"
            style={{ minHeight: 32, padding: '4px 10px' }}
            data-testid="page-zoom-reset"
            onClick={pageZoomResetFailed ? () => window.location.reload() : () => resetPageZoom(true)}
          >
            {t(locale, pageZoomResetFailed ? 'reload' : 'reset')}
          </button>
          <button
            type="button"
            className="page-zoom-dismiss"
            aria-label={t(locale, 'close')}
            onClick={dismissPageZoomBanner}
          >
            ×
          </button>
        </div>
      )}

      {showHandle && (
        <LazyBoundary locale={locale} variant="inline" resetKey={phase}>
          <SessionHandle
            locale={locale}
            handleX={handleX}
            stageWidth={box.w}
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
            useRemoteIme={displayPrefs.useRemoteIme}
            onToggleRemoteIme={toggleRemoteIme}
            privacyAllowed={Boolean(peer?.privacyAllowed)}
            privacyEnabled={privacyEnabled}
            privacyPending={privacyPending}
            viewOnly={displayPrefs.viewOnly}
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
            onToggleViewMode={() => {
              if (viewMode === 'fit') {
                setViewMode('original');
                setPan({
                  panX: (box.w - remoteW) / 2,
                  panY: (box.h - remoteH) / 2,
                });
                if (liveDeviceKey) setDevices(prev => updateDeviceDisplayPrefs(prev, liveDeviceKey, { viewStyle: 'original', zoom: 1 }));
                showSessionTip('viewStyleOriginal');
              } else {
                resetZoom();
              }
            }}
            onResetZoom={resetZoom}
            onToggleFullscreen={toggleFullscreen}
            onToggleAudio={() => { void toggleAudio(); }}
            onToggleClipboardSync={toggleClipboardSync}
            onOpenFiles={openDesktopFiles}
            fileLabel={fileLabel}
            fileActivity={chrome.filesMinimized ? fileActivity : undefined}
            onTogglePrivacy={togglePrivacy}
            onOpenMenu={() => {
              setMenuOpen(true);
              showSessionTip(switchedToPage('menuTabControl'));
            }}
            onDisconnect={disconnect}
          />
        </LazyBoundary>
      )}

      {!locked && restartState && <div className="restart-notice" role="status" data-session-notice
        onPointerDown={event => event.stopPropagation()}>
        {t(locale, restartState === 'requested' ? 'restartWaiting' : 'retryWaiting')}
        <button type="button" onClick={disconnect}>
          {t(locale, restartState === 'requested' ? 'stopWaitingDisconnect' : 'stopWaiting')}
        </button>
      </div>}

      {!locked && diagnosticsOpen && phase === 'live' && (
        <LazyBoundary locale={locale} variant="inline" onClose={closeMonitor} resetKey={diagnosticsOpen}>
          <DiagnosticOverlay
            locale={locale}
            statsStore={statsStore}
            telemetryStore={telemetryStore}
            routeLabel={routeLabel}
            browserDirect={isBrowserRoute(peer?.route)}
            encrypted={peer?.encrypted}
            preferredCodec={displayPrefs.codec}
            onClose={closeMonitor}
          />
        </LazyBoundary>
      )}

      {showHandle && displayPrefs.viewOnly && (
        <div className="session-view-only" data-testid="view-only-banner" data-session-notice
          onPointerDown={e => e.stopPropagation()} onPointerUp={e => e.stopPropagation()}>
          <span role="status"><Eye size={15} aria-hidden="true" />{t(locale, 'viewOnlyActive')}</span>
          <button type="button" data-testid="resume-control" onClick={() => changeViewOnly(false)}>
            {t(locale, 'resumeControl')}
          </button>
        </div>
      )}
      {!locked && <SessionNotices
        locale={locale}
        phase={phase}
        sessionTip={sessionTip}
        clipboardSync={clipboardSync}
        clipboardAllowed={clipboardAllowed}
        clipboard={clipboard}
      />}
      {showMobileDock && (
        <LazyBoundary locale={locale} variant="inline" resetKey={phase}>
          <MobileDock
            locale={locale}
            activePanel={menuOpen ? mobilePanel : null}
            mousePanel={{
              ...pointer.mousePanel,
              prefs: displayPrefs.mousePanel,
              save: mousePanel => handleUpdateDisplayPrefs({ mousePanel }),
            }}
            useRemoteIme={displayPrefs.useRemoteIme}
            onToggleRemoteIme={touchKeyboard ? undefined : toggleRemoteIme}
            touchMode={touchMode}
            diagnosticsOpen={diagnosticsOpen}
            viewOnly={displayPrefs.viewOnly}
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

      {inStageReconnect && (
        <div
          className="stage-reconnect-overlay"
          data-has-frame={hasRenderedFrame}
          data-testid="stage-reconnect-banner"
          onPointerDown={(e) => e.stopPropagation()}
          onPointerUp={(e) => e.stopPropagation()}
        >
          <div className="stage-reconnect-card">
            {retry ? <WifiOff size={16} aria-hidden="true" />
              : <LoaderCircle size={16} className="motion-safe:animate-spin" aria-hidden="true" />}
            <span role="status" className="font-mono-tabular stage-reconnect-status" data-testid="auto-reconnect-status">
              {video.awaitingFreshFrame ? t(locale, 'restoringPicture')
                : retry?.waitingForNetwork ? t(locale, 'waitingForNetwork')
                : formatAutoReconnectStatus(locale, retry ?? {
                  attempt: Math.max(1, gateway.autoReconnectAttempt),
                  maxAttempts: gateway.autoReconnectMaxAttempts,
                  dialing: true,
                })}
            </span>
            <div className="stage-reconnect-actions">
              {retry && !retry.waitingForNetwork && !retry.waitingForFocus && retry.secondsLeft > 0 && (
                <button
                  type="button"
                  className="rd-btn primary stage-reconnect-btn"
                  data-testid="auto-reconnect-now"
                  onClick={gateway.retryAutoReconnectNow}
                >
                  {t(locale, 'reconnectNow')}
                </button>
              )}
              <button
                type="button"
                className="rd-btn stage-reconnect-btn"
                data-testid="auto-reconnect-cancel"
                onClick={gateway.cancelAutoReconnect}
              >
                {t(locale, 'cancel')}
              </button>
            </div>
          </div>
        </div>
      )}
      {showConnectSheet && (
        <RustDeskShell
          key={savedDevices.externalResetVersion}
          locale={locale}
          localePreference={localePreference}
          isDesktop={!(isMobileViewport || (isCoarseDevice && box.h > 0 && box.h <= 540 && box.w > box.h))}
          theme={theme}
          homeStyle={homeStyle}
          onDismissStartup={showStartup ? () => setShowStartup(false) : undefined}
          sessionResuming={gateway.reconnectingSession || restartState !== null || chrome.fileConnection !== null}
          homeFileSession={chrome.homeFileSession}
          setHomeFileSession={chrome.setHomeFileSession}
          displayPrefs={displayPrefs}
          onChangeLocale={changeLocale}
          onChangeTheme={changeTheme}
          onChangeHomeStyle={changeHomeStyle}
          onUpdateDisplayPrefs={handleUpdateDisplayPrefs}
          mode={mode}
          directIpEnabled={directIpEnabled}
          webRtcMode={webRtcMode}
          directWssProfiles={preferences.directWssProfiles}
          gatewayHealth={gateway.gatewayHealth}
          routeQuality={gateway.routeQuality}
          liveTarget={gateway.liveTarget}
          releasedTarget={chrome.fileConnection ? null : gateway.releasedTarget}
          onDismissReleasedTarget={gateway.dismissReleasedTarget}
          phase={phase}
          host={host}
          port={port}
          peerId={peerId}
          idServer={idServer}
          relayServer={relayServer}
          serverKey={serverKey}
          forceRelay={forceRelay}
          authRequired={authRequired}
          gatewayAuthenticated={gatewayAuthenticated}
          gatewayTokenNeedsInput={gatewayTokenNeedsInput}
          onDismissStorageError={passwordStorageFailed ? () => setPasswordStorageFailed(false) : undefined}
          onDismissGatewayNotice={savedDevices.gatewaySessionExpired ? savedDevices.dismissGatewayNotice : undefined}
          onAuthenticateGateway={loginGatewaySession}
          onLogoutGateway={logoutGatewaySession}
          migration={savedDevices.migration}
          vaultStatus={vaultStatus}
          vaultAutoLockMinutes={preferences.vaultAutoLockMinutes}
          onChangeVaultAutoLock={preferences.setVaultAutoLockMinutes}
          onSetupVault={setupVault}
          onUnlockVault={async password => {
            await unlockVault(password);
            // A different tab may have set a password while this tab was still at startup.
            setShowStartup(false);
          }}
          onLockVault={lockVault}
          onChangeVaultPassword={changeVaultPassword}
          onResetVault={() => {
            resetVault();
            setShowStartup(false);
          }}
          detail={detail}
          connectionError={connectionError}
          sessionWarning={sessionWarning}
          autoReconnect={gateway.autoReconnect}
          onCancelAutoReconnect={gateway.cancelAutoReconnect}
          touchMode={touchMode}
          isTouchLayout={isTouchLayout}
          devices={devices}
          savedPasswordKeys={savedPasswordKeys}
          resolveDevicePassword={resolveDevicePassword}
          onChangeMode={setMode}
          onToggleDirectIp={handleToggleDirectIp}
          onChangeWebRtcMode={setWebRtcMode}
          onSaveServerSettings={saveServerSettings}
          onChangeField={setConnectionField}
          onClearSavedPassword={handleClearSavedPassword}
          onClearAllSavedPasswords={handleClearAllSavedPasswords}
          onResetDefaults={handleResetDefaults}
          onToggleFavorite={handleToggleFavorite}
          onRenameDevice={handleRenameDevice}
          onRemoveDevice={handleRemoveDevice}
          onToggleTouchMode={handleToggleTouchMode}
          onSwitchBlockedByFiles={chrome.fileConnection ? () => {
            setSwitchRequested(true);
            chrome.setFilesCollapsed(false);
          } : undefined}
          onConnect={req => void connectSession(req)}
          onGatewayTokenRejected={gateway.rejectGatewayToken}
          onFileAuthenticated={(target, hostInfo) => {
            const details = target.mode === 'direct'
              ? { mode: 'direct' as const, host: target.host?.trim(), port: target.port?.trim() || '21118' }
              : { mode: 'id' as const, peerId: target.peerId, idServer: target.idServer?.trim(),
                  relayServer: target.relayServer?.trim(), serverKey: target.serverKey?.trim(), forceRelay: target.forceRelay };
            const key = passwordKeyFor(details, preferences.directWssProfiles);
            savedDevices.setDevices(previous => upsertRecentDevice(previous,
              { ...details, hostname: hostInfo.hostname, platform: hostInfo.platform }, Date.now()));
            if (!target.directWssUrl) {
              savedDevices.setGatewayTokenRejected(false);
              savedDevices.setGatewayAuthenticated(true);
            }
            if (target.remember && target.password) savedDevices.rememberDevicePassword(key, target.password);
            else if (!target.remember) handleClearSavedPassword(key);
          }}
          onDisconnect={disconnect}
          onDismissError={handleDismissError}
          onClose={closeChrome}
        />
      )}

      {/* A vault lock can unmount the home form while a transfer is running. */}
      {chrome.homeFileSession && <LazyBoundary
        locale={locale}
        variant="dialog"
        onClose={() => chrome.setHomeFileSession(null)}
        resetKey={Boolean(chrome.homeFileSession)}
      >
        <HomeStyleContext.Provider value={phase === 'live' ? defaultHomeStyle : homeStyle}>
          <SessionFiles locale={locale} open={chrome.homeFileSession} onAuthenticateGateway={loginGatewaySession}
            persistentSessionDays={gateway.gatewayHealth.persistentSessionDays}
            locked={locked} onBusyChange={active => reportFileActivity('home', active)}
            onClose={() => chrome.setHomeFileSession(null)} />
        </HomeStyleContext.Provider>
      </LazyBoundary>}

      {chrome.fileConnection && <LazyBoundary
        locale={locale}
        variant="dialog"
        resetKey={Boolean(chrome.fileConnection)}
        onClose={() => {
          setSwitchRequested(false);
          chrome.setFilesCollapsed(false);
          setFileActivity('');
          chrome.setPendingDrop?.(null);
          chrome.setFileConnection(null);
        }}
      >
        <SessionFiles locale={locale} open={chrome.fileConnection} desktopDisconnected={phase !== 'live'}
          locked={locked} onBusyChange={active => reportFileActivity('desktop', active)}
          onAuthenticateGateway={loginGatewaySession}
          persistentSessionDays={gateway.gatewayHealth.persistentSessionDays}
          initialUploads={chrome.pendingDrop?.files} skippedDirectories={chrome.pendingDrop?.skippedDirectories}
          minimized={chrome.filesMinimized} onActivity={setFileActivity} switchRequested={switchRequested}
          enqueueFilesRef={chrome.fileEnqueueRef}
          onMinimize={openDesktopFiles && phase === 'live' ? () => {
            setSwitchRequested(false);
            chrome.setFilesCollapsed(true);
          } : undefined}
          accessBlocked={displayPrefs.viewOnly || peer?.fileTransferAllowed === false} onClose={() => {
            setSwitchRequested(false);
            chrome.setFilesCollapsed(false);
            setFileActivity('');
            chrome.setPendingDrop?.(null);
            chrome.setFileConnection(null);
          }} />
      </LazyBoundary>}

      {showSessionMenu && (
        <LazyBoundary locale={locale} variant="dialog" onClose={closeChrome} resetKey={menuOpen}>
          <SessionMenu
            clipboardSync={clipboardSync && clipboardAllowed}
            clipboardAllowed={clipboardAllowed}
            onToggleClipboardSync={toggleClipboardSync}
            onNotify={showSessionTip}
            onRestart={requestRestart}
            mobilePanel={mobilePanel}
            onFitToScreen={() => {
              resetZoom();
              closeChrome();
            }}
            virtualMouse={!touchMode && !displayPrefs.viewOnly ? {
              enabled: pointer.mousePanel.open,
              toggle: () => {
                closeChrome();
                pointer.mousePanel.toggle();
              },
            } : undefined}
            remoteIme={touchKeyboard ? { enabled: displayPrefs.useRemoteIme, toggle: toggleRemoteIme } : undefined}
            locale={locale}
            audioEnabled={audioEnabled}
            onToggleAudio={toggleAudio}
            mobileLayout={isTouchLayout}
            followWindow={displayPrefs.followWindow}
            onToggleFollowWindow={() => handleUpdateDisplayPrefs({ followWindow: !displayPrefs.followWindow })}
            phase={phase}
            peer={peer}
            sessionWarning={sessionWarning}
            display={display}
            pendingDisplay={pendingDisplay}
            touchMode={touchMode}
            viewOnly={displayPrefs.viewOnly}
            onToggleViewOnly={() => {
              changeViewOnly(!displayPrefs.viewOnly);
              closeChrome();
            }}
            sizes={resolutionOptions?.display === display ? resolutionOptions.sizes : []}
            onResolution={(width, height) => send({ type: 'resolution', display, width, height })}
            statsStore={statsStore}
            telemetryStore={telemetryStore}
            quality={quality}
            customQuality={sessionDisplayPrefs.customBitrate}
            targetFps={targetFps}
            preferredCodec={sessionDisplayPrefs.codec}
            trueColor={sessionDisplayPrefs.trueColor}
            codecSupport={codecSupport}
            privacyEnabled={privacyEnabled}
            privacyPending={privacyPending}
            onTogglePrivacy={togglePrivacy}
            onClose={closeChrome}
            onOpenFiles={openDesktopFiles}
            fileLabel={fileLabel}
            onOpenConnection={() => {
              setMenuOpen(false);
              setConnectDialog(true);
            }}
            onDisconnect={disconnect}
            onToggleTouchMode={isCoarseDevice ? handleToggleTouchMode : undefined}
            reverseScroll={displayPrefs.reverseMouseWheel}
            onReverseScrollChange={reverseMouseWheel => {
              handleUpdateDisplayPrefs({ reverseMouseWheel });
              showSessionTip(language => `${t(language, 'scrollDirection')} · ${t(language, reverseMouseWheel ? 'scrollDirectionReverse' : 'scrollDirectionNatural')}`);
            }}
            modifierMapping={displayPrefs.modifierMapping}
            onModifierMappingChange={modifierMapping => {
              handleUpdateDisplayPrefs({ modifierMapping });
              showSessionTip(language => `${t(language, 'modifierMapping')} · ${modifierMappingLabel(language, modifierMapping, peer?.platform)}`);
            }}
            onSwitchDisplay={switchDisplay}
            onQuickKey={handleQuickKey}
            showCtrlAltDel={showCtrlAltDel}
            toolbarPin={{ pinned: toolbarPinned, toggle: () => {
              setToolbarPinned(!toolbarPinned);
              showSessionTip(toolbarPinned ? 'toolbarUnpinned' : 'toolbarPinned');
            } }}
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

      {!locked && softKeys && remoteInput && (
        <SoftKeyboardBar
          useRemoteIme={displayPrefs.useRemoteIme}
          touchKeyboard={touchKeyboard}
          onPasteText={clipboardSync && clipboardAllowed ? clipboard.sendLocal : undefined}
          locale={locale}
          remotePlatform={peer?.platform}
          inputRef={softKeyboardInputRef}
          composingRef={pointer.softKeyboardComposingRef}
          mode={softKeyboardMode}
          positionRef={keyboardPositionRef}
          singleRow={keyboardLayout.singleRow}
          onNotify={showSessionTip}
          reservedSpace={keyboardLayout.reservedSpace}
          waitingForIme={keyboardLayout.waitingForIme}
          viewportWidth={stageViewport?.width ?? box.w}
          viewportHeight={stageViewport?.height ?? box.h}
          onSwitchMode={switchSoftKeyboard}
          onSendText={sendText}
          onSendControl={(action, control) => send({ type: 'key', action, control })}
          onSendChord={sendChord}
          onHide={hideSoftKeyboard}
        />
      )}
    </>
  );
}
