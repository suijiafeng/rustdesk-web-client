import { recordIssue } from './lib/errorLog';
import { createPointerSender } from './lib/pointerSend';
import type { ErrorPayload } from '../shared/errors';
import { EMPTY_STATS, useVideoPipeline } from './hooks/useVideoPipeline';
import { useClipboardSync } from './hooks/useClipboardSync';
import { useDisplaySwitch } from './hooks/useDisplaySwitch';
import { useDiagnosticsPing } from './hooks/useDiagnosticsPing';
import { useFileTransferDialogs } from './hooks/useFileTransferDialogs';
import { usePreferences, type SensitiveConnectionProfile } from './hooks/usePreferences';
import { useRemoteAudio } from './hooks/useRemoteAudio';
import { useSavedDevices } from './hooks/useSavedDevices';
import { useViewTransform } from './hooks/useViewTransform';
import { useRemoteKeyboard } from './hooks/useRemoteKeyboard';
import { useRemotePointer } from './hooks/useRemotePointer';
import { useGatewaySession } from './hooks/useGatewaySession';
import { useSessionChrome, type SessionChromeBridge } from './hooks/useSessionChrome';
import { useSessionEnvironment } from './hooks/useSessionEnvironment';
import { useSessionPrivacy } from './hooks/useSessionPrivacy';
import { useSessionRestart, type SessionRestartActions } from './hooks/useSessionRestart';
import { useDesktopIdle, type DesktopPower } from './hooks/useDesktopIdle';
import type { RemoteSocket } from './lib/remoteSocket';
import type { OpenFileConnection } from './lib/fileTransferSession';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { RemoteStage } from './components/RemoteStage';
import { SessionPanels } from './components/SessionPanels';
import {
  type ConnectRequest,
  type ConnectionPhase,
} from './components/RustDeskShell';
import { isTextBeamCursor, type CursorShape } from './lib/cursorDetect';
import { cursorImageToCss } from './lib/cursorImages';
import { useSessionDevicePrefs, type SessionPrefsActions } from './hooks/useSessionDevicePrefs';
import type { ConnectionTarget } from './lib/devices';
import { isLocalMacPlatform, normalizeDisplayPrefs } from './lib/displayPrefs';
import { formatConnectionError } from './lib/errors';
import { defaultHomeStyle } from './lib/homeStyles';
import { t, type I18nKey } from './lib/i18n';
import { shouldAllowPageZoom, shouldEnableRemotePointerInput } from './lib/inputIsolation';
import { remoteKeyboardProfile, resolveModifierMap } from './lib/keys';
import {
  type ClientMessage,
  type PeerMessage,
  type QualityLevel,
  type ServerMessage,
} from './lib/protocol';

function detectCoarsePointer(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(pointer: coarse)').matches ||
    (navigator.maxTouchPoints > 0 && !window.matchMedia?.('(pointer: fine)').matches)
  );
}

export default function App() {
  const isCoarseDevice = detectCoarsePointer();
  const persistProfileRef = useRef<(profile: SensitiveConnectionProfile) => void>(() => {});
  const preferences = usePreferences(isCoarseDevice, profile => persistProfileRef.current(profile));
  const {
    locale, displayPrefs, setDisplayPrefs, displayPrefsRef,
  } = preferences;
  const [phase, setPhase] = useState<ConnectionPhase>('idle');
  const [reconnectingSession, setReconnectingSession] = useState(false);
  const reconnectRequest = useRef<ConnectRequest | null>(null);
  const connectRetryRef = useRef<(req: ConnectRequest) => void>(() => {});
  const restartActionsRef = useRef<SessionRestartActions | null>(null);
  const restart = useSessionRestart({
    phase,
    reconnectRequest,
    connectRetryRef,
    actionsRef: restartActionsRef,
  });
  const { restartState } = restart;
  const resuming = reconnectingSession || restartState !== null;
  const [fileBusy, setFileBusy] = useState(false);
  const resetFilesRef = useRef<() => void>(() => {});
  const openDesktopConnectionRef = useRef<() => OpenFileConnection | null>(() => null);
  const savedDevices = useSavedDevices({
    getSensitiveProfile: () => preferences.profileRef.current,
    applySensitiveProfile: preferences.applySensitiveProfile,
    clearSensitiveProfile: preferences.clearSensitiveProfile,
    autoLockMinutes: preferences.vaultAutoLockMinutes,
    autoLockPaused: phase === 'live' || phase === 'connecting' || resuming || fileBusy,
    onVaultLocked: handleVaultClosed,
  });
  const screenLocked = savedDevices.vaultStatus === 'locked';
  persistProfileRef.current = savedDevices.persistProfileToVault;
  const devicesRef = useRef(savedDevices.devices);
  devicesRef.current = savedDevices.devices;
  const [authRequired, setAuthRequired] = useState(false);
  const gatewayTokenNeedsInput = savedDevices.gatewayTokenRejected || (authRequired && !savedDevices.gatewayAuthenticated);

  const [detailKey, setDetailKey] = useState<I18nKey | null>('detailIdle');
  const [connectionError, setConnectionError] = useState<ErrorPayload>();
  const detail = detailKey ? t(locale, detailKey) : connectionError ? formatConnectionError(locale, connectionError).message : '';
  const setStatusDetail = useCallback((key: I18nKey | null, error?: ErrorPayload) => {
    if (error) void recordIssue('logConnection', error);
    else if (key === 'detailHostRejected' || key === 'detailNoCodecs' || key === 'detailMissingHost' ||
      key === 'detailMissingId' || key === 'restartFailed' || key === 'retryEnded') void recordIssue(key);
    setConnectionError(error);
    setDetailKey(key);
  }, []);
  const [resolutionOptions, setResolutionOptions] = useState<Extract<ServerMessage, { type: 'resolutions' }> | null>(null);
  const followCursorRef = useRef<(x: number, y: number) => void>(() => {});
  const [peer, setPeer] = useState<PeerMessage | null>(null);
  const { shortcutModifier, showCtrlAltDel } = remoteKeyboardProfile(peer?.platform);
  const wsRef = useRef<WebSocket | RemoteSocket | null>(null);
  const powerRef = useRef<DesktopPower>('active');
  const inputBlockedRef = useRef(true);
  const [pointerSender] = useState(() => createPointerSender(
    () => !inputBlockedRef.current && powerRef.current !== 'paused' && wsRef.current?.readyState === WebSocket.OPEN
      ? wsRef.current : null,
    error => { void recordIssue('logConnection', error, 'warning'); },
  ));
  useEffect(() => pointerSender.cancel, [pointerSender]);
  // Send JSON helper
  const send = useCallback((msg: ClientMessage) => {
    // Block queued pointer/keyboard callbacks too, including the interval before
    // React commits the overlay. Always let held buttons and keys release.
    if ((inputBlockedRef.current || powerRef.current === 'paused') && (msg.type === 'text' ||
        ((msg.type === 'mouse' || msg.type === 'key') && msg.action !== 'up'))) return false;
    // Late decoder requests and remote focus events must not restart capture.
    if (powerRef.current === 'paused' && (msg.type === 'switchDisplay' || msg.type === 'refresh')) return false;
    const sock = wsRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) return false;
    if (msg.type === 'mouse') return pointerSender.send(sock, msg);
    if (msg.type === 'key' || msg.type === 'text') pointerSender.flushWheel();
    sock.send(JSON.stringify(msg));
    return true;
  }, [pointerSender]);

  const [quality, setQuality] = useState<QualityLevel>(displayPrefs.qualityPreset);
  const [targetFps, setTargetFps] = useState(displayPrefs.targetFps);
  const phaseRef = useRef<ConnectionPhase>(phase);
  phaseRef.current = phase;
  const stageRef = useRef<HTMLElement>(null);
  const captureRef = useRef<HTMLInputElement>(null);
  const touchKeyboard = isCoarseDevice;
  const chromeBridgeRef = useRef<SessionChromeBridge>({
    isFilesOpen: () => false,
    watchSystemKeyboard: () => {},
    switchKeyboardMode: () => {},
  });
  const chrome = useSessionChrome({
    phase,
    screenLocked,
    touchKeyboard,
    displayPrefsRef,
    stageRef,
    captureRef,
    bridgeRef: chromeBridgeRef,
  });
  const {
    sessionTip, showSessionTip, clearSessionTip,
    handleX, setHandleX, toolbarExpanded, setToolbarExpanded, toolbarPinned, setToolbarPinned,
    mobilePanel, setMobilePanel, menuOpen, setMenuOpen, connectDialog, setConnectDialog,
    softKeys, setSoftKeys, touchKeyboardMode, softKeyboardMode, resetSessionKeyboard,
    softKeyboardInputRef, chromeRef, focusDesktopCapture, closeChrome,
    hideSoftKeyboard, openSoftKeyboard, switchSoftKeyboard, toggleSoftKeyboard,
    focusDesktopToolbar, returnFromDesktopToolbar,
  } = chrome;
  const currentTarget = reconnectRequest.current;
  const liveTarget: ConnectionTarget | undefined = currentTarget?.mode && {
    mode: currentTarget.mode, peerId: currentTarget.peerId, idServer: currentTarget.idServer,
    serverKey: currentTarget.serverKey, host: currentTarget.host, port: currentTarget.port,
    relayServer: currentTarget.relayServer, forceRelay: currentTarget.forceRelay,
  };
  const prefsActionsRef = useRef<SessionPrefsActions | null>(null);
  const sessionPrefs = useSessionDevicePrefs({
    phase,
    phaseRef,
    liveTarget,
    devices: savedDevices.devices,
    devicesRef,
    setDevices: savedDevices.setDevices,
    globalDisplayPrefs: displayPrefs,
    setGlobalDisplayPrefs: setDisplayPrefs,
    displayPrefsRef,
    defaultTouchMode: preferences.touchMode,
    setDefaultTouchMode: preferences.setTouchMode,
    setQuality,
    setTargetFps,
    send,
    actionsRef: prefsActionsRef,
  });
  const { effectiveDisplayPrefs, effectiveTouchMode } = sessionPrefs;
  const { display, setDisplay, pendingDisplay, requestDisplay } = useDisplaySwitch(phase, send, showSessionTip);
  const {
    diagnosticsOpen,
    setDiagnosticsOpen,
    diagStateRef,
    lastInboundAtRef,
    onSilentDisconnectRef,
    probeDiagnosticsNow,
    telemetryStore,
    resetDiagnostics,
    resetQualityWindow,
  } = useDiagnosticsPing({ phase, wsRef, powerRef });
  const networkDegradeRef = useRef<() => void>(() => {});
  const video = useVideoPipeline({
    phase, send, powerRef, inputBlockedRef, targetFps, quality, customBitrate: effectiveDisplayPrefs.customBitrate,
    settingsKey: `${quality}:${effectiveDisplayPrefs.customBitrate}:${effectiveDisplayPrefs.codec}:${effectiveDisplayPrefs.trueColor}`,
    telemetryStore,
    onNetworkDegrade: () => networkDegradeRef.current(),
  });
  const { statsStore, videoLayout, decoderRef, sizeRef } = video;
  const privacy = useSessionPrivacy({
    phase,
    phaseRef,
    privacyAllowed: peer?.privacyAllowed === true,
    viewOnly: effectiveDisplayPrefs.viewOnly,
    wsRef,
    send,
    notify: showSessionTip,
  });
  const [clipboardSync, setClipboardSync] = useState(false);

  const files = useFileTransferDialogs({
    phase,
    fileTransferAllowed: peer?.fileTransferAllowed,
    viewOnly: effectiveDisplayPrefs.viewOnly,
    awaitingFreshFrame: video.awaitingFreshFrame,
    menuOpen,
    connectDialog,
    openDesktopConnection: () => openDesktopConnectionRef.current(),
    onBusyChange: setFileBusy,
    onOpenPanel: () => {
      setMenuOpen(false);
      setDiagnosticsOpen(false);
    },
    onNotify: showSessionTip,
  });
  resetFilesRef.current = files.reset;
  const [cursorEmbedded, setCursorEmbedded] = useState(false);
  const [cursorShape, setCursorShape] = useState<CursorShape | null>(null);
  const textCursor = useMemo(
    () => !cursorEmbedded && effectiveDisplayPrefs.autoKeyboard && isTextBeamCursor(cursorShape),
    [cursorShape, cursorEmbedded, effectiveDisplayPrefs.autoKeyboard],
  );
  const connectGeneration = useRef(0);

  // Refs
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cursorElRef = useRef<HTMLDivElement>(null);
  const cursorCanvasRef = useRef<HTMLCanvasElement>(null);
  const captureComposingRef = useRef(false);

  chromeRef.current = {
    menu: menuOpen,
    submenu: menuOpen && mobilePanel !== 'toolbar',
    dialog: files.open || connectDialog || phase !== 'live' || video.awaitingFreshFrame,
  };

  // Mouse & touch gesture refs (unified deterministic TouchGestureState FSM)
  const cursorRef = useRef({ x: 640, y: 360 });
  const lastInputPointRef = useRef<{ x: number; y: number } | null>(null);
  const inStageReconnect = reconnectingSession && phase !== 'live';
  const allowPageZoom = shouldAllowPageZoom(phase, connectDialog, inStageReconnect);
  const viewport = useViewTransform({
    initialViewStyle: effectiveDisplayPrefs.viewStyle,
    isCoarseDevice,
    phase,
    allowPageZoom,
    keyboardMode: softKeys ? (touchKeyboard ? touchKeyboardMode : 'floating') : null,
    stageRef,
    sizeRef,
    stats: videoLayout,
    cursorRef,
    lastInputPointRef,
    followCursorRef,
    onSystemDismiss: () => hideSoftKeyboard(),
    onZoomCommitted: sessionPrefs.scheduleZoomSave,
    onZoomReset: sessionPrefs.cancelZoomSave,
  });

  const { setViewMode, setZoom, setPan, box, remoteW, remoteH, keyboardLayout, view, visibleViewport,
    isMobileViewport, isTouchLayout } = viewport;

  chromeBridgeRef.current = {
    isFilesOpen: () => files.open,
    watchSystemKeyboard: keyboardLayout.watchSystemKeyboard,
    switchKeyboardMode: keyboardLayout.switchMode,
  };

  const remoteInput = !files.open && !video.awaitingFreshFrame &&
    shouldEnableRemotePointerInput(phase, connectDialog, menuOpen, isTouchLayout);

  const clipboardAllowed = phase === 'live' && peer?.clipboardAllowed !== false && !effectiveDisplayPrefs.disableClipboard;
  // Keep the user's preference while local dialogs temporarily own both directions.
  const clipboardActive = clipboardSync && clipboardAllowed && !connectDialog && !files.open;
  const clipboard = useClipboardSync({
    enabled: clipboardActive,
    canSend: () => !displayPrefsRef.current.viewOnly,
    send: text => {
      try {
        if (wsRef.current?.readyState !== WebSocket.OPEN) return false;
        wsRef.current.send(JSON.stringify({ type: 'clipboard', text }));
        return true;
      } catch { return false; }
    },
    notify: showSessionTip,
  });
  useEffect(() => {
    if (!clipboardAllowed) setClipboardSync(false);
  }, [clipboardAllowed]);
  const toggleClipboardSync = () => {
    const enabled = !clipboardSync;
    flushSync(() => setClipboardSync(enabled));
    if (!enabled) showSessionTip('clipSyncOff');
    else if (displayPrefsRef.current.viewOnly) showSessionTip('clipSyncOn');
    else void clipboard.readLocal('enable');
  };

  const { audioRef, audioEnabled, stopAudio, toggleAudio } = useRemoteAudio({
    phase,
    wsRef,
    send,
    showSessionTip,
  });

  const pointer = useRemotePointer({
    ...viewport,
    captureComposingRef,
    isCoarseDevice,
    touchMode: effectiveTouchMode,
    setTouchMode: sessionPrefs.setSessionTouchMode,
    isMobileViewport,
    isTouchLayout,
    remoteInput,
    allowPageZoom,
    send: video.sendPointer,
    cancelPendingMove: pointerSender.cancel,
    awaitingFreshFrame: video.awaitingFreshFrame,
    displayPrefsRef,
    stageRef,
    canvasRef,
    cursorElRef,
    cursorCanvasRef,
    cursorShape,
    sizeRef,
    cursorRef,
    lastInputPointRef,
    followCursorRef,
    openSoftKeyboard,
    decoderRef,
    softKeys,
    textCursor,
    chromeRef,
    closeChrome,
    focusDesktopCapture,
    toolbarExpanded,
    toolbarPinned,
    setToolbarExpanded,
    onInputBlocked: showSessionTip,
  });

  const { touchMode, virtualCursorVisible, getGestureDiagnostics, resetSessionPointer } = pointer;

  const gateway = useGatewaySession({
    ...preferences,
    ...savedDevices,
    devicesRef,
    screenLocked,
    ...video,
    ...viewport,
    ...pointer,
    onZoomReset: sessionPrefs.cancelZoomSave,
    onSessionReset: sessionPrefs.clearSessionTouchFallback,
    onPeerSaved: sessionPrefs.flushPendingTouchMode,
    powerRef,
    reconnectRequest,
    onDesktopAuthenticated: preferences.applyAuthenticatedDevice,
    phaseRef,
    cursorRef,
    cursorElRef,
    audioRef,
    diagStateRef,
    lastInboundAtRef,
    onSilentDisconnectRef,
    probeDiagnosticsNow,
    telemetryStore,
    clearSessionTip,
    restart: { clear: restart.cancel, onResult: restart.onResult },
    privacy: { onPermission: privacy.onPermission, onResult: privacy.onResult, reset: privacy.reset },
    setPhase,
    setConnectDialog,
    setMenuOpen,
    setAuthRequired,
    gatewayTokenNeedsInput,
    setPeer,
    setDisplay,
    setCursorEmbedded,
    setResolutionOptions,
    setCursorShape,
    setRtt: telemetryStore.setRtt,
    setGatewayVideo: telemetryStore.setGatewayVideo,
    setDiagSummary: telemetryStore.setDiagSummary,
    setStatusDetail,
    focusDesktopCapture,
    showSessionTip,
    stopAudio,
    send,
    clipboard,
    phase,
    peer,
    restartState,
    restartStateRef: restart.restartStateRef,
    connectRetryRef,
    connectGeneration,
    wsRef,
    canvasRef,
    lastInputPointRef,
    emptyStats: EMPTY_STATS,
    setQuality,
    setTargetFps,
    setSoftKeys,
    resetSessionKeyboard,
    setToolbarExpanded,
    resetDiagnostics,
    resetQualityWindow,
    reconnectingSession,
    setReconnectingSession,
  });
  openDesktopConnectionRef.current = gateway.fileConnectionForCurrentDesktop;

  function handleVaultClosed(reason: 'lock' | 'reset') {
    gateway.dismissReleasedTarget();
    clearSessionTip();
    setDiagnosticsOpen(false);
    setSoftKeys(false);
    setMenuOpen(false);
    setConnectDialog(false);
    const current = phaseRef.current;
    if (reason === 'reset') {
      // File openers and desktop retries own copies of the previous login.
      resetFilesRef.current();
      setPeer(null);
    }
    if (current === 'live' && reason === 'lock') {
      // A locked tab may finish an existing session, but it cannot act on remote input.
      resetSessionPointer();
      stopAudio();
      restart.cancel();
      return;
    }
    if (current === 'connecting' || current === 'live' || resuming) {
      gateway.disconnect();
    }
    gateway.handleDismissError();
  }

  const desktopPower = useDesktopIdle({
    enabled: !isTouchLayout && !restartState && (phase === 'live' || reconnectingSession),
    live: phase === 'live',
    powerRef,
    display,
    version: peer?.version,
    audio: audioEnabled,
    followWindow: effectiveDisplayPrefs.followWindow,
    resumeFps: video.resumeFps,
    awaitFreshFrame: () => {
      resetSessionPointer();
      video.resetDecoder(true);
    },
    send,
    release: gateway.releaseIdleSession,
    onFailure: () => wsRef.current?.close(),
  });

  prefsActionsRef.current = {
    setViewMode,
    setZoom,
    setPan,
    getLayout: () => ({ w: box.w, h: box.h, remoteW, remoteH }),
    isSoftKeyboardOpen: () => softKeys,
    hideSoftKeyboard,
    resetSessionKeyboard,
    resetSessionPointer,
    cancelClipboardRead: clipboard.cancelLocalRead,
  };

  restartActionsRef.current = {
    isAllowed: () => phaseRef.current === 'live' && peer?.restartAllowed === true && !displayPrefsRef.current.viewOnly,
    isSocketOpen: () => wsRef.current?.readyState === WebSocket.OPEN,
    send,
    onAccepted: () => setMenuOpen(false),
    onFailed: (_reason, cause) => {
      void recordIssue('restartFailed', cause);
      video.setSessionWarning('restartFailed');
      setMobilePanel('actions');
      setMenuOpen(true);
    },
    onTimeout: (stage) => {
      setStatusDetail(stage === 'requested' ? 'restartFailed' : 'retryEnded');
      if (stage === 'requested') {
        video.setSessionWarning('restartFailed');
        setMobilePanel('actions');
        setMenuOpen(true);
      }
    },
  };

  const handleResetDefaults = () => {
    const defaults = normalizeDisplayPrefs(null, isTouchLayout);
    sessionPrefs.updateGlobalDefaults(defaults);
    preferences.setTouchMode(isCoarseDevice);
    preferences.changeTheme('system');
    preferences.changeHomeStyle(defaultHomeStyle);
    preferences.changeLocale('default');
    preferences.setDirectIpEnabled(false);
    preferences.setMode('id');
    preferences.setForceRelay(false);
    preferences.setWebRtcMode('auto');
    setDiagnosticsOpen(false);
    try {
      window.localStorage.removeItem('rd_web_home_layout');
    } catch {
      // Ignore storage access errors in restricted environments.
    }
  };

  const { isFullscreen, toggleFullscreen, notifyNetworkDegrade } = useSessionEnvironment({
    phase,
    resuming,
    inStageReconnect,
    connectDialog,
    desktopObscured: files.open || screenLocked,
    desktopPower,
    allowPageZoom,
    touchKeyboard,
    isTouchLayout,
    peer,
    forceRelay: preferences.forceRelay,
    display,
    pendingDisplay,
    resolutionOptions,
    viewOnly: effectiveDisplayPrefs.viewOnly,
    followWindow: effectiveDisplayPrefs.followWindow,
    keepScreenAwake: effectiveDisplayPrefs.keepScreenAwake,
    send,
    showSessionTip,
    focusDesktopCapture,
    resetSessionPointer,
    getGestureDiagnostics,
    touchMode,
    view,
    box,
    statsStore,
    telemetryStore,
    scheduleRedraw: video.scheduleRedraw,
    refs: {
      phaseRef,
      chromeRef,
      stageRef,
      wsRef,
      powerRef,
      decoderRef,
      sizeRef,
      cursorRef,
      connectGeneration,
    },
  });
  networkDegradeRef.current = notifyNetworkDegrade;

  const modifierMap = useMemo(
    () => resolveModifierMap(effectiveDisplayPrefs.modifierMapping, isLocalMacPlatform(), peer?.platform),
    [effectiveDisplayPrefs.modifierMapping, peer?.platform],
  );

  const keyboard = useRemoteKeyboard({
    send,
    notify: showSessionTip,
    closeChrome,
    focusDesktopToolbar: touchKeyboard ? undefined : focusDesktopToolbar,
    returnFromDesktopToolbar: touchKeyboard ? undefined : returnFromDesktopToolbar,
    toggleFullscreen: isTouchLayout ? undefined : toggleFullscreen,
    captureRef,
    captureComposingRef,
    chromeRef,
    phaseRef,
    displayPrefsRef,
    remotePlatform: peer?.platform,
    shortcutModifier,
    modifierMap,
    showCtrlAltDel,
    syncClipboardBeforePaste: clipboardActive && !effectiveDisplayPrefs.viewOnly
      ? isCurrent => clipboard.readLocal('paste', isCurrent)
      : undefined,
  });

  const showRemoteCursor =
    !screenLocked &&
    !video.awaitingFreshFrame &&
    effectiveDisplayPrefs.showRemoteCursor &&
    !cursorEmbedded &&
    (isTouchLayout || virtualCursorVisible) &&
    phase === 'live';

  const canvasCursor = useMemo(() => {
    if (phase !== 'live' || !remoteInput || isTouchLayout) {
      return undefined;
    }
    if (effectiveDisplayPrefs.viewOnly) return 'default';
    if (!effectiveDisplayPrefs.showRemoteCursor) return undefined;
    if (cursorEmbedded) return 'none';
    return cursorImageToCss(cursorShape, effectiveDisplayPrefs.enlargeCursor ? 2 : 1) ?? undefined;
  }, [phase, remoteInput, isTouchLayout, effectiveDisplayPrefs.viewOnly, effectiveDisplayPrefs.showRemoteCursor, effectiveDisplayPrefs.enlargeCursor, cursorEmbedded, cursorShape]);

  const stageViewport = keyboardLayout.viewport ?? visibleViewport;

  return (
    <RemoteStage
      stageRef={stageRef}
      live={!screenLocked && phase === 'live'}
      canvasVisible={!screenLocked && (phase === 'live' || (inStageReconnect && video.hasRenderedFrame))}
      stageViewport={stageViewport}
      keyboardAvoiding={Boolean(keyboardLayout.viewport)}
      pageZoomLocked={!allowPageZoom}
      remoteInput={remoteInput}
      pointer={pointer}
      canvas={{ canvasRef, canvasKey: video.canvasKey, remoteW, remoteH, view, label: t(locale, 'remoteDesktop') }}
      cursor={{ cursorElRef, cursorCanvasRef, cursorShape, showRemoteCursor, enlargeCursor: effectiveDisplayPrefs.enlargeCursor, canvasCursor }}
      capture={{ ...keyboard, captureRef, displayPrefsRef, label: t(locale, 'remoteKeyboardInput') }}
      fileDrop={{
        enabled: files.canStageUpload,
        prompt: t(locale, 'fileStageDropPrompt'),
        hint: t(locale, 'fileDropHint'),
        onDropFiles: files.stageFiles,
      }}
    >
      <SessionPanels
        preferences={preferences}
        savedDevices={savedDevices}
        viewport={viewport}
        video={video}
        keyboard={keyboard}
        pointer={pointer}
        gateway={gateway}
        clipboard={clipboard}
        files={files}
        connection={{
          phase, detail, connectionError, peer, authRequired, gatewayTokenNeedsInput,
          effectiveDisplayPrefs,
          handleUpdateDisplayPrefs: sessionPrefs.updateActivePrefs,
          onUpdateGlobalDisplayPrefs: sessionPrefs.updateGlobalDefaults,
          handleResetDefaults,
        }}
        controls={{
          send, display, pendingDisplay, requestDisplay, resolutionOptions, quality, targetFps,
          onResetZoom: sessionPrefs.resetZoom,
          onToggleViewMode: () => sessionPrefs.toggleViewMode(viewport.viewMode),
          privacy: {
            enabled: privacy.enabled,
            pending: privacy.pending,
            allowed: phase === 'live' && peer?.privacyAllowed === true,
            toggle: privacy.toggle,
          },
          clipboardSync, clipboardAllowed, toggleClipboardSync,
          audioEnabled, toggleAudio, showCtrlAltDel,
        }}
        chrome={{ handleX, setHandleX, toolbarExpanded, setToolbarExpanded, toolbarPinned, setToolbarPinned,
          mobilePanel, setMobilePanel, menuOpen, setMenuOpen, connectDialog, setConnectDialog,
          softKeys, softKeyboardMode, softKeyboardInputRef, closeChrome, toggleSoftKeyboard, switchSoftKeyboard,
          hideSoftKeyboard, isMobileViewport, isCoarseDevice, isTouchLayout, touchKeyboard, remoteInput,
          isFullscreen, toggleFullscreen }}
        notices={{ restartState, onRestart: restart.request, sessionTip, showSessionTip }}
        diagnostics={{ diagnosticsOpen, setDiagnosticsOpen, telemetryStore }}
      />
      {!screenLocked && desktopPower === 'paused' && (
        <div className="restart-notice" role="status" data-testid="desktop-paused" data-input-scope="local">{t(locale, 'desktopPaused')}</div>
      )}
    </RemoteStage>
  );
}
