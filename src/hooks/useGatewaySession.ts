import { sameIcePath } from '../lib/webrtc/transport';
import { recordIssue } from '../lib/errorLog';
import { deviceKeyFor, type ConnectionTarget } from '../lib/devices';
import { resolveEffectiveDisplayPrefs, resolveRestoredView } from '../lib/displayPrefs';
import { parseConnectionTarget } from '../lib/connectionTarget';
import { decodeAudioFrame } from '../../shared/audio';
import { canUpgradeGatewayMedia, GatewayMediaUpgrade, GatewayVideoSwitch } from '../lib/gatewayMediaRtc';
import type { ErrorCode, ErrorStage } from '../../shared/errors';
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { EMPTY_STATS } from '../lib/sessionStats';
import { RouteQuality } from '../lib/routeQuality';
import type { ConnectionPhase, ConnectRequest } from '../types';
import { KEYFRAME_WAIT_REFRESH_MS, NETWORK_FRAME_LAG_MS, probeCodecs, webCodecsError } from '../lib/decoder';
import { claimClientId, nextClientSeq } from '../lib/clientId';
import { decodeFrame, wsUrl, type CodecSupport, type PeerMessage, type QualityLevel, type ServerMessage } from '../lib/protocol';
import { passwordKeyFor, wssForServer } from '../lib/directWss/profiles';
import { openSessionSocket, type RemoteSocket } from '../lib/remoteSocket';
import type { OpenFileConnection } from '../lib/fileTransferSession';
import { openFileSocket } from '../lib/openFileConnection';
import { createSessionMessageHandler, type SessionMessageContext } from '../lib/sessionMessages';
import { createDeliveryClock, createFrameStats, createSourceClock } from '../lib/stats';
import { useAutoReconnect, type AutoReconnectState } from './useAutoReconnect';
import type { DesktopPower } from './useDesktopIdle';
import { useGatewayHealth } from './useGatewayHealth';
import type { useDiagnosticsPing } from './useDiagnosticsPing';
import type { usePreferences } from './usePreferences';
import type { useRemoteAudio } from './useRemoteAudio';
import type { useRemotePointer } from './useRemotePointer';
import type { useSavedDevices } from './useSavedDevices';
import type { useSessionChrome } from './useSessionChrome';
import type { useSessionDevicePrefs } from './useSessionDevicePrefs';
import type { useSessionPrivacy } from './useSessionPrivacy';
import type { useSessionRestart } from './useSessionRestart';
import type { useVideoPipeline } from './useVideoPipeline';
import type { useViewTransform } from './useViewTransform';

export type { AutoReconnectState };

const GATEWAY_RESPONSE_TIMEOUT_MS = 30_000;
// Rendezvous, relay setup and the host's own login deadline can run in sequence.
const DESKTOP_LOGIN_TIMEOUT_MS = 120_000;

const RECONNECTABLE_STAGES = new Set<ErrorStage>(['session', 'transport', 'signaling', 'rendezvous']);
const RECONNECTABLE_CODES = new Set<ErrorCode>([
  'CONNECTION_CLOSED', 'SESSION_INTERRUPTED', 'PEER_OFFLINE', 'UNREACHABLE', 'TIMEOUT', 'DNS_FAILED',
  'GATEWAY_UNAVAILABLE', 'WEBRTC_UNAVAILABLE', 'WEBRTC_FAILED',
]);

interface GatewaySessionContext extends Pick<SessionMessageContext,
  'reconnectRequest' | 'phaseRef' | 'cursorRef' | 'cursorElRef' | 'setPhase' | 'setAuthRequired' |
  'setPeer' | 'setDisplay' | 'setCursorEmbedded' | 'setResolutionOptions' | 'setCursorShape' |
  'setStatusDetail' | 'send' | 'clipboard'
> {
  preferences: Pick<ReturnType<typeof usePreferences>,
    'mode' | 'peerId' | 'idServer' | 'relayServer' | 'serverKey' | 'forceRelay' | 'host' | 'port' |
    'webRtcMode' | 'directWssProfiles' | 'displayPrefsRef' | 'applyAuthenticatedDevice'
  >;
  savedDevices: Pick<ReturnType<typeof useSavedDevices>,
    'gatewayAuthRevision' | 'gatewayAuthUnknown' | 'setGatewayAuthenticated' | 'setGatewayTokenRejected' | 'setDevices' |
    'rememberDevicePassword' | 'handleClearSavedPassword'
  >;
  sessionPrefs: Pick<ReturnType<typeof useSessionDevicePrefs>,
    'cancelZoomSave' | 'clearSessionPrefs' | 'saveDevicePrefs' | 'getDevicePrefs'
  >;
  video: Pick<ReturnType<typeof useVideoPipeline>,
    'sizeRef' | 'hasPaintedLayout' | 'setStats' | 'prepareDecoder' | 'resetDecoder' |
    'canvasRef' | 'frameStatsRef' | 'statAccRef' | 'ensureDecoder' | 'clearRenderedFrame' | 'noteFrame'
  >;
  viewport: Pick<ReturnType<typeof useViewTransform>, 'isTouchLayout' | 'setZoom' | 'setViewMode' | 'setPan'>;
  pointer: Pick<ReturnType<typeof useRemotePointer>,
    'placeCursor' | 'resetSessionPointer' | 'localCursorActiveUntilRef' | 'isMousePanelDragging'
  >;
  chrome: Pick<ReturnType<typeof useSessionChrome>,
    'ui' | 'setSessionWarning' | 'clearSessionTip' | 'focusDesktopCapture' | 'setConnectDialog' | 'setMenuOpen' |
    'setSoftKeys' | 'resetSessionKeyboard'
  >;
  diagnostics: Pick<ReturnType<typeof useDiagnosticsPing>,
    'diagStateRef' | 'lastInboundAtRef' | 'onSilentDisconnectRef' | 'probeDiagnosticsNow' |
    'telemetryStore' | 'resetDiagnostics' | 'resetQualityWindow'
  >;
  audio: Pick<ReturnType<typeof useRemoteAudio>, 'audioRef' | 'stopAudio'>;
  restart: Pick<ReturnType<typeof useSessionRestart>, 'cancel' | 'onResult' | 'restartState' | 'restartStateRef' | 'expireRetryIfOverdue'>;
  privacy: Pick<ReturnType<typeof useSessionPrivacy>, 'onPermission' | 'onResult' | 'reset'>;
  privacyLockIntent: ReturnType<typeof import('../lib/sessionPrivacy').createPrivacyLockIntent>;
  screenLocked: boolean;
  gatewayTokenNeedsInput: boolean;
  powerRef: RefObject<DesktopPower>;
  phase: ConnectionPhase;
  peer: PeerMessage | null;
  onKeyboardPermission: (allowed: boolean, announce?: boolean) => void;
  liveTarget?: ConnectionTarget;
  connectRetryRef: RefObject<(req: ConnectRequest) => void>;
  connectGeneration: RefObject<number>;
  wsRef: RefObject<WebSocket | RemoteSocket | null>;
  lastInputPointRef: RefObject<{ x: number; y: number } | null>;
  setQuality: Dispatch<SetStateAction<QualityLevel>>;
  setTargetFps: Dispatch<SetStateAction<number>>;
  reconnectingSession: boolean;
  setReconnectingSession: Dispatch<SetStateAction<boolean>>;
}

function detachSocketHandlers(socket: WebSocket | RemoteSocket): void {
  socket.onopen = null;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
}

export function useGatewaySession(context: GatewaySessionContext) {
  const {
    phase, phaseRef, setPhase, peer, setPeer, liveTarget, reconnectRequest, connectRetryRef, connectGeneration,
    wsRef, powerRef, cursorRef, cursorElRef, lastInputPointRef, gatewayTokenNeedsInput, setAuthRequired,
    setDisplay, setResolutionOptions, setCursorEmbedded, setCursorShape, setQuality, setTargetFps, setStatusDetail,
    send, clipboard, privacy,
  } = context;
  const {
    mode, peerId, idServer, relayServer, serverKey, forceRelay, host, port, webRtcMode,
    directWssProfiles, displayPrefsRef, applyAuthenticatedDevice,
  } = context.preferences;
  const {
    gatewayAuthRevision, setGatewayAuthenticated, setGatewayTokenRejected, setDevices,
    rememberDevicePassword, handleClearSavedPassword,
  } = context.savedDevices;
  const {
    cancelZoomSave: onZoomReset, clearSessionPrefs: onSessionReset, saveDevicePrefs: onPeerSaved, getDevicePrefs,
  } = context.sessionPrefs;
  const {
    sizeRef, hasPaintedLayout, setStats, prepareDecoder, resetDecoder,
    canvasRef, frameStatsRef, statAccRef, ensureDecoder, clearRenderedFrame, noteFrame,
  } = context.video;
  const { setViewMode, setZoom, setPan, isTouchLayout } = context.viewport;
  const { placeCursor, resetSessionPointer, localCursorActiveUntilRef, isMousePanelDragging } = context.pointer;
  const {
    setSessionWarning, clearSessionTip, focusDesktopCapture, setConnectDialog, setMenuOpen,
    setSoftKeys, resetSessionKeyboard,
  } = context.chrome;
  const { showSessionTip, setToolbarExpanded } = context.chrome.ui;
  const {
    diagStateRef, resetDiagnostics, resetQualityWindow, lastInboundAtRef, onSilentDisconnectRef,
    probeDiagnosticsNow, telemetryStore,
  } = context.diagnostics;
  const { setRtt, setGatewayVideo, setDiagSummary } = telemetryStore;
  const { audioRef, stopAudio } = context.audio;
  const { cancel: clearRestart, onResult: onRestartResult, restartState, restartStateRef } = context.restart;
  const { reset: resetPrivacy } = privacy;
  const [releasedTarget, setReleasedTarget] = useState<ConnectionTarget | null>(null);
  const [codecSupport, setCodecSupport] = useState<CodecSupport | null>(null);
  const currentForm = { mode, peerId, idServer, relayServer, serverKey, forceRelay, host, port, webRtcMode };
  const connectFormRef = useRef(currentForm);
  connectFormRef.current = currentForm;
  const {
    autoReconnect,
    autoReconnectAttemptRef,
    autoReconnectAttempt,
    autoReconnectMaxAttempts,
    reconnectingSession,
    scheduleAutoReconnect,
    markSessionLive,
    cancelAutoReconnect,
    canAutoRetryPicture,
    reconnectLiveSession,
    retryAutoReconnectNow,
  } = useAutoReconnect({
    phase,
    paused: context.screenLocked,
    desktop: !isTouchLayout,
    restartState,
    reconnectRequest,
    reconnectingSession: context.reconnectingSession,
    setReconnectingSession: context.setReconnectingSession,
    onRetry: useCallback((req: ConnectRequest) => connectRetryRef.current(req), [connectRetryRef]),
  });

  const messageDisposer = useRef<((interrupted: boolean) => void) | null>(null);
  function clearSessionMessages(interrupted = false) {
    messageDisposer.current?.(interrupted);
    messageDisposer.current = null;
  }
  useEffect(() => clearSessionMessages, []);

  const directWss = mode === 'id' && Boolean(wssForServer(directWssProfiles, { idServer, serverKey }));
  const gatewayHealth = useGatewayHealth(setAuthRequired, setGatewayAuthenticated, gatewayAuthRevision, directWss);
  const { webRtcEnabled, supportsRelayPreference } = gatewayHealth;

  const [routeQuality] = useState(() => new RouteQuality());
  useEffect(() => {
    const route = peer?.route;
    if (phase !== 'live' || !route) return;
    const observe = () => {
      const { diagSummary, rtt, icePath } = telemetryStore.getSnapshot();
      routeQuality.observe(route, diagSummary, rtt, Date.now(), route === 'webrtc-direct' ? icePath : undefined,
        frameStatsRef.current.rxSamples);
    };
    observe();
    return telemetryStore.subscribe(observe);
  }, [phase, peer?.route, telemetryStore, routeQuality, frameStatsRef]);

  useEffect(() => {
    const resetQuality = () => {
      routeQuality.reset();
      if (phaseRef.current === 'live') resetQualityWindow();
      else resetDiagnostics();
    };
    const onOnline = () => {
      resetQuality();
      if (phaseRef.current === 'live') probeDiagnosticsNow();
    };
    const network = (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection;
    // Chrome also fires change when its throughput/RTT estimate changes.
    let type = network?.type;
    const onNetworkChange = () => {
      if (type !== network?.type) {
        resetQuality();
        if (phaseRef.current === 'live' && network?.type !== 'none') {
          probeDiagnosticsNow({ fastProbe: true });
        }
      }
      type = network?.type;
    };
    window.addEventListener('offline', resetQuality);
    window.addEventListener('online', onOnline);
    network?.addEventListener('change', onNetworkChange);
    return () => {
      window.removeEventListener('offline', resetQuality);
      window.removeEventListener('online', onOnline);
      network?.removeEventListener('change', onNetworkChange);
    };
  }, [phaseRef, routeQuality, resetDiagnostics, resetQualityWindow, probeDiagnosticsNow]);

  function failSocket(sock: WebSocket | RemoteSocket | null, { close = true, timedOut = false } = {}) {
    if (wsRef.current !== sock) return;
    const wasLive = phaseRef.current === 'live';
    wsRef.current = null;
    if (sock) detachSocketHandlers(sock);
    clearSessionMessages(wasLive);
    resetPrivacy();
    phaseRef.current = 'error';
    setPhase('error');
    setConnectDialog(true);
    setMenuOpen(false);
    setStatusDetail(null, {
      code: wasLive ? 'SESSION_INTERRUPTED' : timedOut ? 'TIMEOUT' : 'GATEWAY_UNAVAILABLE',
      stage: 'transport',
      detail: '',
    });
    scheduleAutoReconnect(wasLive);
    if (close) sock?.close();
  }

  async function connectSession(req?: ConnectRequest, retry = false) {
    const startedAt = performance.now();
    const generation = ++connectGeneration.current;
    onZoomReset();
    clearSessionTip();
    if (!retry) {
      context.privacyLockIntent.reset();
      onSessionReset();
      setReleasedTarget(null);
      resetSessionKeyboard();
      clearRestart();
      cancelAutoReconnect();
      reconnectRequest.current = null;
    }
    clearSessionMessages();
    resetPrivacy();
    if (wsRef.current) {
      const previous = wsRef.current;
      wsRef.current = null;
      detachSocketHandlers(previous);
      previous.close();
    }
    context.onKeyboardPermission(true, false);
    const form = connectFormRef.current;
    const activeWebRtcMode = form.webRtcMode;
    const address = parseConnectionTarget({
      mode: req?.mode ?? form.mode, peerId: req?.peerId ?? form.peerId, idServer: req?.idServer ?? form.idServer,
      relayServer: req?.relayServer ?? form.relayServer, serverKey: req?.serverKey ?? form.serverKey,
      host: req?.host ?? form.host, port: req?.port ?? form.port, password: req?.password, gatewayToken: req?.gatewayToken,
      directWssUrl: req?.directWssUrl,
    });
    if (address.error) {
      cancelAutoReconnect();
      if (!restartStateRef.current) reconnectRequest.current = null;
      phaseRef.current = 'error';
      setPhase('error');
      setConnectDialog(true);
      setStatusDetail(address.error);
      return;
    }
    const activeMode = address.mode;
    const targetPeerId = address.peerId ?? '';
    const targetIdServer = address.idServer ?? '';
    const targetRelayServer = address.relayServer ?? '';
    const targetServerKey = address.serverKey ?? '';
    const targetForceRelay = activeMode === 'id' && (req?.forceRelay ?? form.forceRelay);
    const targetHost = address.host ?? '';
    const targetPortStr = address.port ?? '';
    const targetPassword = req?.password ?? '';
    const targetGatewayToken = req?.gatewayToken;
    // Reconnecting reuses the credentials, never a previous request to save or remove them.
    const shouldRemember = retry ? undefined : req?.remember ?? false;
    const targetWssUrl = activeMode === 'id'
      ? wssForServer(directWssProfiles, { idServer: targetIdServer, serverKey: targetServerKey }) : '';
    if (req?.directWssUrl !== undefined && req.directWssUrl !== targetWssUrl) {
      cancelAutoReconnect();
      if (!restartStateRef.current) reconnectRequest.current = null;
      phaseRef.current = 'error';
      setPhase('error');
      setConnectDialog(true);
      setStatusDetail('directWssServerMismatch');
      return;
    }
    const device = {
      mode: activeMode,
      peerId: targetPeerId,
      idServer: targetIdServer,
      serverKey: targetServerKey,
      host: targetHost,
      port: targetPortStr,
    };
    const targetDeviceKey = passwordKeyFor(device, directWssProfiles);

    const codecError = webCodecsError();
    if (codecError) {
      cancelAutoReconnect();
      if (!restartStateRef.current) reconnectRequest.current = null;
      phaseRef.current = 'error';
      setPhase('error');
      setSessionWarning(codecError);
      setStatusDetail(null, codecError);
      setConnectDialog(true);
      return;
    }

    // Lock the target immediately, including while the codec probe is pending.
    phaseRef.current = 'connecting';
    setPhase('connecting');
    setStatusDetail('detailOpeningSocket');
    const [support, clientId] = await Promise.all([probeCodecs(), claimClientId()]);
    if (generation !== connectGeneration.current) return;
    setCodecSupport(support);
    if (
      !support.vp8 &&
      !support.vp9 &&
      !support.h264 &&
      !support.h265 &&
      !support.av1
    ) {
      cancelAutoReconnect();
      if (!restartStateRef.current) reconnectRequest.current = null;
      phaseRef.current = 'error';
      setPhase('error');
      setSessionWarning({ code: 'CODEC_UNSUPPORTED', stage: 'codec', detail: '' });
      setStatusDetail('detailNoCodecs');
      setConnectDialog(true);
      return;
    }
    const savedDevicePrefs = getDevicePrefs(deviceKeyFor(device));
    const effectivePrefs = resolveEffectiveDisplayPrefs(displayPrefsRef.current, savedDevicePrefs);
    const preferredCodec = effectivePrefs.codec;
    const initialTrueColor = effectivePrefs.trueColor;

    resetSessionPointer();
    prepareDecoder(retry);
    // Retire the previous decoder generation before accepting new paint times.
    telemetryStore.beginConnection(startedAt);
    frameStatsRef.current = createFrameStats();
    statAccRef.current = {
      width: retry ? sizeRef.current.width : 0,
      height: retry ? sizeRef.current.height : 0,
      decoded: 0,
      dropped: 0,
      lastDelayMs: 0,
      lastCodec: '—',
    };

    const initialQuality = effectivePrefs.qualityPreset;
    const customQuality = initialQuality === 'custom' ? effectivePrefs.customBitrate : undefined;
    const initialFps = effectivePrefs.targetFps;

    if (!retry) {
      const restored = resolveRestoredView(effectivePrefs.viewStyle, savedDevicePrefs);
      setViewMode(restored.viewMode);
      setZoom(restored.zoom);
      // Derive the center from the incoming frame, not the previous desktop's dimensions.
      setPan(null);
      setPeer(null);
      setResolutionOptions(null);
      setCursorShape(null);
      setCursorEmbedded(false);
      lastInputPointRef.current = null;
      placeCursor(sizeRef.current.width / 2, sizeRef.current.height / 2, { follow: false });
      setStats(EMPTY_STATS);
    } else {
      setStats(prev => ({ ...prev, targetBitrate: undefined }));
    }
    setQuality(initialQuality);
    setTargetFps(initialFps);
    setGatewayVideo(undefined);
    setRtt(0);
    resetDiagnostics();
    setSessionWarning(null);
    setMenuOpen(false);
    setSoftKeys(false);
    const routeTarget = {
      mode: activeMode, peerId: targetPeerId, idServer: targetIdServer, relayServer: targetRelayServer,
      serverKey: targetServerKey, directWssUrl: targetWssUrl, forceRelay: targetForceRelay,
    };
    const plan = routeQuality.beginDesktop(routeTarget, activeWebRtcMode, supportsRelayPreference, Date.now(), retry);
    const trackLogin = routeQuality.trackLogin(routeTarget);
    let sock: WebSocket | RemoteSocket;
    try {
      sock = openSessionSocket(wsUrl(), activeMode, targetForceRelay, {
        directWssUrl: targetWssUrl,
        webRtcMode: plan.webRtcMode,
        preferTurn: plan.preferTurn,
        preferFamily: plan.preferFamily,
        gatewayWebRtcEnabled: webRtcEnabled,
        gatewayAuthRevision,
        gatewayTokenNeedsInput,
      });
    } catch (error) {
      void recordIssue('logConnection', error, 'warning');
      failSocket(null);
      return;
    }
    sock.binaryType = 'arraybuffer';
    wsRef.current = sock;
    let receivedSessionError = false;
    let reachedLive = false;
    let dialingHost = false;
    let loginTimer: number | undefined;
    const watchLogin = (timeout: number) => {
      window.clearTimeout(loginTimer);
      const timer = window.setTimeout(() => {
        if (loginTimer === timer && phaseRef.current === 'connecting') failSocket(sock, { timedOut: true });
      }, timeout);
      loginTimer = timer;
    };
    // Native routes can complete the entire handshake before sending a status.
    watchLogin(sock instanceof WebSocket ? GATEWAY_RESPONSE_TIMEOUT_MS : DESKTOP_LOGIN_TIMEOUT_MS);
    let activeDisplay: number | undefined;
    let videoWidth = 0;
    let videoHeight = 0;
    let resize: { rendered: number; deadline: number } | undefined;
    const deliveryLag = createDeliveryClock();
    let sourceLag = createSourceClock();
    let gatewayMedia: GatewayMediaUpgrade | null = null;
    const resetSourceClock = () => {
      sourceLag = createSourceClock();
      gatewayMedia?.resetQuality();
    };
    let clockEstablished = false;
    let clockSyncSentAt: number | null = null;
    let backlog: { referenceUntil: number } | undefined;

    const sendClockSyncProbe = () => {
      if (clockEstablished || clockSyncSentAt !== null || wsRef.current !== sock || sock.readyState !== WebSocket.OPEN) {
        return;
      }
      const answersPing =
        (typeof WebSocket !== 'undefined' && sock instanceof WebSocket) ||
        ('answersPing' in sock && sock.answersPing === true);
      if (!answersPing) return;
      const sentAt = performance.now();
      clockSyncSentAt = sentAt;
      try {
        sock.send(JSON.stringify({ type: 'ping', seq: 0, clientTs: sentAt }));
      } catch {
        clockSyncSentAt = null;
      }
    };

    const sendLogin = () => {
      const clientSeq = nextClientSeq();
      const target = activeMode === 'id' ? {
        mode: 'id',
        peerId: targetPeerId,
        idServer: targetIdServer,
        relayServer: targetRelayServer,
        key: targetServerKey,
        forceRelay: targetForceRelay,
        ...(plan.preferRelay && { preferRelay: true }),
      } : {
        mode: 'direct',
        host: targetHost,
        port: Number(targetPortStr),
      };
      sock.send(JSON.stringify({
        type: 'connect',
        media: { cursorIds: true, audioBinary: true, delayEcho: true },
        ...target,
        password: targetPassword,
        ...(targetGatewayToken ? { token: targetGatewayToken } : {}),
        clientId,
        clientSeq,
        codecs: support,
        quality: initialQuality,
        customQuality,
        lockAfterSessionEnd: context.privacyLockIntent.isArmed(),
        fps: initialFps,
        codec: preferredCodec,
        trueColor: initialTrueColor,
      }));
    };

    sock.onopen = () => {
      if (wsRef.current !== sock) return;
      setStatusDetail('detailAuthenticating');
      try {
        sendLogin();
      } catch (error) {
        void recordIssue('logConnection', error, 'warning');
        failSocket(sock);
        return;
      }
      sendClockSyncProbe();
    };

    const handleSessionMessage = createSessionMessageHandler({
      isDesktopPaused: () => powerRef.current === 'paused',
      peerId, idServer, relayServer, serverKey, forceRelay, host, port,
      reconnectRequest, phaseRef, sizeRef, hasPaintedLayout, displayPrefsRef,
      cursorRef, cursorElRef, localCursorActiveUntilRef, isMousePanelDragging, placeCursor,
      audioRef, stopAudio, diagStateRef, setRtt, setGatewayVideo, setDiagSummary,
      restart: { clear: clearRestart, onResult: onRestartResult },
      privacy: { onPermission: privacy.onPermission, onResult: privacy.onResult },
      setGatewayTokenRejected, setGatewayAuthenticated, setPhase, setConnectDialog, setMenuOpen,
      setAuthRequired, setPeer, onKeyboardPermission: context.onKeyboardPermission, setDisplay, setCursorEmbedded, setStats, setDevices,
      setSessionWarning, setViewMode, setZoom, setPan, onZoomReset, onPeerSaved,
      setResolutionOptions, setCursorShape, setStatusDetail, rememberDevicePassword,
      handleClearSavedPassword, focusDesktopCapture, showSessionTip, send, clipboard,
      onDesktopAuthenticated: retry ? undefined : applyAuthenticatedDevice,
      connection: {
        activeMode,
        targetPeerId,
        targetIdServer,
        targetRelayServer,
        targetServerKey,
        targetForceRelay,
        targetHost,
        targetPortStr,
        targetPassword,
        shouldRemember,
        targetGatewayToken,
        targetDeviceKey,
        targetWssUrl,
        req,
      },
      onSessionError: ({ code, stage }) => {
        receivedSessionError = true;
        const wasLive = phaseRef.current === 'live';
        const retrying = phaseRef.current === 'connecting' && autoReconnectAttemptRef.current > 0;
        const reconnectable = RECONNECTABLE_STAGES.has(stage) && RECONNECTABLE_CODES.has(code);
        resetPrivacy();
        clearSessionMessages(wasLive && reconnectable);
        sock.onmessage = null;
        sock.close();
        if ((wasLive || retrying) && reconnectable) {
          scheduleAutoReconnect(wasLive);
        } else {
          cancelAutoReconnect();
          if (!restartStateRef.current) reconnectRequest.current = null;
        }
      },
    });

    const videoSwitch = new GatewayVideoSwitch(source => {
      backlog = undefined;
      resetSourceClock();
      // Preserve an in-flight initial WS keyframe so WebRTC hot-upgrade does not prolong the first-frame black screen.
      if (source === 'ws' || hasPaintedLayout()) {
        resetSessionPointer();
        resetDecoder(true);
      }
      telemetryStore.setIcePath(undefined);
      telemetryStore.setMediaTransport(source);
    });
    document.addEventListener('visibilitychange', resetSourceClock);
    messageDisposer.current = interrupted => {
      if (interrupted && reachedLive && !restartStateRef.current && navigator.onLine !== false) {
        routeQuality.recordInterruption(handleSessionMessage.getRoute(), Date.now());
      }
      document.removeEventListener('visibilitychange', resetSourceClock);
      window.clearTimeout(loginTimer);
      gatewayMedia?.close();
      gatewayMedia = null;
      telemetryStore.setMediaTransport(undefined);
      telemetryStore.setIcePath(undefined);
      // A speculative route that could not connect must not trap retries.
      if (!reachedLive && (plan.preferFamily || plan.preferTurn || plan.preferRelay || plan.webRtcMode !== activeWebRtcMode)) {
        routeQuality.resetMeasurements();
      }
      handleSessionMessage.dispose();
    };

    const handleBinaryMedia = (data: ArrayBuffer | Uint8Array, source: 'ws' | 'webrtc') => {
      if (wsRef.current !== sock) return;
      // Ignore frames already in flight and hosts without capture subscription support.
      if (powerRef.current === 'paused') {
        resetSourceClock();
        return;
      }
      const audio = decodeAudioFrame(data);
      if (audio) { audioRef.current?.push(audio); return; }
      const packet = decodeFrame(data);
      if (!packet) {
        void recordIssue('logInvalidMessage', undefined, 'warning');
        return;
      }
      if (activeDisplay !== undefined && packet.display !== activeDisplay) return;
      if (!videoSwitch.accept(source, packet.key)) return;
      const now = performance.now();
      packet.receivedAtEpochMs = performance.timeOrigin + now;
      // A delayed first key cannot establish its own zero-delay baseline.
      // If the clocks disagree, wait for the existing diagnostics probe to
      // calibrate them or a timely packet to establish the baseline.
      const suspectFirst = !clockEstablished && packet.gatewayUnixMs > 0 &&
        Date.now() - packet.gatewayUnixMs >= NETWORK_FRAME_LAG_MS;
      if (!suspectFirst && packet.gatewayUnixMs > 0) clockEstablished = true;
      const upstream = sourceLag(packet, now);
      const sentMs = packet.gatewayUnixMs - upstream.lagMs;
      const transit = suspectFirst ? NETWORK_FRAME_LAG_MS : deliveryLag(packet.gatewayUnixMs, now);
      if (source === 'webrtc' && !suspectFirst && !resize && !document.hidden) {
        gatewayMedia?.observeVideo(transit, now);
      }
      const lag = transit + upstream.continuousLagMs;
      const feedbackLag = transit + upstream.lagMs;
      // The Worker can detach the entire RDV1 buffer synchronously.
      const payloadBytes = packet.data.byteLength;
      const ownedBuffer = data instanceof ArrayBuffer ? data : data.buffer instanceof ArrayBuffer ? data.buffer : undefined;
      const slowInitialKey =
        clockEstablished &&
        packet.key &&
        !resize &&
        !hasPaintedLayout() &&
        lag >= NETWORK_FRAME_LAG_MS &&
        lag < 2 * NETWORK_FRAME_LAG_MS;
      packet.paintByEpochMs = packet.receivedAtEpochMs + (
        slowInitialKey
          ? Math.max(KEYFRAME_WAIT_REFRESH_MS, 2 * NETWORK_FRAME_LAG_MS - lag)
          : NETWORK_FRAME_LAG_MS - lag
      );
      // A matching paint completes the resize even if the next key arrives late.
      if (resize && frameStatsRef.current.totalRendered !== resize.rendered) resize = undefined;
      if ((!slowInitialKey && lag >= NETWORK_FRAME_LAG_MS) || (backlog?.referenceUntil === 0 && !packet.key)) {
        if (!backlog) {
          backlog = { referenceUntil: 0 };
          resetSessionPointer();
          resetDecoder(true);
        }
        // A large key can take longer to transfer than its paint budget.
        // Give its contiguous chain one extra window to catch up, without
        // publishing old pixels or geometry. A skipped link breaks the chain.
        if (packet.key) backlog.referenceUntil = now + NETWORK_FRAME_LAG_MS;
        const sameSize = !videoWidth || (packet.width === videoWidth && packet.height === videoHeight);
        if (!suspectFirst && !resize && sameSize && now < backlog.referenceUntil &&
            lag < 2 * NETWORK_FRAME_LAG_MS) {
          packet.decodeOnlyUntilEpochMs = Math.min(
            performance.timeOrigin + backlog.referenceUntil,
            packet.paintByEpochMs + NETWORK_FRAME_LAG_MS,
          );
          ensureDecoder()?.push(packet, canvasRef.current, ownedBuffer);
        } else {
          backlog.referenceUntil = 0;
        }
        noteFrame(packet.codecName, 0, 0, payloadBytes, sentMs, feedbackLag, upstream.continuousLagMs);
        return;
      }
      backlog = undefined;
      // Keep filtering until a matching picture actually paints. A header
      // can reflect the new peer metadata before the bitstream does.
      if (resize) {
        if (now >= resize.deadline && packet.key) {
          // Some hosts never encode the announced size. After the grace
          // period let a fresh independent picture establish the layout.
          resize = undefined;
        } else {
          if (packet.width !== videoWidth || packet.height !== videoHeight) return;
          packet.verifySize = true;
        }
      }
      if (packet.width > 0 && packet.height > 0) {
        if (videoWidth && (packet.width !== videoWidth || packet.height !== videoHeight)) {
          resetSessionPointer();
          resetDecoder(true);
        }
        videoWidth = packet.width;
        videoHeight = packet.height;
      }
      ensureDecoder()?.push(packet, canvasRef.current, ownedBuffer);
      noteFrame(
        packet.codecName,
        packet.width,
        packet.height,
        payloadBytes,
        sentMs,
        feedbackLag,
        upstream.continuousLagMs,
      );
    };

    sock.onmessage = (ev) => {
      if (wsRef.current !== sock) return;
      // A resumed tab may deliver login messages before the overdue deadline timer.
      if (!reachedLive && context.restart.expireRetryIfOverdue()) return;
      // Independent media traffic cannot prove that the control socket still works.
      lastInboundAtRef.current = performance.now();
      if (ev.data instanceof ArrayBuffer) {
        handleBinaryMedia(ev.data, 'ws');
        return;
      }

      if (typeof ev.data !== 'string') return;
      let msg: ServerMessage;
      try {
        msg = JSON.parse(ev.data) as ServerMessage;
        if (!msg || typeof msg.type !== 'string') throw new TypeError('Invalid session message');
      } catch (error) {
        void recordIssue('logInvalidMessage', error, 'warning');
        return;
      }

      if (msg.type === 'rtt' && (msg.path || msg.route)) {
        const previous = telemetryStore.getSnapshot().icePath;
        if (previous && (!sameIcePath(previous, msg.path) || msg.route)) {
          resetQualityWindow();
          resetSourceClock();
        }
        telemetryStore.setIcePath(msg.path);
      }
      if (msg.type === 'hello') {
        sendClockSyncProbe();
      }
      if (msg.type === 'audioFrame' && powerRef.current === 'paused') return;
      if (msg.type === 'pong') {
        if (msg.mediaVideoSeq !== undefined) gatewayMedia?.observeSentSequence(msg.mediaVideoSeq);
        if (msg.seq === 0 && clockSyncSentAt !== null && Number.isSafeInteger(msg.serverTs) && msg.serverTs > 0) {
          const now = performance.now();
          deliveryLag(msg.serverTs, now, clockSyncSentAt);
          if (now - clockSyncSentAt < NETWORK_FRAME_LAG_MS) clockEstablished = true;
          clockSyncSentAt = null;
          return;
        }
        const probe = diagStateRef.current.probes.find(p => p.seq === msg.seq && !p.lost && p.rttMs === null);
        if (probe && Number.isSafeInteger(msg.serverTs) && msg.serverTs > 0) {
          const now = performance.now();
          deliveryLag(msg.serverTs, now, probe.sentAt);
          if (!document.hidden && powerRef.current !== 'paused' && telemetryStore.getSnapshot().mediaTransport === 'webrtc') {
            void gatewayMedia?.observeAnchor(now - probe.sentAt, now).catch(error => {
              void recordIssue('logConnection', error, 'warning');
            });
          }
          if (now - probe.sentAt < NETWORK_FRAME_LAG_MS) clockEstablished = true;
        }
      }
      if (msg.type === 'display' || msg.type === 'peer') {
        const next = msg.type === 'display' ? msg.display : msg.currentDisplay;
        const size = msg.type === 'display' ? msg : msg.displays[next];
        const switched = activeDisplay !== undefined && next !== activeDisplay;
        const resized = size && size.width > 0 && size.height > 0 && videoWidth > 0 &&
          (size.width !== videoWidth || size.height !== videoHeight);
        if (switched || resized) {
          resize = switched ? undefined : {
            rendered: frameStatsRef.current.totalRendered,
            deadline: performance.now() + 3 * KEYFRAME_WAIT_REFRESH_MS,
          };
          videoWidth = switched ? 0 : size.width;
          videoHeight = switched ? 0 : size.height;
          resetSessionPointer();
          resetDecoder(true);
        }
        activeDisplay = next;
      }
      if (msg.type === 'mediaAnswer') {
        void gatewayMedia?.handleAnswer(msg.sdp);
        return;
      }
      if (msg.type === 'mediaIce') {
        void gatewayMedia?.handleIce(msg.candidate, msg.mid);
        return;
      }
      if (msg.type === 'mediaTransport') {
        // Even a late marker means the gateway may have skipped WS frames.
        // Keep the keyframe boundary until it confirms the return to WS.
        videoSwitch.select(msg.kind);
        if (msg.kind === 'webrtc' && (!gatewayMedia || gatewayMedia.isClosed)) {
          if (wsRef.current === sock && sock.readyState === WebSocket.OPEN) {
            try {
              sock.send(JSON.stringify({ type: 'mediaFallback', reason: 'client-closed' }));
            } catch (error) {
              void recordIssue('logConnection', error, 'warning');
              failSocket(sock);
            }
          }
          return;
        }
        if (msg.kind === 'ws') {
          if (gatewayMedia && !gatewayMedia.isClosed && msg.reason !== 'video-delay') {
            const event = msg.reason === 'upgrade-timeout' ? 'logMediaTimeout'
              : msg.reason === 'init-failed' || msg.reason === 'offer-failed' || msg.reason === 'invalid-offer'
                ? 'logMediaSetup' : 'logMediaFallback';
            void recordIssue(event, undefined, 'warning');
          }
          gatewayMedia?.close();
          gatewayMedia = null;
        }
        return;
      }
      if (!reachedLive) {
        trackLogin?.(msg);
        if (msg.type === 'webrtcFallback') {
          watchLogin(targetWssUrl ? DESKTOP_LOGIN_TIMEOUT_MS : GATEWAY_RESPONSE_TIMEOUT_MS);
        } else if (msg.type === 'status') {
          if (msg.state === 'live' || msg.state === 'closed') window.clearTimeout(loginTimer);
          else if (msg.state === 'connecting' && !dialingHost) {
            dialingHost = true;
            watchLogin(DESKTOP_LOGIN_TIMEOUT_MS);
          }
        }
      }
      if (msg.type === 'status' && msg.state === 'live' && phaseRef.current !== 'live') {
        reachedLive = true;
        telemetryStore.markConnection('loginMs', performance.now());
        markSessionLive();
        if (msg.mediaWebRtc) telemetryStore.setMediaTransport('ws');
        if (msg.mediaWebRtc && canUpgradeGatewayMedia(plan.webRtcMode, targetForceRelay) && !gatewayMedia) {
          gatewayMedia = new GatewayMediaUpgrade({
            iceServers: msg.mediaIceServers,
            onFailure: event => { void recordIssue(event, undefined, 'warning'); },
            sendSignal: payload => {
              if (wsRef.current === sock && sock.readyState === WebSocket.OPEN) {
                sock.send(JSON.stringify(payload));
              }
            },
            onPath: telemetryStore.setIcePath,
            onMediaFrame: data => handleBinaryMedia(data, 'webrtc'),
            onGapDetected: () => {
              if (wsRef.current !== sock || powerRef.current === 'paused') return;
              const decoder = ensureDecoder();
              if (decoder?.handlePacketLoss) decoder.handlePacketLoss();
              else send({ type: 'refresh' });
            },
          });
          void gatewayMedia.start();
        }
      }
      handleSessionMessage(msg);
    };

    sock.onerror = () => {
      if (receivedSessionError || phaseRef.current === 'error') return;
      failSocket(sock);
    };

    sock.onclose = () => {
      if (wsRef.current !== sock) return;
      if (receivedSessionError || phaseRef.current === 'error') {
        wsRef.current = null;
        clearSessionMessages();
        return;
      }
      if (phaseRef.current === 'connecting' || phaseRef.current === 'live') {
        failSocket(sock, { close: false });
      } else {
        wsRef.current = null;
        clearSessionMessages();
        phaseRef.current = 'idle';
        setPhase('idle');
      }
    };
  }

  connectRetryRef.current = (req) => {
    void connectSession(req, true);
  };

  onSilentDisconnectRef.current = (deadSock) => {
    if (phaseRef.current !== 'live' || restartStateRef.current) return;
    failSocket(deadSock);
  };

  function disconnect() {
    clearSessionMessages();
    resetPrivacy();
    onZoomReset();
    onSessionReset();
    connectGeneration.current++;
    clearSessionTip();
    cancelAutoReconnect();
    reconnectRequest.current = null;
    clearRestart();
    resetSessionPointer();
    // Native WebRTC can close synchronously while processing disconnect.
    if (wsRef.current) detachSocketHandlers(wsRef.current);
    try {
      send({ type: 'disconnect' });
    } catch (error) {
      void recordIssue('logConnection', error, 'warning');
    }
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    resetDecoder();
    setMenuOpen(false);
    setToolbarExpanded(false);
    setConnectDialog(false);
    setSoftKeys(false);
    resetDiagnostics();
    phaseRef.current = 'idle';
    setPhase('idle');
    setStatusDetail('detailDisconnected');
  }

  function handleDismissError() {
    cancelAutoReconnect();
    clearRestart();
    clearRenderedFrame();
    reconnectRequest.current = null;
    setSessionWarning(null);
    if (phaseRef.current === 'error') {
      setPhase('idle');
      setStatusDetail('detailIdle');
    }
  }

  function rejectGatewayToken() {
    setAuthRequired(true);
    setGatewayAuthenticated(false);
    setGatewayTokenRejected(true);
  }

  const fileConnectionForCurrentDesktop = (): OpenFileConnection | null => {
    const target = reconnectRequest.current;
    const desktop = wsRef.current;
    if (phaseRef.current !== 'live' || !target?.mode || desktop?.readyState !== WebSocket.OPEN) {
      return null;
    }
    return retry => ({
      ...openFileSocket(target, {
        webRtcMode,
        gatewayWebRtcEnabled: webRtcEnabled,
        gatewayAuthRevision,
        routeQuality,
        retry,
        supportsRelayPreference,
        supportsFileBinary: gatewayHealth.supportsFileBinary,
        gatewayTokenNeedsInput,
      }),
      desktopPeer: peer ?? undefined,
      onGatewayTokenRejected: rejectGatewayToken,
    });
  };

  function releaseIdleSession() {
    if (!liveTarget || !reconnectRequest.current) return;
    // Keep only the authenticated address. Reuse normal login for saved credentials.
    disconnect();
    setReleasedTarget(liveTarget);
  }

  return {
    liveTarget,
    releasedTarget,
    dismissReleasedTarget: () => setReleasedTarget(null),
    releaseIdleSession,
    connectSession,
    disconnect,
    handleDismissError,
    codecSupport,
    autoReconnect,
    autoReconnectAttempt,
    autoReconnectMaxAttempts,
    reconnectingSession,
    cancelAutoReconnect: disconnect,
    canAutoRetryPicture,
    reconnectLiveSession,
    retryAutoReconnectNow,
    gatewayHealth: { ...gatewayHealth, authUnknown: context.savedDevices.gatewayAuthUnknown },
    routeQuality,
    fileConnectionForCurrentDesktop,
    rejectGatewayToken,
  };
}
