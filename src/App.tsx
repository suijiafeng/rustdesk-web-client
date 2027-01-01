import { recordIssue } from './lib/errorLog';
import { createPointerSender } from './lib/pointerSend';
import type { ErrorPayload } from '../shared/errors';
import { isRemoteInput } from '../shared/remoteInput';
import { useVideoPipeline } from './hooks/useVideoPipeline';
import { useClipboardSync } from './hooks/useClipboardSync';
import { useDisplaySwitch } from './hooks/useDisplaySwitch';
import { useDiagnosticsPing } from './hooks/useDiagnosticsPing';
import { useFileTransferDialogs } from './hooks/useFileTransferDialogs';
import { usePreferences } from './hooks/usePreferences';
import { useRemoteAudio } from './hooks/useRemoteAudio';
import { useSavedDevices } from './hooks/useSavedDevices';
import { useViewTransform } from './hooks/useViewTransform';
import { useRemoteKeyboard } from './hooks/useRemoteKeyboard';
import { useRemotePointer } from './hooks/useRemotePointer';
import { useGatewaySession } from './hooks/useGatewaySession';
import { useSessionChrome } from './hooks/useSessionChrome';
import { useSessionEnvironment } from './hooks/useSessionEnvironment';
import { useSessionPrivacy } from './hooks/useSessionPrivacy';
import { createPrivacyLockIntent } from './lib/sessionPrivacy';
import { useSessionRestart } from './hooks/useSessionRestart';
import { useDesktopIdle, type DesktopPower } from './hooks/useDesktopIdle';
import type { RemoteSocket } from './lib/remoteSocket';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { RemoteStage } from './components/RemoteStage';
import type { KeyboardPosition } from './components/KeyboardDragHandle';
import { homeViews } from './components/home/homeViews';
import { RustDeskShell } from './components/RustDeskShell';
import { SessionActiveChrome } from './components/SessionActiveChrome';
import { SessionContext, SessionUIContext, type Session } from './components/SessionContext';
import { SessionFileDialogs } from './components/SessionFileDialogs';
import { SessionNotices } from './components/SessionNotices';
import { SessionOverlays } from './components/SessionOverlays';
import { SoftKeyboardBar } from './components/SoftKeyboardBar';
import { ConfirmDialog } from './components/RestartAction';
import type { ConnectRequest, ConnectionPhase } from './types';
import { isTextBeamCursor, type CursorShape } from './lib/cursorDetect';
import { cursorImageToCss } from './lib/cursorImages';
import { useSessionDevicePrefs, type SessionPrefsActions } from './hooks/useSessionDevicePrefs';
import type { ConnectionTarget } from './lib/devices';
import { isLocalMacPlatform, normalizeDisplayPrefs } from './lib/displayPrefs';
import { formatConnectionError } from './lib/errors';
import { t, type I18nKey } from './lib/i18n';
import { detectCoarsePointer, shouldAllowPageZoom, shouldEnableRemotePointerInput } from './lib/inputIsolation';
import { isLocalInputTarget } from './lib/inputScope';
import { remoteKeyboardProfile, resolveModifierMap } from './lib/keys';
import { setPwaOrientation } from './lib/pwa';
import {
  type ClientMessage,
  type PeerMessage,
  type QualityLevel,
  type ServerMessage,
} from './lib/protocol';

export default function App() {
  const isCoarseDevice = detectCoarsePointer();
  const preferences = usePreferences(isCoarseDevice, profile => savedDevices.persistProfileToVault(profile));
  const {
    locale, displayPrefs, setDisplayPrefs, displayPrefsRef,
  } = preferences;
  const [phase, setPhase] = useState<ConnectionPhase>('idle');
  const phaseRef = useRef<ConnectionPhase>(phase);
  phaseRef.current = phase;
  const [reconnectingSession, setReconnectingSession] = useState(false);
  const reconnectRequest = useRef<ConnectRequest | null>(null);
  const connectRetryRef = useRef<(req: ConnectRequest) => void>(() => {});
  const [detailKey, setDetailKey] = useState<I18nKey | null>('detailIdle');
  const [connectionError, setConnectionError] = useState<ErrorPayload>();
  const detail = detailKey ? t(locale, detailKey) : connectionError ? formatConnectionError(locale, connectionError).message : '';
  function setStatusDetail(key: I18nKey | null, error?: ErrorPayload) {
    if (error) void recordIssue('logConnection', error);
    else if (key === 'detailHostRejected' || key === 'detailNoCodecs' || key === 'detailMissingHost' ||
      key === 'detailMissingId' || key === 'restartFailed' || key === 'retryEnded') void recordIssue(key);
    setConnectionError(error);
    setDetailKey(key);
  }
  const [resolutionOptions, setResolutionOptions] = useState<Extract<ServerMessage, { type: 'resolutions' }> | null>(null);
  const followCursorRef = useRef<(x: number, y: number) => void>(() => {});
  const [peer, setPeer] = useState<PeerMessage | null>(null);
  const { shortcutModifier, showCtrlAltDel } = remoteKeyboardProfile(peer?.platform);
  const wsRef = useRef<WebSocket | RemoteSocket | null>(null);
  const powerRef = useRef<DesktopPower>('active');
  const inputBlockedRef = useRef(true);
  const hostKeyboardAllowedRef = useRef(true);
  const hostClipboardAllowedRef = useRef(false);
  const [privacyLockIntent] = useState(createPrivacyLockIntent);
  // Apply remote control permissions only to input; never persist them as the
  // user's local view-only preference. Read both gates at event time.
  const inputPrefsRef = useMemo(() => ({
    get current() {
      const prefs = displayPrefsRef.current;
      return hostKeyboardAllowedRef.current ? prefs : { ...prefs, viewOnly: true };
    },
  }), [displayPrefsRef]);
  const hostKeyboardAllowed = peer?.keyboardAllowed !== false;
  const [pointerSender] = useState(() => createPointerSender(
    () => hostKeyboardAllowedRef.current && !inputBlockedRef.current && powerRef.current !== 'paused' && wsRef.current?.readyState === WebSocket.OPEN
      ? wsRef.current : null,
    error => { void recordIssue('logConnection', error, 'warning'); },
  ));
  useEffect(() => pointerSender.cancel, [pointerSender]);
  const send = useCallback((msg: ClientMessage) => {
    // Host denial forbids every input message, including releases. Clear local
    // state without trying to bypass the host permission.
    if (!hostKeyboardAllowedRef.current && (isRemoteInput(msg) || msg.type === 'privacy')) return false;
    if (msg.type === 'lockAfterSessionEnd') msg = { ...msg, enabled: msg.enabled || privacyLockIntent.isArmed() };
    // Block queued pointer/keyboard callbacks too, including the interval before
    // React commits the overlay. Always let held buttons and keys release.
    if ((inputBlockedRef.current || powerRef.current === 'paused') && (msg.type === 'text' ||
        ((msg.type === 'mouse' || msg.type === 'key') && msg.action !== 'up'))) return false;
    // A replacement canvas may be ready before login. Only a live, unpaused
    // session can request a keyframe or switch capture to another display.
    if ((msg.type === 'refresh' || msg.type === 'switchDisplay') &&
        (phaseRef.current !== 'live' || powerRef.current === 'paused')) return false;
    const sock = wsRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) return false;
    if (msg.type === 'mouse') return pointerSender.send(sock, msg);
    if (msg.type === 'key' || msg.type === 'text') pointerSender.flushBeforeKeyboard();
    sock.send(JSON.stringify(msg));
    return true;
  }, [pointerSender, privacyLockIntent]);

  const [quality, setQuality] = useState<QualityLevel>(displayPrefs.qualityPreset);
  const [targetFps, setTargetFps] = useState(displayPrefs.targetFps);
  function showRestartFailure() {
    setSessionWarning('restartFailed');
    chrome.ui.openMobileMenu('actions');
  }

  const restart = useSessionRestart({
    isAllowed: () => phaseRef.current === 'live' && peer?.restartAllowed === true && !displayPrefsRef.current.viewOnly,
    isSocketOpen: () => wsRef.current?.readyState === WebSocket.OPEN,
    getPhase: () => phaseRef.current,
    getReconnectRequest: () => reconnectRequest.current,
    send,
    onRetry: request => connectRetryRef.current(request),
    cancelRetry: () => gateway.disconnect(),
    onAccepted: () => setMenuOpen(false),
    onFailed: (_reason, cause) => {
      void recordIssue('restartFailed', cause);
      showRestartFailure();
    },
    onTimeout: stage => {
      if (stage === 'waiting') reconnectRequest.current = null;
      setStatusDetail(stage === 'requested' ? 'restartFailed' : 'retryEnded');
      if (stage === 'requested') showRestartFailure();
    },
  });
  const { restartState } = restart;
  const resuming = reconnectingSession || restartState !== null;
  const [fileBusy, setFileBusy] = useState(false);
  const savedDevices = useSavedDevices({
    getSensitiveProfile: () => preferences.profileRef.current,
    applySensitiveProfile: preferences.applySensitiveProfile,
    clearSensitiveProfile: preferences.clearSensitiveProfile,
    autoLockMinutes: preferences.vaultAutoLockMinutes,
    autoLockPaused: phase === 'live' || phase === 'connecting' || resuming || fileBusy,
    onVaultLocked: handleVaultClosed,
  });
  const screenLocked = savedDevices.vaultStatus === 'locked';
  const [showStartup, setShowStartup] = useState(() =>
    savedDevices.vaultStatus === 'unconfigured' && Boolean(homeViews[preferences.homeStyle].StartupScreen),
  );
  const [authRequired, setAuthRequired] = useState(false);
  const gatewayTokenNeedsInput = savedDevices.gatewayTokenRejected ||
    (authRequired && (!savedDevices.gatewayAuthenticated || savedDevices.gatewayAuthUnknown));

  const stageRef = useRef<HTMLElement>(null);
  const captureRef = useRef<HTMLInputElement>(null);
  const touchKeyboard = isCoarseDevice;
  const chrome = useSessionChrome({ phaseRef, screenLocked, touchKeyboard, displayPrefsRef: inputPrefsRef, hostKeyboardAllowedRef, stageRef, captureRef });
  const {
    sessionTip, clearSessionTip, sessionWarning, setSessionWarning,
    setMenuOpen, connectDialog, setConnectDialog, setSoftKeys, touchKeyboardMode, resetSessionKeyboard,
    chromeRef, focusDesktopCapture, hideSoftKeyboard, openSoftKeyboard,
    focusDesktopToolbar, returnFromDesktopToolbar,
  } = chrome;
  const {
    showSessionTip, closeChrome, menuOpen, mobilePanel, softKeys, toolbarExpanded, setToolbarExpanded, toolbarPinned,
  } = chrome.ui;
  const currentTarget = phase === 'live' || reconnectingSession || restartState !== null
    ? reconnectRequest.current
    : null;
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
    devicesRef: savedDevices.devicesRef,
    setDevices: savedDevices.setDevices,
    globalDisplayPrefs: displayPrefs,
    setGlobalDisplayPrefs: setDisplayPrefs,
    displayPrefsRef,
    useTouchDefaults: isCoarseDevice,
    defaultTouchMode: preferences.touchMode,
    setDefaultTouchMode: preferences.setTouchMode,
    setQuality,
    setTargetFps,
    send,
    canFollowWindow: () => phaseRef.current === 'live' && powerRef.current !== 'paused' && Boolean(peer && peer.displays.length > 1),
    actionsRef: prefsActionsRef,
  });
  const { effectiveDisplayPrefs, effectiveTouchMode } = sessionPrefs;
  const { display, setDisplay, pendingDisplay, requestDisplay } = useDisplaySwitch(phase, send, showSessionTip);
  const diagnostics = useDiagnosticsPing({ phase, wsRef, powerRef });
  const { diagnosticsOpen, setDiagnosticsOpen, telemetryStore } = diagnostics;
  const video = useVideoPipeline({
    mobile: isCoarseDevice,
    phase, send, powerRef, inputBlockedRef, targetFps, quality, customBitrate: effectiveDisplayPrefs.customBitrate,
    settingsKey: `${quality}:${effectiveDisplayPrefs.customBitrate}:${effectiveDisplayPrefs.codec}:${effectiveDisplayPrefs.trueColor}`,
    telemetryStore, onWarning: setSessionWarning,
  });
  const { videoLayout, decoderRef, sizeRef, canvasRef } = video;
  const files = useFileTransferDialogs({
    phase,
    fileTransferAllowed: peer?.fileTransferAllowed,
    viewOnly: effectiveDisplayPrefs.viewOnly,
    awaitingFreshFrame: video.awaitingFreshFrame,
    menuOpen,
    connectDialog,
    openDesktopConnection: () => gateway.fileConnectionForCurrentDesktop(),
    onBusyChange: setFileBusy,
    onOpenPanel: () => {
      setMenuOpen(false);
      setDiagnosticsOpen(false);
    },
    onNotify: showSessionTip,
  });
  const [cursorEmbedded, setCursorEmbedded] = useState(false);
  const [cursorShape, setCursorShape] = useState<CursorShape | null>(null);
  const textCursor = useMemo(
    () => !cursorEmbedded && effectiveDisplayPrefs.autoKeyboard && isTextBeamCursor(cursorShape),
    [cursorShape, cursorEmbedded, effectiveDisplayPrefs.autoKeyboard],
  );
  const connectGeneration = useRef(0);

  const cursorElRef = useRef<HTMLDivElement>(null);
  const cursorCanvasRef = useRef<HTMLCanvasElement>(null);
  const captureComposingRef = useRef(false);
  const keyboardPositionRef = useRef<KeyboardPosition | null>(null);

  chromeRef.current = {
    menu: menuOpen,
    submenu: menuOpen && mobilePanel !== 'toolbar',
    dialog: files.open || connectDialog || phase !== 'live' || video.awaitingFreshFrame,
  };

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
    onSystemDismiss: hideSoftKeyboard,
    onZoomCommitted: sessionPrefs.scheduleZoomSave,
    onZoomReset: sessionPrefs.cancelZoomSave,
  });

  const { setViewMode, setZoom, setPan, box, remoteW, remoteH, keyboardLayout, view, visibleViewport,
    isMobileViewport, isTouchLayout } = viewport;
  const mobileLayout = isMobileViewport || (isCoarseDevice && box.h > 0 && box.h <= 540 && box.w > box.h);
  const privacy = useSessionPrivacy({
    autoEnable: mobileLayout && displayPrefs.mobilePrivacyMode,
    phase,
    phaseRef,
    privacyAllowed: peer?.privacyAllowed === true,
    viewOnly: effectiveDisplayPrefs.viewOnly || !hostKeyboardAllowed,
    wsRef,
    send,
    lockIntent: privacyLockIntent,
    notify: showSessionTip,
  });

  chrome.bridgeRef.current = {
    isTouchLayout,
    isFilesOpen: () => files.open,
    isAwaitingFreshFrame: () => video.awaitingFreshFrame,
    watchSystemKeyboard: keyboardLayout.watchSystemKeyboard,
    switchKeyboardMode: keyboardLayout.switchMode,
  };

  const remoteInput = !files.open && !video.awaitingFreshFrame &&
    shouldEnableRemotePointerInput(phase, connectDialog, menuOpen, isTouchLayout);

  const clipboardSync = effectiveDisplayPrefs.clipboardSyncEnabled;
  const clipboardAllowed = phase === 'live' && peer !== null && peer.clipboardAllowed !== false;
  // Keep the user's preference while local dialogs temporarily own both directions.
  const clipboardActive = clipboardSync && clipboardAllowed && !connectDialog && !files.open;
  const clipboard = useClipboardSync({
    enabled: clipboardActive,
    canSend: () => !displayPrefsRef.current.viewOnly && displayPrefsRef.current.clipboardSyncEnabled &&
      hostClipboardAllowedRef.current && phaseRef.current === 'live',
    send: text => {
      try {
        if (!hostClipboardAllowedRef.current || !displayPrefsRef.current.clipboardSyncEnabled || phaseRef.current !== 'live') return false;
        return send({ type: 'clipboard', text });
      } catch { return false; }
    },
    notify: showSessionTip,
  });
  const toggleClipboardSync = () => {
    if (!clipboardAllowed || !hostClipboardAllowedRef.current) return;
    const enabled = !clipboardSync;
    flushSync(() => sessionPrefs.updateActivePrefs({ clipboardSyncEnabled: enabled }));
    if (!enabled) clipboard.resetSession();
    else if (!displayPrefsRef.current.viewOnly) void clipboard.readLocal('enable');
  };

  const audio = useRemoteAudio({ phase, wsRef, send, showSessionTip });

  const pointer = useRemotePointer({
    ...viewport,
    captureComposingRef,
    isCoarseDevice,
    touchMode: effectiveTouchMode,
    setTouchMode: sessionPrefs.setSessionTouchMode,
    remoteInput,
    allowPageZoom,
    send: video.sendPointer,
    cancelPendingMove: pointerSender.cancel,
    awaitingFreshFrame: video.awaitingFreshFrame,
    displayPrefsRef: inputPrefsRef,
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
    onInputBlocked: reason => showSessionTip(reason === 'viewOnlyActive' && !hostKeyboardAllowedRef.current ? 'hostControlDenied' : reason),
  });

  const { touchMode, virtualCursorVisible, resetSessionPointer, flushMove } = pointer;
  // Preserve a move still waiting for the next animation frame, even when
  // the socket will have to coalesce it with an earlier pending position.
  const sendKeyboard = useCallback((message: ClientMessage) => {
    flushMove();
    send(message);
  }, [flushMove, send]);

  function onKeyboardPermission(allowed: boolean, announce = true) {
    if (hostKeyboardAllowedRef.current === allowed) return;
    hostKeyboardAllowedRef.current = allowed;
    if (!allowed) {
      pointerSender.cancel();
      resetSessionPointer();
      keyboard.releasePressedKeys();
      clipboard.cancelLocalRead();
      setSoftKeys(false);
      chrome.softKeyboardInputRef.current?.blur();
      captureRef.current?.blur();
    } else if (announce && phaseRef.current === 'live' && !chromeRef.current.menu && !chromeRef.current.dialog &&
        !isLocalInputTarget(document.activeElement)) {
      focusDesktopCapture();
    }
    if (announce && phaseRef.current === 'live') {
      showSessionTip(allowed ? 'hostControlRestored' : 'hostControlDenied');
    }
  }

  const gateway = useGatewaySession({
    preferences, savedDevices, sessionPrefs, screenLocked, gatewayTokenNeedsInput,
    phase, phaseRef, peer, setPeer, onKeyboardPermission, liveTarget, setAuthRequired, setStatusDetail,
    reconnectRequest, reconnectingSession, setReconnectingSession, connectRetryRef, connectGeneration,
    wsRef, powerRef, send, video, viewport, pointer, chrome, diagnostics, audio, restart, privacy, privacyLockIntent,
    cursorRef, cursorElRef, lastInputPointRef, setCursorEmbedded, setCursorShape,
    setDisplay, setResolutionOptions, setQuality, setTargetFps,
    clipboard: {
      receive: text => { if (hostClipboardAllowedRef.current && phaseRef.current === 'live') clipboard.receive(text); },
      permission: allowed => {
        hostClipboardAllowedRef.current = allowed;
        if (!allowed) clipboard.resetSession();
      },
    },
    setPhase: next => {
      if (next !== 'live') {
        keyboardPositionRef.current = null;
        hostClipboardAllowedRef.current = false;
        clipboard.resetSession();
      }
      if (next === 'idle' || next === 'error') clearSessionTip();
      restart.syncPhase(next);
      setPhase(next);
    },
  });

  function handleVaultClosed(reason: 'lock' | 'reset') {
    gateway.routeQuality.reset();
    gateway.dismissReleasedTarget();
    clearSessionTip();
    setDiagnosticsOpen(false);
    setSoftKeys(false);
    setMenuOpen(false);
    setConnectDialog(false);
    const current = phaseRef.current;
    if (reason === 'reset') {
      // File openers and desktop retries own copies of the previous login.
      files.reset();
      setPeer(null);
    }
    if (current === 'live' && reason === 'lock') {
      // A locked tab may finish an existing session, but it cannot act on remote input.
      resetSessionPointer();
      audio.stopAudio();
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
    live: phase === 'live' && !restartState,
    powerRef,
    display,
    version: peer?.version,
    audio: audio.audioEnabled,
    followWindow: effectiveDisplayPrefs.followWindow && (peer?.displays.length ?? 0) > 1,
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

  function handleResetDefaults() {
    sessionPrefs.updateGlobalDefaults(normalizeDisplayPrefs(null, isTouchLayout));
    preferences.resetDefaults();
    void setPwaOrientation('portrait', 'reset');
    setDiagnosticsOpen(false);
  }

  const { isFullscreen, toggleFullscreen } = useSessionEnvironment({
    phase, resuming, inStageReconnect, desktopPower, allowPageZoom,
    desktopObscured: files.open || screenLocked,
    displayPrefs: effectiveDisplayPrefs,
    chrome, pointer, viewport, video, telemetryStore,
    phaseRef, stageRef, wsRef, cursorRef, connectGeneration,
  });

  const keyboard = useRemoteKeyboard({
    send: sendKeyboard,
    notify: showSessionTip,
    closeChrome,
    focusDesktopToolbar: touchKeyboard ? undefined : focusDesktopToolbar,
    returnFromDesktopToolbar: touchKeyboard ? undefined : returnFromDesktopToolbar,
    toggleFullscreen: isTouchLayout ? undefined : toggleFullscreen,
    captureRef,
    captureComposingRef,
    chromeRef,
    phaseRef,
    displayPrefsRef: inputPrefsRef,
    inputAllowed: phase === 'live' && !effectiveDisplayPrefs.viewOnly && hostKeyboardAllowed &&
      !menuOpen && !(files.open || connectDialog || video.awaitingFreshFrame),
    remotePlatform: peer?.platform,
    shortcutModifier,
    modifierMap: resolveModifierMap(effectiveDisplayPrefs.modifierMapping, isLocalMacPlatform(), peer?.platform),
    showCtrlAltDel,
    syncClipboardBeforePaste: clipboardActive && !effectiveDisplayPrefs.viewOnly && hostKeyboardAllowed
      ? isCurrent => clipboard.readLocal('paste', isCurrent)
      : undefined,
  });

  // Keep the confirmation alive when a native mobile keyboard loses focus,
  // but never carry its action across a connection generation or lost permission.
  const [cadGeneration, setCadGeneration] = useState<number | null>(null);
  const cadAllowed = showCtrlAltDel && phase === 'live' && remoteInput && !screenLocked &&
    !effectiveDisplayPrefs.viewOnly && hostKeyboardAllowed && !menuOpen && desktopPower !== 'paused';
  const cadPending = cadAllowed && cadGeneration !== null && cadGeneration === connectGeneration.current;
  if (cadGeneration !== null && !cadPending) setCadGeneration(null);
  const canSendCtrlAltDel = () => phaseRef.current === 'live' && hostKeyboardAllowedRef.current &&
    !inputPrefsRef.current.viewOnly && powerRef.current !== 'paused' && !inputBlockedRef.current &&
    wsRef.current?.readyState === WebSocket.OPEN;
  const requestCtrlAltDel = () => {
    if (!cadAllowed || cadPending || !canSendCtrlAltDel()) return;
    keyboard.releasePressedKeys();
    setCadGeneration(connectGeneration.current);
  };

  const showRemoteCursor =
    !screenLocked &&
    !video.awaitingFreshFrame &&
    effectiveDisplayPrefs.showRemoteCursor &&
    !cursorEmbedded &&
    (isTouchLayout || virtualCursorVisible) &&
    phase === 'live';

  function canvasCursor() {
    if (phase !== 'live' || !remoteInput || isTouchLayout) return undefined;
    if (effectiveDisplayPrefs.viewOnly || !hostKeyboardAllowed) return 'default';
    if (!effectiveDisplayPrefs.showRemoteCursor) return undefined;
    if (cursorEmbedded) return 'none';
    return cursorImageToCss(cursorShape, effectiveDisplayPrefs.enlargeCursor ? 2 : 1) ?? undefined;
  }

  const stageViewport = keyboardLayout.viewport ?? visibleViewport;
  const reconnecting = !screenLocked && (video.awaitingFreshFrame || inStageReconnect);
  const showConnectSheet = screenLocked || ((phase !== 'live' || connectDialog) && !reconnecting);
  const showSession = phase === 'live' && !showConnectSheet && (!video.awaitingFreshFrame || video.hasRenderedFrame);
  const fileActivity = files.minimized ? files.activityLabel : undefined;
  const canRefreshPicture = phase === 'live' && !screenLocked && !restartState &&
    !connectDialog && !files.open && desktopPower !== 'paused' &&
    pendingDisplay === null && !video.awaitingFreshFrame && !video.pictureRefreshPending;
  function requestPictureRefresh() {
    if (!canRefreshPicture || phaseRef.current !== 'live' || wsRef.current?.readyState !== WebSocket.OPEN) {
      showSessionTip('pictureRefreshFailed', true);
      return false;
    }
    return video.requestPictureRefresh(showSessionTip);
  }
  const session: Session = {
    locale, phase, peer, locked: screenLocked, sessionWarning, telemetryStore,
    displayPrefs: effectiveDisplayPrefs,
    updateDisplayPrefs: sessionPrefs.updateActivePrefs,
    changeViewOnly(viewOnly) {
      if (viewOnly === effectiveDisplayPrefs.viewOnly) return;
      sessionPrefs.updateActivePrefs({ viewOnly });
      if (!viewOnly && !hostKeyboardAllowedRef.current) showSessionTip('hostControlDenied');
    },
    toggleRemoteIme() {
      sessionPrefs.updateActivePrefs({ useRemoteIme: !effectiveDisplayPrefs.useRemoteIme });
    },
    resetZoom: sessionPrefs.resetZoom,
    display: {
      current: display, pending: pendingDisplay, quality, targetFps, codecSupport: gateway.codecSupport,
      refreshPicture: canRefreshPicture ? requestPictureRefresh : undefined,
      refreshAfterQualityChange() {
        if (phaseRef.current !== 'live' || powerRef.current === 'paused') return;
        try {
          if (!send({ type: 'refresh' })) showSessionTip('pictureRefreshFailed', true);
        } catch (error) {
          showSessionTip('pictureRefreshFailed', true, error);
        }
      },
      pictureRefreshPending: video.pictureRefreshPending,
      sizes: resolutionOptions?.display === display ? resolutionOptions.sizes : [],
      switchTo(index) {
        const monitor = peer?.displays.find(item => item.index === index);
        if (monitor && monitor.online !== false) requestDisplay(index);
      },
      setResolution: (width, height) => send({ type: 'resolution', display, width, height }),
    },
    audio: { enabled: audio.audioEnabled, toggle: audio.toggleAudio },
    privacy: { enabled: privacy.enabled, pending: privacy.pending, toggle: privacy.toggle },
    clipboard: {
      enabled: clipboardSync, allowed: clipboardAllowed, toggle: toggleClipboardSync,
      disabledReason: clipboardAllowed ? undefined
        : t(locale, 'clipDisabledRemote'),
    },
    files: {
      open: files.openDesktop, panelOpen: files.open, activity: fileActivity,
      label: fileActivity ? `${t(locale, 'fileTransfer')} · ${fileActivity}` : t(locale, 'fileTransfer'),
    },
    touchMode, toggleTouchMode: isCoarseDevice ? pointer.handleToggleTouchMode : undefined,
    quickKey: keyboard.handleQuickKey, showCtrlAltDel,
    restart: restart.request, disconnect: gateway.disconnect,
  };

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
      cursor={{ cursorElRef, cursorCanvasRef, cursorShape, showRemoteCursor, enlargeCursor: effectiveDisplayPrefs.enlargeCursor, canvasCursor: canvasCursor() }}
      capture={{ ...keyboard, captureRef, displayPrefsRef: inputPrefsRef, label: t(locale, 'remoteKeyboardInput') }}
      fileDrop={{
        enabled: files.canStageUpload,
        prompt: t(locale, 'fileStageDropPrompt'),
        hint: t(locale, 'fileDropHint'),
        onDropFiles: files.stageFiles,
      }}
    >
      <SessionContext.Provider value={session}>
        <SessionUIContext.Provider value={{
          ...chrome.ui, isTouchLayout, mousePanel: pointer.mousePanel,
          diagnosticsOpen, setDiagnosticsOpen, isFullscreen, toggleFullscreen,
        }}>
          <SessionActiveChrome
            visible={showSession}
            liveTarget={gateway.liveTarget}
            viewport={viewport}
            toggleViewMode={() => sessionPrefs.toggleViewMode(viewport.viewMode)}
          />
          <SessionOverlays
            reconnecting={reconnecting}
            awaitingFreshFrame={video.awaitingFreshFrame}
            hasRenderedFrame={video.hasRenderedFrame}
            gateway={gateway}
            viewport={viewport}
            restartState={restartState}
          >
            <SessionNotices
              showSession={showSession}
              sessionTip={sessionTip}
              desktopPaused={desktopPower === 'paused'}
              clipboard={clipboard}
            />
          </SessionOverlays>
          {showConnectSheet && (
            <RustDeskShell
              key={savedDevices.externalResetVersion}
              preferences={preferences}
              savedDevices={savedDevices}
              gateway={gateway}
              files={files}
              connection={{ phase, resuming, authRequired, gatewayTokenNeedsInput, detail, connectionError, sessionWarning }}
              isDesktop={!mobileLayout}
              isTouchLayout={isTouchLayout}
              onDismissStartup={showStartup ? () => setShowStartup(false) : undefined}
              onUpdateDisplayPrefs={sessionPrefs.updateGlobalDefaults}
              onResetDefaults={handleResetDefaults}
              onClose={closeChrome}
            />
          )}
          <SessionFileDialogs
            files={files}
            homeStyle={preferences.homeStyle}
            persistentSessionDays={gateway.gatewayHealth.persistentSessionDays}
            onAuthenticateGateway={savedDevices.loginGatewaySession}
          />
          {!screenLocked && softKeys && remoteInput && hostKeyboardAllowed && (
            <SoftKeyboardBar
              chrome={chrome}
              keyboard={keyboard}
              layout={keyboardLayout}
              composingRef={pointer.softKeyboardComposingRef}
              positionRef={keyboardPositionRef}
              viewportWidth={stageViewport?.width ?? box.w}
              viewportHeight={stageViewport?.height ?? box.h}
              cadPending={cadPending}
              onRequestCtrlAltDel={requestCtrlAltDel}
              onPasteText={clipboardSync && clipboardAllowed ? clipboard.sendLocal : undefined}
              onSendControl={(action, control) => sendKeyboard({ type: 'key', action, control })}
            />
          )}
          <ConfirmDialog
            variant="remote-action"
            open={cadPending}
            locale={locale}
            title="Ctrl+Alt+Del"
            description={t(locale, 'confirmCtrlAltDel')}
            confirmLabel={t(locale, 'send')}
            onClose={() => setCadGeneration(null)}
            onConfirm={() => {
              if (canSendCtrlAltDel() && cadPending && cadGeneration === connectGeneration.current) {
                keyboard.handleQuickKey('Ctrl+Alt+Del');
              }
            }}
          />
        </SessionUIContext.Provider>
      </SessionContext.Provider>
    </RemoteStage>
  );
}
