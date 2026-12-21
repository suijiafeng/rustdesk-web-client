import { recordIssue } from './lib/errorLog';
import type { ErrorPayload } from '../shared/errors';
import { EMPTY_STATS, useVideoPipeline } from './hooks/useVideoPipeline';
import type { SoftKeyboardMode } from './hooks/useKeyboardViewport';
import { useClipboardSync } from './hooks/useClipboardSync';
import { useDisplaySwitch } from './hooks/useDisplaySwitch';
import { useDiagnosticsPing } from './hooks/useDiagnosticsPing';
import { usePreferences, type SensitiveConnectionProfile } from './hooks/usePreferences';
import { useRemoteAudio } from './hooks/useRemoteAudio';
import { useSavedDevices } from './hooks/useSavedDevices';
import { useViewTransform } from './hooks/useViewTransform';
import { useRemoteKeyboard } from './hooks/useRemoteKeyboard';
import { useRemotePointer } from './hooks/useRemotePointer';
import { useGatewaySession } from './hooks/useGatewaySession';
import { useSessionDebugBridge } from './hooks/useSessionDebugBridge';
import { useSessionFullscreen } from './hooks/useSessionFullscreen';
import { useDesktopIdle, type DesktopPower } from './hooks/useDesktopIdle';
import { useWakeLock } from './hooks/useWakeLock';
import type { RemoteSocket } from './lib/remoteSocket';
import type { OpenFileConnection } from './lib/fileTransferSession';
import type { FileDrop } from './lib/fileTransferDrop';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { RemoteStage } from './components/RemoteStage';
import { SessionPanels } from './components/SessionPanels';
import type { MobilePanel } from './components/MobileSessionPanel';
import {
  type ConnectRequest,
  type ConnectionPhase,
} from './components/RustDeskShell';
import { isTextBeamCursor, type CursorShape } from './lib/cursorDetect';
import { cursorImageToCss } from './lib/cursorImages';
import { selectNetworkDegradeTipKey, shouldNotifyHighLatencyRelay } from './lib/routeDiagnostics';
import { deviceKeyFor, updateDeviceDisplayPrefs } from './lib/devices';
import {
  currentRemoteResolution,
  extractDeviceDisplayPrefs,
  resolveEffectiveDisplayPrefs,
  isLocalMacPlatform,
  normalizeDisplayPrefs,
  persistDisplayPrefs,
  suggestLowerResolution,
  type DisplayPrefs,
} from './lib/displayPrefs';
import { formatConnectionError } from './lib/errors';
import { defaultHomeStyle } from './lib/homeStyles';
import { t, type I18nKey } from './lib/i18n';
import type { SessionTip } from './components/SessionNotices';
import { shouldAllowPageZoom, shouldEnableRemotePointerInput } from './lib/inputIsolation';
import { isRemoteMacPlatform, remoteKeyboardProfile, resolveModifierMap } from './lib/keys';
import { setLiveStageSurface } from './lib/theme';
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
  const [restartState, setRestartState] = useState<'requested' | 'waiting' | null>(null);
  const resuming = reconnectingSession || restartState !== null;
  const [fileConnection, setFileConnection] = useState<OpenFileConnection | null>(null);
  const [homeFileSession, setHomeFileSession] = useState<OpenFileConnection | null>(null);
  const [fileActivity, setFileActivity] = useState(false);
  const reconnectRequest = useRef<ConnectRequest | null>(null);
  const savedDevices = useSavedDevices({
    getSensitiveProfile: () => preferences.profileRef.current,
    applySensitiveProfile: preferences.applySensitiveProfile,
    clearSensitiveProfile: preferences.clearSensitiveProfile,
    autoLockMinutes: preferences.vaultAutoLockMinutes,
    autoLockPaused: phase === 'live' || phase === 'connecting' || resuming || fileActivity,
    onVaultLocked: handleVaultClosed,
  });
  const screenLocked = savedDevices.vaultStatus === 'locked';
  persistProfileRef.current = savedDevices.persistProfileToVault;
  const devicesRef = useRef(savedDevices.devices);
  devicesRef.current = savedDevices.devices;
  const liveDeviceKeyRef = useRef<string | null>(null);
  const zoomSaveTimerRef = useRef<number | null>(null);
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
  const inputBlockedRef = useRef(false);
  // Send JSON helper
  const send = useCallback((msg: ClientMessage) => {
    // Block queued pointer/keyboard callbacks too, including the interval before
    // React commits the overlay. Always let held buttons and keys release.
    if (inputBlockedRef.current && (msg.type === 'text' ||
        ((msg.type === 'mouse' || msg.type === 'key') && msg.action !== 'up'))) return false;
    // Late decoder requests and remote focus events must not restart capture.
    if (powerRef.current === 'paused' && (msg.type === 'switchDisplay' || msg.type === 'refresh')) return false;
    const sock = wsRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) return false;
    sock.send(JSON.stringify(msg));
    return true;
  }, []);

  const [quality, setQuality] = useState<QualityLevel>(displayPrefs.qualityPreset);
  const [targetFps, setTargetFps] = useState(displayPrefs.targetFps);
  const [sessionTip, setSessionTip] = useState<SessionTip | null>(null);
  const showSessionTip = useCallback((message: SessionTip['message'], error = false, cause?: unknown) => {
    if (error) void recordIssue(typeof message === 'string' ? message : 'logAction', cause, 'warning');
    setSessionTip({ message, error });
  }, []);
  const clearSessionTip = useCallback(() => setSessionTip(null), []);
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
  } = useDiagnosticsPing({ phase, wsRef, powerRef });
  const relayNoticeRef = useRef({ notified: false, consecutiveSamples: 0 });
  const video = useVideoPipeline({
    phase, send, powerRef, inputBlockedRef, targetFps, quality, customBitrate: displayPrefs.customBitrate,
    settingsKey: `${quality}:${displayPrefs.customBitrate}:${displayPrefs.codec}:${displayPrefs.trueColor}`,
    telemetryStore,
    onNetworkDegrade: () => {
      relayNoticeRef.current.notified = true;
      const frame = sizeRef.current;
      const sizes = !displayPrefs.viewOnly && pendingDisplay == null && resolutionOptions?.display === display
        ? resolutionOptions.sizes : [];
      const mac = isRemoteMacPlatform(peer?.platform);
      const current = currentRemoteResolution(peer, display, frame);
      const suggested = mac && current ? suggestLowerResolution(current, sizes) : undefined;
      if (suggested) {
        showSessionTip(language => t(language, 'weakNetworkResolutionSuggestion')
          .replace('{size}', `${suggested.width} × ${suggested.height}`));
        return;
      }
      const hasLowerResolution = !mac && sizes.some(size => size.width * size.height < frame.width * frame.height);
      showSessionTip(selectNetworkDegradeTipKey({ route: peer?.route, hasLowerResolution }));
    },
  });
  const { statsStore, videoLayout, decoderRef, sizeRef } = video;
  useEffect(() => {
    relayNoticeRef.current = { notified: false, consecutiveSamples: 0 };
    if (phase !== 'live') return;
    const evaluateRtt = () => {
      const rttMs = telemetryStore.getRttSnapshot();
      const check = shouldNotifyHighLatencyRelay({
        route: peer?.route,
        forceRelay: preferences.forceRelay,
        rttMs,
        consecutiveSamples: relayNoticeRef.current.consecutiveSamples,
        alreadyNotified: relayNoticeRef.current.notified,
      });
      relayNoticeRef.current.consecutiveSamples = check.nextConsecutiveSamples;
      if (check.notify) {
        relayNoticeRef.current.notified = true;
        showSessionTip('relayHighLatencyTip');
      }
    };
    evaluateRtt();
    return telemetryStore.subscribeRtt(evaluateRtt);
  }, [phase, peer?.route, preferences.forceRelay, telemetryStore, showSessionTip]);
  useEffect(() => {
    if (!sessionTip) return;
    const timer = window.setTimeout(clearSessionTip, sessionTip.error ? 4000 : 2000);
    return () => window.clearTimeout(timer);
  }, [sessionTip, clearSessionTip]);
  useEffect(() => {
    if (phase !== 'connecting' && phase !== 'live') clearSessionTip();
  }, [phase, clearSessionTip]);
  const [privacyEnabled, setPrivacyEnabled] = useState(false);
  const [privacyPending, setPrivacyPending] = useState(false);
  useEffect(() => {
    if (!privacyPending) return;
    const timeout = window.setTimeout(() => {
      setPrivacyPending(false);
      showSessionTip('privacyFailed', true);
    }, 15000);
    return () => window.clearTimeout(timeout);
  }, [privacyPending, showSessionTip]);
  const [clipboardSync, setClipboardSync] = useState(false);

  // Viewport & chrome state
  const [handleX, setHandleX] = useState(0.5);
  const [toolbarExpanded, setToolbarExpanded] = useState(false);
  const [toolbarPinned, setToolbarPinned] = useState(false);
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>('toolbar');
  const [menuOpen, setMenuOpen] = useState(false);
  const fileEnqueueRef = useRef<((files: readonly File[], skippedDirectories: number) => boolean) | null>(null);
  const [pendingDrop, setPendingDrop] = useState<FileDrop | null>(null);
  const [filesCollapsed, setFilesCollapsed] = useState(false);
  const filesMinimized = filesCollapsed && phase === 'live' && peer?.fileTransferAllowed === true && !displayPrefs.viewOnly;
  const filesOpen = fileConnection !== null && !filesMinimized;
  const [connectDialogOpen, setConnectDialog] = useState(false);
  const connectDialog = screenLocked || connectDialogOpen;
  const [softKeys, setSoftKeys] = useState(false);
  const [touchKeyboardMode, setTouchKeyboardMode] = useState<SoftKeyboardMode>('system');
  const sessionKeyboardChoice = useRef<SoftKeyboardMode | null>(null);
  const resetSessionKeyboard = useCallback(() => { sessionKeyboardChoice.current = null; }, []);
  const [cursorEmbedded, setCursorEmbedded] = useState(false);
  const [cursorShape, setCursorShape] = useState<CursorShape | null>(null);
  const textCursor = useMemo(
    () => !cursorEmbedded && displayPrefs.autoKeyboard && isTextBeamCursor(cursorShape),
    [cursorShape, cursorEmbedded, displayPrefs.autoKeyboard],
  );
  const restartDeadline = useRef(0);
  const connectGeneration = useRef(0);

  // Refs
  const stageRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cursorElRef = useRef<HTMLDivElement>(null);
  const cursorCanvasRef = useRef<HTMLCanvasElement>(null);
  const captureRef = useRef<HTMLInputElement>(null);
  const captureComposingRef = useRef(false);
  const softKeyboardInputRef = useRef<HTMLInputElement>(null);
  const phaseRef = useRef<ConnectionPhase>(phase);
  phaseRef.current = phase;

  const chromeRef = useRef({ menu: false, submenu: false, dialog: true });
  chromeRef.current = {
    menu: menuOpen,
    submenu: menuOpen && mobilePanel !== 'toolbar',
    dialog: filesOpen || connectDialog || phase !== 'live' || video.awaitingFreshFrame,
  };

  // Mouse & touch gesture refs (unified deterministic TouchGestureState FSM)
  const cursorRef = useRef({ x: 640, y: 360 });
  const lastInputPointRef = useRef<{ x: number; y: number } | null>(null);
  const inStageReconnect = reconnectingSession && phase !== 'live';
  const allowPageZoom = shouldAllowPageZoom(phase, connectDialog, inStageReconnect);
  const touchKeyboard = isCoarseDevice;
  const softKeyboardMode = touchKeyboard ? touchKeyboardMode : 'virtual';
  const viewport = useViewTransform({
    initialViewStyle: displayPrefs.viewStyle,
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
    onZoomCommitted: (nextMode, nextZoom) => {
      const targetKey = liveDeviceKeyRef.current;
      if (phaseRef.current !== 'live' || !targetKey) return;
      if (zoomSaveTimerRef.current !== null) window.clearTimeout(zoomSaveTimerRef.current);
      const patch = nextMode === 'fit' && Math.abs(nextZoom - 1) <= 0.02
        ? { viewStyle: 'fit' as const, zoom: 1 }
        : nextMode === 'custom'
          ? { zoom: Math.round(nextZoom * 100) / 100 }
          : null;
      if (!patch) return;
      zoomSaveTimerRef.current = window.setTimeout(() => {
        zoomSaveTimerRef.current = null;
        savedDevices.setDevices(prev => updateDeviceDisplayPrefs(prev, targetKey, patch));
      }, 400);
    },
  });

  const { setViewMode, setZoom, setPan, box, remoteW, remoteH, keyboardLayout, view, visibleViewport,
    isMobileViewport, isTouchLayout } = viewport;

  const remoteInput = !filesOpen && !video.awaitingFreshFrame &&
    shouldEnableRemotePointerInput(phase, connectDialog, menuOpen, isTouchLayout);

  const clipboardAllowed = phase === 'live' && peer?.clipboardAllowed !== false && !displayPrefs.disableClipboard;
  // Keep the user's preference while local dialogs temporarily own both directions.
  const clipboardActive = clipboardSync && clipboardAllowed && !connectDialog && !filesOpen;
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

  useEffect(() => {
    if (phase === 'live' && powerRef.current !== 'paused' && peer && peer.displays.length > 1) {
      send({ type: 'followWindow', enabled: displayPrefs.followWindow });
    }
  }, [phase, peer, displayPrefs.followWindow, send]);

  const { audioRef, audioEnabled, stopAudio, toggleAudio } = useRemoteAudio({
    phase,
    wsRef,
    send,
    showSessionTip,
  });

  const focusDesktopCapture = useCallback((force = false, anchor?: { x: number; y: number }) => {
    if (!force && touchKeyboard) return;
    const input = captureRef.current;
    if (!input) return;
    if (anchor) {
      const stage = stageRef.current;
      const maxX = Math.max(0, (stage?.clientWidth ?? window.innerWidth) - 2);
      const maxY = Math.max(0, (stage?.clientHeight ?? window.innerHeight) - 2);
      const x = Math.min(maxX, Math.max(0, Math.round(anchor.x)));
      const y = Math.min(maxY, Math.max(0, Math.round(anchor.y)));
      input.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    }
    input.focus({ preventScroll: true });
  }, [touchKeyboard]);

  const closeChrome = useCallback(() => {
    if (filesOpen || screenLocked) return;
    chromeRef.current = { menu: false, submenu: false, dialog: false };
    setMenuOpen(false);
    setConnectDialog(false);
    focusDesktopCapture();
  }, [filesOpen, screenLocked, focusDesktopCapture]);

  const desktopObscured = filesOpen || screenLocked;
  const wasObscured = useRef(false);
  useLayoutEffect(() => {
    const closed = wasObscured.current && !desktopObscured;
    wasObscured.current = desktopObscured;
    if (!closed || chromeRef.current.dialog || chromeRef.current.menu) return;
    // A modal makes the stage inert until React has actually removed it.
    if (touchKeyboard) stageRef.current?.querySelector<HTMLElement>('[data-session-toolbar-entry]')?.focus({ preventScroll: true });
    else focusDesktopCapture();
  }, [desktopObscured, touchKeyboard, focusDesktopCapture]);

  const hideSoftKeyboard = useCallback(() => {
    setSoftKeys(false);
    focusDesktopCapture();
  }, [focusDesktopCapture]);

  const { watchSystemKeyboard } = keyboardLayout;
  const openSoftKeyboard = useCallback((source: 'auto' | 'manual') => {
    if (displayPrefsRef.current.viewOnly) return;
    const mode = touchKeyboard
      ? sessionKeyboardChoice.current ?? (displayPrefsRef.current.useRemoteIme ? 'virtual' : 'system')
      : 'virtual';
    // iOS requires focus during the original tap to open the system keyboard.
    flushSync(() => {
      closeChrome();
      if (touchKeyboard) setTouchKeyboardMode(mode);
      setSoftKeys(true);
    });
    const input = softKeyboardInputRef.current;
    if (mode === 'system' && input) {
      if (source === 'auto') {
        // Leave the user's keyboard choice intact for the next manual or automatic opening.
        watchSystemKeyboard(input, () => setTouchKeyboardMode('virtual'));
      }
      input.focus({ preventScroll: true });
    }
  }, [closeChrome, displayPrefsRef, touchKeyboard, watchSystemKeyboard]);

  const switchSoftKeyboard = (mode: SoftKeyboardMode) => {
    sessionKeyboardChoice.current = mode;
    keyboardLayout.switchMode(mode);
    if (mode === 'virtual') softKeyboardInputRef.current?.blur();
    flushSync(() => setTouchKeyboardMode(mode));
    if (mode === 'system') softKeyboardInputRef.current?.focus({ preventScroll: true });
  };

  const toggleSoftKeyboard = () => {
    if (softKeys) {
      closeChrome();
      hideSoftKeyboard();
    } else {
      openSoftKeyboard('manual');
    }
  };

  const pointer = useRemotePointer({
    ...viewport,
    captureComposingRef,
    isCoarseDevice,
    touchMode: preferences.touchMode,
    setTouchMode: preferences.setTouchMode,
    isMobileViewport,
    isTouchLayout,
    remoteInput,
    allowPageZoom,
    send: video.sendPointer,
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

  useSessionDebugBridge({
    phase,
    statsStore,
    telemetryStore,
    cursorRef,
    touchMode,
    getGestureDiagnostics,
    view,
    box,
  });

  const gateway = useGatewaySession({
    ...preferences,
    ...savedDevices,
    devicesRef,
    screenLocked,
    ...video,
    ...viewport,
    ...pointer,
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
    setRestartState,
    setPhase,
    setConnectDialog,
    setMenuOpen,
    setAuthRequired,
    gatewayTokenNeedsInput,
    setPeer,
    setDisplay,
    setCursorEmbedded,
    setPrivacyPending,
    setPrivacyEnabled,
    setMobilePanel,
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
    restartDeadline,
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
    reconnectingSession,
    setReconnectingSession,
  });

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
      setHomeFileSession(null);
      setFileConnection(null);
      setFileActivity(false);
      setPendingDrop(null);
      setFilesCollapsed(false);
      setPeer(null);
    }
    if (current === 'live' && reason === 'lock') {
      // A locked tab may finish an existing session, but it cannot act on remote input.
      resetSessionPointer();
      stopAudio();
      setRestartState(null);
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
    followWindow: displayPrefs.followWindow,
    resumeFps: video.resumeFps,
    send,
    release: gateway.releaseIdleSession,
    onFailure: () => wsRef.current?.close(),
  });

  const liveDeviceKey = phase === 'live' && gateway.liveTarget ? deviceKeyFor(gateway.liveTarget) : null;
  liveDeviceKeyRef.current = liveDeviceKey;
  const { setDevices } = savedDevices;

  const handleUpdateDisplayPrefs = useCallback(
    (patch: Partial<DisplayPrefs>) => {
      if (patch.useRemoteIme !== undefined && patch.useRemoteIme !== displayPrefsRef.current.useRemoteIme) {
        resetSessionKeyboard();
      }
      if (patch.viewOnly && !displayPrefsRef.current.viewOnly) {
        resetSessionPointer();
        clipboard.cancelLocalRead();
      }
      const activeKey = liveDeviceKeyRef.current;
      const activeDevicePrefs = activeKey ? devicesRef.current.find(d => d.key === activeKey)?.prefs : undefined;
      const effectiveMerged = { ...resolveEffectiveDisplayPrefs(displayPrefsRef.current, activeDevicePrefs), ...patch };
      const next: DisplayPrefs = { ...displayPrefsRef.current, ...patch };
      displayPrefsRef.current = next;
      setDisplayPrefs(next);
      persistDisplayPrefs(next);
      if (activeKey) {
        const devicePatch = extractDeviceDisplayPrefs(patch);
        if (Object.keys(devicePatch).length > 0) {
          setDevices(prev => updateDeviceDisplayPrefs(prev, activeKey, devicePatch));
        }
      }
      if (patch.viewOnly && softKeys) hideSoftKeyboard();

      if (patch.viewStyle) {
        if (zoomSaveTimerRef.current !== null) {
          window.clearTimeout(zoomSaveTimerRef.current);
          zoomSaveTimerRef.current = null;
        }
        setViewMode(patch.viewStyle);
        if (patch.viewStyle === 'fit') {
          setZoom(1);
          setPan({ panX: 0, panY: 0 });
        } else {
          setPan({
            panX: (box.w - remoteW) / 2,
            panY: (box.h - remoteH) / 2,
          });
        }
      }

      if (
        patch.qualityPreset !== undefined ||
        patch.customBitrate !== undefined ||
        patch.targetFps !== undefined ||
        patch.codec !== undefined ||
        patch.trueColor !== undefined
      ) {
        const nextQ = effectiveMerged.qualityPreset;
        const nextFps = effectiveMerged.targetFps;
        setQuality(nextQ);
        setTargetFps(nextFps);
        send({ type: 'quality', quality: nextQ,
          customQuality: nextQ === 'custom' ? effectiveMerged.customBitrate : undefined,
          fps: nextFps, codec: effectiveMerged.codec, trueColor: effectiveMerged.trueColor });
      }

      if (patch.lockAfterSessionEnd !== undefined) {
        send({ type: 'lockAfterSessionEnd', enabled: next.lockAfterSessionEnd });
      }
    },
    [box.w, box.h, remoteW, remoteH, send, displayPrefsRef, setDisplayPrefs, setDevices, setViewMode, setZoom, setPan, softKeys, hideSoftKeyboard, resetSessionKeyboard, resetSessionPointer, clipboard.cancelLocalRead],
  );

  const handleResetDefaults = useCallback(() => {
    const defaults = normalizeDisplayPrefs(null, isTouchLayout);
    handleUpdateDisplayPrefs(defaults);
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
  }, [
    handleUpdateDisplayPrefs,
    isTouchLayout,
    isCoarseDevice,
    preferences.setTouchMode,
    preferences.changeTheme,
    preferences.changeHomeStyle,
    preferences.changeLocale,
    preferences.setDirectIpEnabled,
    preferences.setMode,
    preferences.setForceRelay,
    preferences.setWebRtcMode,
  ]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (zoomSaveTimerRef.current !== null) {
        window.clearTimeout(zoomSaveTimerRef.current);
        zoomSaveTimerRef.current = null;
      }
      resetSessionPointer();
      wsRef.current?.close();
      if (decoderRef.current?.dispose) decoderRef.current.dispose();
      else decoderRef.current?.close();
    };
  }, [resetSessionPointer]);

  const { isFullscreen, toggleFullscreen } = useSessionFullscreen({
    phase,
    resuming,
    phaseRef,
    chromeRef,
    stageRef,
    connectGeneration,
    touchKeyboard,
    focusDesktopCapture,
    showSessionTip,
    onBecomeVisible: video.scheduleRedraw,
  });

  useEffect(() => {
    if (phase !== 'live' || connectDialog) return;
    video.scheduleRedraw();
  }, [phase, connectDialog, box.w, box.h, video.scheduleRedraw]);

  const liveStageSurface = !allowPageZoom;
  useLayoutEffect(() => {
    setLiveStageSurface(liveStageSurface);
    return () => setLiveStageSurface(false);
  }, [liveStageSurface]);

  const focusDesktopToolbar = useCallback(() => {
    const stage = stageRef.current;
    const button = stage?.querySelector<HTMLButtonElement>('.softbar [data-session-toolbar-entry]') ??
      stage?.querySelector<HTMLButtonElement>('[data-session-toolbar-entry]');
    if (!button) return false;
    button.focus({ preventScroll: true });
    showSessionTip('toolbarReturnHint');
    return true;
  }, [showSessionTip]);

  const returnFromDesktopToolbar = useCallback(() => {
    closeChrome();
    if (!toolbarPinned) setToolbarExpanded(false);
  }, [closeChrome, toolbarPinned]);

  const modifierMap = useMemo(
    () => resolveModifierMap(displayPrefs.modifierMapping, isLocalMacPlatform(), peer?.platform),
    [displayPrefs.modifierMapping, peer?.platform],
  );

  const canStageFileUpload =
    phase === 'live' &&
    !video.awaitingFreshFrame &&
    peer?.fileTransferAllowed === true &&
    !displayPrefs.viewOnly &&
    !filesOpen &&
    !menuOpen &&
    !connectDialog;

  const handleStageFiles = (files: readonly File[], skippedDirectories: number) => {
    if (!files.length) {
      if (skippedDirectories > 0) showSessionTip('fileDropFoldersUnsupported', true);
      return;
    }
    if (fileConnection) {
      if (!fileEnqueueRef.current?.(files, skippedDirectories)) {
        showSessionTip('fileUploadNotQueued', true);
        return;
      }
    } else {
      const open = gateway.fileConnectionForCurrentDesktop();
      if (!open) {
        showSessionTip('fileUploadNotQueued', true);
        return;
      }
      setPendingDrop({ files, skippedDirectories });
      setFileConnection(() => open);
    }
    setMenuOpen(false);
    setDiagnosticsOpen(false);
    setFilesCollapsed(false);
  };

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
    syncClipboardBeforePaste: clipboardActive && !displayPrefs.viewOnly
      ? isCurrent => clipboard.readLocal('paste', isCurrent)
      : undefined,
  });

  const showRemoteCursor =
    !screenLocked &&
    !video.awaitingFreshFrame &&
    displayPrefs.showRemoteCursor &&
    !cursorEmbedded &&
    (isTouchLayout || virtualCursorVisible) &&
    phase === 'live';

  const canvasCursor = useMemo(() => {
    if (phase !== 'live' || !remoteInput || isTouchLayout) {
      return undefined;
    }
    if (displayPrefs.viewOnly) return 'default';
    if (!displayPrefs.showRemoteCursor) return undefined;
    if (cursorEmbedded) return 'none';
    return cursorImageToCss(cursorShape, displayPrefs.enlargeCursor ? 2 : 1) ?? undefined;
  }, [phase, remoteInput, isTouchLayout, displayPrefs.viewOnly, displayPrefs.showRemoteCursor, displayPrefs.enlargeCursor, cursorEmbedded, cursorShape]);

  const stageViewport = keyboardLayout.viewport ?? visibleViewport;

  useEffect(() => {
    if (phase !== 'live' || isTouchLayout || navigator.webdriver) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [phase, isTouchLayout]);

  useWakeLock((phase === 'live' || inStageReconnect) && desktopPower !== 'paused' && displayPrefs.keepScreenAwake);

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
      cursor={{ cursorElRef, cursorCanvasRef, cursorShape, showRemoteCursor, enlargeCursor: displayPrefs.enlargeCursor, canvasCursor }}
      capture={{ ...keyboard, captureRef, displayPrefsRef, label: t(locale, 'remoteKeyboardInput') }}
      fileDrop={{
        enabled: canStageFileUpload,
        prompt: t(locale, 'fileStageDropPrompt'),
        hint: t(locale, 'fileDropHint'),
        onDropFiles: handleStageFiles,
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
        connection={{ phase, detail, connectionError, peer, authRequired, gatewayTokenNeedsInput, handleUpdateDisplayPrefs, handleResetDefaults }}
        controls={{ send, display, pendingDisplay, requestDisplay, resolutionOptions, quality, setQuality, targetFps, setTargetFps,
          privacyEnabled, privacyPending, setPrivacyPending, clipboardSync, clipboardAllowed, toggleClipboardSync,
          audioEnabled, toggleAudio, showCtrlAltDel }}
        chrome={{ homeFileSession, setHomeFileSession, fileConnection, setFileConnection, fileEnqueueRef,
          onFileActivityChange: setFileActivity,
          pendingDrop, setPendingDrop, filesMinimized, setFilesCollapsed,
          handleX, setHandleX, toolbarExpanded, setToolbarExpanded, toolbarPinned, setToolbarPinned,
          mobilePanel, setMobilePanel, menuOpen, setMenuOpen, connectDialog, setConnectDialog,
          softKeys, softKeyboardMode, softKeyboardInputRef, closeChrome, toggleSoftKeyboard, switchSoftKeyboard,
          hideSoftKeyboard, isMobileViewport, isCoarseDevice, isTouchLayout, touchKeyboard, remoteInput,
          isFullscreen, toggleFullscreen }}
        notices={{ restartState, sessionTip, showSessionTip }}
        diagnostics={{ diagnosticsOpen, setDiagnosticsOpen, telemetryStore }}
      />
      {!screenLocked && desktopPower === 'paused' && (
        <div className="restart-notice" role="status" data-testid="desktop-paused">{t(locale, 'desktopPaused')}</div>
      )}
    </RemoteStage>
  );
}
