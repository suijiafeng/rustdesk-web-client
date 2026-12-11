import { recordIssue } from './lib/errorLog';
import type { ErrorPayload } from '../shared/errors';
import { EMPTY_STATS, useVideoPipeline } from './hooks/useVideoPipeline';
import type { SoftKeyboardMode } from './hooks/useKeyboardViewport';
import { useClipboardSync } from './hooks/useClipboardSync';
import { useDiagnosticsPing } from './hooks/useDiagnosticsPing';
import { usePreferences } from './hooks/usePreferences';
import { useRemoteAudio } from './hooks/useRemoteAudio';
import { useSavedDevices } from './hooks/useSavedDevices';
import { useViewTransform } from './hooks/useViewTransform';
import { useRemoteKeyboard } from './hooks/useRemoteKeyboard';
import { useRemotePointer } from './hooks/useRemotePointer';
import { useGatewaySession } from './hooks/useGatewaySession';
import { usePwaSessionOrientation } from './hooks/usePwaSessionOrientation';
import { useWakeLock } from './hooks/useWakeLock';
import type { RemoteSocket } from './lib/remoteSocket';
import type { OpenFileConnection } from './lib/fileTransferSession';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { PwaUpdateToast } from './components/PwaUpdateToast';
import { RemoteStage } from './components/RemoteStage';
import { SessionPanels } from './components/SessionPanels';
import type { MobilePanel } from './components/MobileSessionPanel';
import {
  type ConnectRequest,
  type ConnectionPhase,
} from './components/RustDeskShell';
import { isTextBeamCursor, type CursorShape } from './lib/cursorDetect';
import { cursorImageToCss } from './lib/cursorImages';
import {
  type SavedDevice,
} from './lib/devices';
import {
  isLocalMacPlatform,
  normalizeDisplayPrefs,
  persistDisplayPrefs,
  type DisplayPrefs,
} from './lib/displayPrefs';
import { formatConnectionError } from './lib/errors';
import { switchedToPage, t, type I18nKey } from './lib/i18n';
import type { SessionTip } from './components/SessionNotices';
import { shouldEnableRemotePointerInput } from './lib/inputIsolation';
import { KeyboardLockController } from './lib/keyboardLock';
import { remoteKeyboardProfile, resolveModifierMap } from './lib/keys';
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
    (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
  );
}

export default function App() {
  const [isCoarseDevice] = useState(detectCoarsePointer);
  const preferences = usePreferences(isCoarseDevice);
  const {
    setDirectIpEnabled, setMode, setPeerId, setIdServer, setRelayServer,
    setServerKey, setForceRelay, setHost, setPort,
    locale, displayPrefs, setDisplayPrefs, displayPrefsRef,
  } = preferences;
  const [password, setPassword] = useState('');
  const savedDevices = useSavedDevices();
  const [authRequired, setAuthRequired] = useState(false);

  const handleSelectDevice = useCallback((device: SavedDevice) => {
    if (device.mode === 'direct') {
      setDirectIpEnabled(true);
    }
    setMode(device.mode);
    if (device.mode === 'id') {
      if (device.peerId) setPeerId(device.peerId);
      if (device.idServer) setIdServer(device.idServer);
      if (typeof device.relayServer === 'string') setRelayServer(device.relayServer);
      if (typeof device.serverKey === 'string') setServerKey(device.serverKey);
      if (typeof device.forceRelay === 'boolean') setForceRelay(device.forceRelay);
    } else {
      if (device.host) setHost(device.host);
      if (device.port) setPort(device.port);
    }
  }, []);

  const [phase, setPhase] = useState<ConnectionPhase>('idle');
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
  const [display, setDisplay] = useState(0);
  const wsRef = useRef<WebSocket | RemoteSocket | null>(null);
  // Send JSON helper
  const send = useCallback((msg: ClientMessage) => {
    const sock = wsRef.current;
    if (sock && sock.readyState === WebSocket.OPEN) {
      sock.send(JSON.stringify(msg));
    }
  }, []);

  const [quality, setQuality] = useState<QualityLevel>(displayPrefs.qualityPreset);
  const [targetFps, setTargetFps] = useState(displayPrefs.targetFps);
  const [sessionTip, setSessionTip] = useState<SessionTip | null>(null);
  const showSessionTip = useCallback((message: SessionTip['message'], error = false, cause?: unknown) => {
    if (error) void recordIssue(typeof message === 'string' ? message : 'logAction', cause, 'warning');
    setSessionTip({ message, error });
  }, []);
  const clearSessionTip = useCallback(() => setSessionTip(null), []);
  const {
    diagnosticsOpen,
    setDiagnosticsOpen,
    diagStateRef,
    telemetryStore,
    resetDiagnostics,
  } = useDiagnosticsPing({ phase, wsRef });
  const video = useVideoPipeline({
    phase, send, targetFps, quality, customBitrate: displayPrefs.customBitrate,
    settingsKey: `${quality}:${displayPrefs.customBitrate}:${displayPrefs.codec}`,
    telemetryStore,
    onNetworkDegrade: () => {
      const currentArea = sizeRef.current.width * sizeRef.current.height;
      const hasLowerResolution = resolutionOptions?.display === display &&
        resolutionOptions.sizes.some(size => size.width * size.height < currentArea);
      showSessionTip(hasLowerResolution ? 'weakNetworkLowerResolutionHint' : 'weakNetworkQualityReduced');
    },
  });
  const { statsStore, videoLayout, decoderRef, sizeRef } = video;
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
  const [fileConnection, setFileConnection] = useState<OpenFileConnection | null>(null);
  const [pendingDropFiles, setPendingDropFiles] = useState<File[]>([]);
  const filesOpen = fileConnection !== null;
  const [connectDialog, setConnectDialog] = useState(false);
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
  const [restartState, setRestartState] = useState<'requested' | 'waiting' | null>(null);
  const restartDeadline = useRef(0);
  const reconnectRequest = useRef<ConnectRequest | null>(null);
  const connectGeneration = useRef(0);

  // Refs
  const stageRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cursorElRef = useRef<HTMLDivElement>(null);
  const cursorCanvasRef = useRef<HTMLCanvasElement>(null);
  const captureRef = useRef<HTMLInputElement>(null);
  const softKeyboardInputRef = useRef<HTMLInputElement>(null);
  const phaseRef = useRef<ConnectionPhase>(phase);
  phaseRef.current = phase;

  const chromeRef = useRef({ menu: false, dialog: true });
  chromeRef.current = { menu: menuOpen, dialog: filesOpen || connectDialog || phase !== 'live' };

  // Mouse & touch gesture refs (unified deterministic TouchGestureState FSM)
  const cursorRef = useRef({ x: 640, y: 360 });
  const lastInputPointRef = useRef<{ x: number; y: number } | null>(null);
  const allowPageZoom = phase !== 'live' || connectDialog;
  const touchKeyboard = window.matchMedia('(pointer: coarse)').matches ||
    (navigator.maxTouchPoints > 0 && !window.matchMedia('(pointer: fine)').matches);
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
  });

  const { setViewMode, setZoom, setPan, box, remoteW, remoteH, keyboardLayout, view, visibleViewport,
    isMobileViewport, isTouchLayout } = viewport;

  const pwaOrientation = usePwaSessionOrientation(phase === 'live' && isTouchLayout);
  const remoteInput = !filesOpen && shouldEnableRemotePointerInput(phase, connectDialog, menuOpen, isTouchLayout);

  const clipboardAllowed = phase === 'live' && peer?.clipboardAllowed !== false && !displayPrefs.disableClipboard;
  const clipboard = useClipboardSync({
    enabled: clipboardSync && clipboardAllowed,
    send: content => {
      try {
        if (wsRef.current?.readyState !== WebSocket.OPEN) return false;
        wsRef.current.send(
          JSON.stringify(
            content.kind === 'image'
              ? { type: 'clipboard', image: content.image }
              : { type: 'clipboard', text: content.text },
          ),
        );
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
    if (enabled) void clipboard.readLocal(true, 'clipSyncOn');
    else showSessionTip('clipSyncOff');
  };

  useEffect(() => {
    if (phase === 'live' && peer && peer.displays.length > 1) {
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
    if (filesOpen) return;
    chromeRef.current = { menu: false, dialog: false };
    setMenuOpen(false);
    setConnectDialog(false);
    focusDesktopCapture();
  }, [filesOpen, focusDesktopCapture]);

  const filesWereOpen = useRef(false);
  useLayoutEffect(() => {
    const closed = filesWereOpen.current && !filesOpen;
    filesWereOpen.current = filesOpen;
    if (!closed || chromeRef.current.dialog || chromeRef.current.menu) return;
    // A modal makes the stage inert until React has actually removed it.
    if (touchKeyboard) stageRef.current?.querySelector<HTMLElement>('[data-session-toolbar-entry]')?.focus({ preventScroll: true });
    else focusDesktopCapture();
  }, [filesOpen, touchKeyboard, focusDesktopCapture]);

  const hideSoftKeyboard = useCallback(() => {
    setSoftKeys(false);
    focusDesktopCapture();
  }, [focusDesktopCapture]);

  const openSoftKeyboard = useCallback(() => {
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
    if (mode === 'system') softKeyboardInputRef.current?.focus({ preventScroll: true });
    return mode;
  }, [closeChrome, displayPrefsRef, touchKeyboard]);

  const switchSoftKeyboard = (mode: SoftKeyboardMode) => {
    sessionKeyboardChoice.current = mode;
    keyboardLayout.switchMode(mode);
    if (mode === 'virtual') softKeyboardInputRef.current?.blur();
    flushSync(() => setTouchKeyboardMode(mode));
    if (mode === 'system') softKeyboardInputRef.current?.focus({ preventScroll: true });
    showSessionTip(switchedToPage(mode === 'system' ? 'softSystemKeyboard' : 'softVirtualKeyboard'));
  };

  const dismissSoftKeyboard = () => {
    hideSoftKeyboard();
    showSessionTip('softKeyboardHidden');
  };

  const toggleSoftKeyboard = () => {
    if (softKeys) {
      closeChrome();
      dismissSoftKeyboard();
    } else {
      const mode = openSoftKeyboard();
      if (mode) showSessionTip(switchedToPage(mode === 'system' ? 'softSystemKeyboard' : 'softVirtualKeyboard'));
    }
  };

  const pointer = useRemotePointer({
    ...viewport,
    isCoarseDevice,
    touchMode: preferences.touchMode,
    setTouchMode: preferences.setTouchMode,
    isMobileViewport,
    isTouchLayout,
    remoteInput,
    allowPageZoom,
    send,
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
    softKeys,
    textCursor,
    chromeRef,
    closeChrome,
    focusDesktopCapture,
    toolbarExpanded,
    toolbarPinned,
    setToolbarExpanded,
    onViewOnlyClick: () => showSessionTip('viewOnlyActive'),
  });

  const { touchMode, virtualCursorVisible, getGestureDiagnostics, moveRafRef, finishPendingClick, clearLongPress } = pointer;

  // Keep diagnostics current without making telemetry rerender the desktop.
  useEffect(() => {
    const update = () => {
      const stats = statsStore.getSnapshot();
      const telemetry = telemetryStore.getSnapshot();
      window.__rd = {
        state: phase,
        codec: stats.codec,
        width: stats.width,
        height: stats.height,
        fps: stats.fps,
        delayMs: telemetry.rtt || stats.delayMs,
        bitrate: stats.bitrate,
        decoded: stats.decoded,
        rxFps: stats.rxFps,
        renderFps: stats.renderFps,
        inFlightFrames: stats.inFlightFrames ?? 0,
        oldestFrameAgeMs: stats.oldestFrameAgeMs ?? 0,
        decodeLatencyMs: stats.decodeLatencyMs ?? 0,
        effectiveFps: stats.effectiveFps ?? 0,
        cursorX: Math.round(cursorRef.current.x),
        cursorY: Math.round(cursorRef.current.y),
        touchMode,
        get gesturePhase() { return getGestureDiagnostics().phase; },
        get activePointers() { return getGestureDiagnostics().count; },
      };
      window.__rdView = {
        scale: view.scale,
        panX: view.panX,
        panY: view.panY,
        width: box.w,
        height: box.h,
      };
      window.__rdDiag = telemetry.diagSummary;
    };
    update();
    const unsubStats = statsStore.subscribe(update);
    const unsubTelemetry = telemetryStore.subscribe(update);
    return () => {
      unsubStats();
      unsubTelemetry();
    };
  }, [phase, statsStore, telemetryStore, touchMode, getGestureDiagnostics, view.scale, view.panX, view.panY, box.w, box.h]);

  const gateway = useGatewaySession({
    ...preferences,
    ...savedDevices,
    ...video,
    ...viewport,
    ...pointer,
    reconnectRequest,
    phaseRef,
    cursorElRef,
    audioRef,
    diagStateRef,
    clearSessionTip,
    setRestartState,
    setPhase,
    setConnectDialog,
    setMenuOpen,
    setAuthRequired,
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
    password,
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
  });

  const handleUpdateDisplayPrefs = useCallback(
    (patch: Partial<DisplayPrefs>) => {
      if (patch.useRemoteIme !== undefined && patch.useRemoteIme !== displayPrefsRef.current.useRemoteIme) {
        resetSessionKeyboard();
      }
      const next: DisplayPrefs = { ...displayPrefsRef.current, ...patch };
      displayPrefsRef.current = next;
      setDisplayPrefs(next);
      persistDisplayPrefs(next);
      if (patch.viewOnly && softKeys) hideSoftKeyboard();

      if (patch.viewStyle) {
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
        patch.codec !== undefined
      ) {
        const nextQ = next.qualityPreset;
        const nextFps = next.targetFps;
        setQuality(nextQ);
        setTargetFps(nextFps);
        send({ type: 'quality', quality: nextQ,
          customQuality: nextQ === 'custom' ? next.customBitrate : undefined,
          fps: nextFps, codec: next.codec });
      }

      if (patch.lockAfterSessionEnd !== undefined) {
        send({ type: 'lockAfterSessionEnd', enabled: next.lockAfterSessionEnd });
      }
    },
    [box.w, box.h, remoteW, remoteH, send, displayPrefsRef, setDisplayPrefs, setViewMode, setZoom, setPan, softKeys, hideSoftKeyboard, resetSessionKeyboard],
  );

  const handleResetDefaults = useCallback(() => {
    const defaults = normalizeDisplayPrefs(null, isTouchLayout);
    handleUpdateDisplayPrefs(defaults);
    preferences.setTouchMode(isCoarseDevice);
    preferences.changeTheme('system');
    preferences.changeHomeStyle('classic');
    preferences.changeLocale('default');
    preferences.setDirectIpEnabled(false);
    preferences.setMode('id');
    preferences.setForceRelay(false);
    preferences.setWebRtcOptIn(true);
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
    preferences.setWebRtcOptIn,
  ]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      finishPendingClick();
      clearLongPress();
      if (moveRafRef.current !== null) cancelAnimationFrame(moveRafRef.current);
      wsRef.current?.close();
      if (decoderRef.current?.dispose) decoderRef.current.dispose();
      else decoderRef.current?.close();
    };
  }, [clearLongPress, finishPendingClick]);

  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const isChromeFocus = (el: Element | null) => Boolean(
      el?.closest(
        '[data-testid="connection-panel"], [data-adaptive-select], [data-session-confirm], ' +
        '[data-session-notice], [data-session-toolbar], [data-testid="id-server-modal"], ' +
        '[data-testid="password-modal"], [role="dialog"], [data-testid="session-menu"], [data-testid="softbar"]',
      ),
    );
    const restoreCaptureIfLive = () => {
      if (phaseRef.current !== 'live' || touchKeyboard || chromeRef.current.menu || chromeRef.current.dialog) return;
      if (isChromeFocus(document.activeElement)) return;
      focusDesktopCapture();
    };
    let previousFullscreen = Boolean(document.fullscreenElement);
    const syncFullscreen = () => {
      const fullscreen = Boolean(document.fullscreenElement);
      setIsFullscreen(fullscreen);
      if (phaseRef.current === 'live' && fullscreen !== previousFullscreen) {
        showSessionTip(fullscreen ? 'fullscreenEntered' : 'fullscreenExited');
      }
      previousFullscreen = fullscreen;
      restoreCaptureIfLive();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        restoreCaptureIfLive();
        if (phaseRef.current === 'live') video.scheduleRedraw();
      }
    };
    restoreCaptureIfLive();
    document.addEventListener('fullscreenchange', syncFullscreen);
    window.addEventListener('focus', restoreCaptureIfLive);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen);
      window.removeEventListener('focus', restoreCaptureIfLive);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [focusDesktopCapture, touchKeyboard, showSessionTip, video.scheduleRedraw]);

  useEffect(() => {
    if (phase !== 'live' || connectDialog) return;
    video.scheduleRedraw();
  }, [phase, connectDialog, box.w, box.h, video.scheduleRedraw]);

  const liveStageSurface = phase === 'live' && !connectDialog;
  useLayoutEffect(() => {
    setLiveStageSurface(liveStageSurface);
    return () => setLiveStageSurface(false);
  }, [liveStageSurface]);

  const keyboardLockRef = useRef<KeyboardLockController | null>(null);
  const shouldLockKeyboard = phase === 'live' && isFullscreen;

  useEffect(() => {
    const controller = (keyboardLockRef.current ??= new KeyboardLockController());
    const syncLock = () => {
      void controller.sync(
        shouldLockKeyboard && document.visibilityState === 'visible' && document.hasFocus(),
      );
    };
    const releaseLock = () => {
      void controller.sync(false);
    };
    syncLock();
    document.addEventListener('visibilitychange', syncLock);
    window.addEventListener('focus', syncLock);
    window.addEventListener('blur', releaseLock);
    return () => {
      document.removeEventListener('visibilitychange', syncLock);
      window.removeEventListener('focus', syncLock);
      window.removeEventListener('blur', releaseLock);
      controller.dispose();
    };
  }, [shouldLockKeyboard]);

  const toggleFullscreen = useCallback(async () => {
    const el = stageRef.current;
    if (!el || phaseRef.current !== 'live') return;
    const generation = connectGeneration.current;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await el.requestFullscreen();
    } catch (error) {
      if (phaseRef.current === 'live' && generation === connectGeneration.current) {
        showSessionTip('fullscreenFailed', true, error);
      } else {
        void recordIssue('logDisplay', error, 'warning');
      }
    }
  }, [showSessionTip]);

  const focusDesktopToolbar = useCallback(() => {
    const button = stageRef.current?.querySelector<HTMLButtonElement>('[data-session-toolbar-entry]');
    if (!button) return false;
    button.focus({ preventScroll: true });
    showSessionTip('toolbarReturnHint');
    return true;
  }, [showSessionTip]);

  const returnFromDesktopToolbar = useCallback(() => {
    closeChrome();
    if (!toolbarPinned) setToolbarExpanded(false);
  }, [closeChrome, toolbarPinned]);

  const syncClipboardBeforePaste = useMemo(
    () => (clipboardSync && clipboardAllowed ? () => clipboard.readLocal(false) : undefined),
    [clipboardSync, clipboardAllowed, clipboard.readLocal],
  );

  const modifierMap = useMemo(
    () => resolveModifierMap(displayPrefs.modifierMapping, isLocalMacPlatform(), peer?.platform),
    [displayPrefs.modifierMapping, peer?.platform],
  );

  const keyboard = useRemoteKeyboard({
    send,
    closeChrome,
    focusDesktopToolbar: touchKeyboard ? undefined : focusDesktopToolbar,
    returnFromDesktopToolbar: touchKeyboard ? undefined : returnFromDesktopToolbar,
    toggleFullscreen: isTouchLayout ? undefined : toggleFullscreen,
    captureRef,
    chromeRef,
    phaseRef,
    displayPrefsRef,
    remotePlatform: peer?.platform,
    shortcutModifier,
    modifierMap,
    showCtrlAltDel,
    syncClipboardBeforePaste,
  });

  const showRemoteCursor =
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
    return cursorImageToCss(cursorShape) ?? undefined;
  }, [phase, remoteInput, isTouchLayout, displayPrefs.viewOnly, displayPrefs.showRemoteCursor, cursorEmbedded, cursorShape]);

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

  useWakeLock(phase === 'live' && displayPrefs.keepScreenAwake);

  return (
    <RemoteStage
      stageRef={stageRef}
      live={phase === 'live'}
      stageViewport={stageViewport}
      keyboardAvoiding={Boolean(keyboardLayout.viewport)}
      remoteInput={remoteInput}
      pointer={pointer}
      canvas={{ canvasRef, remoteW, remoteH, view, label: t(locale, 'remoteDesktop') }}
      cursor={{ cursorElRef, cursorCanvasRef, cursorShape, showRemoteCursor, enlargeCursor: displayPrefs.enlargeCursor, canvasCursor }}
      capture={{ ...keyboard, captureRef, displayPrefsRef }}
      fileDrop={{
        enabled: phase === 'live' && peer?.fileTransferAllowed === true && !displayPrefs.viewOnly && !filesOpen && !menuOpen && !connectDialog,
        prompt: t(locale, 'fileStageDropPrompt'),
        hint: t(locale, 'fileDropHint'),
        onDropFiles: (files, skippedDirectories) => {
          if (!files.length) {
            if (skippedDirectories > 0) showSessionTip('fileDropFoldersUnsupported', true);
            return;
          }
          const open = gateway.fileConnectionForCurrentDesktop();
          if (!open) return;
          setMenuOpen(false);
          setDiagnosticsOpen(false);
          setPendingDropFiles(Array.from(files));
          setFileConnection(() => open);
        },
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
        connection={{ phase, detail, connectionError, peer, password, setPassword, authRequired, handleSelectDevice, handleUpdateDisplayPrefs, handleResetDefaults }}
        controls={{ send, display, setDisplay, resolutionOptions, quality, setQuality, targetFps, setTargetFps,
          privacyEnabled, privacyPending, setPrivacyPending, clipboardSync, clipboardAllowed, toggleClipboardSync,
          audioEnabled, toggleAudio, showCtrlAltDel }}
        chrome={{ fileConnection, setFileConnection, pendingDropFiles, setPendingDropFiles, handleX, setHandleX, toolbarExpanded, setToolbarExpanded, toolbarPinned, setToolbarPinned,
          mobilePanel, setMobilePanel, menuOpen, setMenuOpen, connectDialog, setConnectDialog,
          softKeys, softKeyboardMode, softKeyboardInputRef, closeChrome, toggleSoftKeyboard, switchSoftKeyboard,
          hideSoftKeyboard: dismissSoftKeyboard, isMobileViewport, isCoarseDevice, isTouchLayout, touchKeyboard, remoteInput,
          isFullscreen, toggleFullscreen, pwaOrientation }}
        notices={{ restartState, setRestartState, sessionTip, showSessionTip }}
        diagnostics={{ diagnosticsOpen, setDiagnosticsOpen, telemetryStore }}
      />
      <PwaUpdateToast locale={locale} hidden={phase === 'live' || phase === 'connecting'} />
    </RemoteStage>
  );
}
