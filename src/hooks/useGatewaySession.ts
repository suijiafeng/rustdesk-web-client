import type { WebRtcMode } from '../lib/webRtcMode';
import { recordIssue } from '../lib/errorLog';
import { deviceKeyFor, type ConnectionTarget, type SavedDevice } from '../lib/devices';
import { resolveEffectiveDisplayPrefs, resolveRestoredView } from '../lib/displayPrefs';
import { parseConnectionTarget } from '../lib/connectionTarget';
import { decodeAudioFrame } from '../../shared/audio';
import type { ErrorCode, ErrorStage } from '../../shared/errors';
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { SessionStats, TelemetryStore } from '../lib/sessionStats';
import { RouteQuality } from '../lib/routeQuality';
import type { ConnectionMode, ConnectionPhase, ConnectRequest } from '../types';
import { probeCodecs, webCodecsError } from '../lib/decoder';
import type { VideoDecoderController } from '../lib/workerDecoder';
import { getClientId, nextClientSeq } from '../lib/clientId';
import { decodeFrame, wsUrl, type CodecSupport, type PeerMessage, type QualityLevel, type ServerMessage } from '../lib/protocol';
import { passwordKeyFor, wssForServer, type WssProfiles } from '../lib/directWss/profiles';
import { openSessionSocket, type RemoteSocket } from '../lib/remoteSocket';
import type { OpenFileConnection } from '../lib/fileTransferSession';
import { openFileSocket } from '../lib/openFileConnection';
import { createSessionMessageHandler, type SessionMessageContext } from '../lib/sessionMessages';
import { createFrameStats, type FrameStatsState } from '../lib/stats';
import { useAutoReconnect, type AutoReconnectState } from './useAutoReconnect';
import type { DesktopPower } from './useDesktopIdle';
import { useGatewayHealth } from './useGatewayHealth';

export type { AutoReconnectState };

const FALLBACK_REUSE_MS = 60_000;
const RECONNECTABLE_STAGES = new Set<ErrorStage>(['session', 'transport', 'signaling', 'rendezvous']);
const RECONNECTABLE_CODES = new Set<ErrorCode>([
  'CONNECTION_CLOSED', 'SESSION_INTERRUPTED', 'PEER_OFFLINE', 'UNREACHABLE', 'TIMEOUT', 'DNS_FAILED',
  'GATEWAY_UNAVAILABLE', 'WEBRTC_UNAVAILABLE', 'WEBRTC_FAILED',
]);

interface GatewaySessionContext extends Omit<SessionMessageContext, 'connection' | 'onSessionError'> {
  screenLocked: boolean;
  mode: ConnectionMode;
  gatewayTokenNeedsInput: boolean;
  gatewayAuthRevision: RefObject<number>;
  webRtcMode: WebRtcMode;
  isTouchLayout: boolean;
  powerRef: RefObject<DesktopPower>;
  directWssProfiles?: WssProfiles;
  devicesRef?: RefObject<SavedDevice[]>;
  phase: ConnectionPhase;
  peer: PeerMessage | null;
  restartState: 'requested' | 'waiting' | null;
  restartDeadline: RefObject<number>;
  connectGeneration: RefObject<number>;
  wsRef: RefObject<WebSocket | RemoteSocket | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  frameStatsRef: RefObject<FrameStatsState>;
  statAccRef: RefObject<{ width: number; height: number; decoded: number; dropped: number; lastDelayMs: number; lastCodec: string }>;
  lastInputPointRef: RefObject<{ x: number; y: number } | null>;
  emptyStats: SessionStats;
  setQuality: Dispatch<SetStateAction<QualityLevel>>;
  setTargetFps: Dispatch<SetStateAction<number>>;
  setSoftKeys: Dispatch<SetStateAction<boolean>>;
  resetSessionKeyboard: () => void;
  setToolbarExpanded: Dispatch<SetStateAction<boolean>>;
  ensureDecoder: () => VideoDecoderController | null;
  resetDecoder: (preserveFrame?: boolean) => void;
  clearRenderedFrame: () => void;
  noteFrame: (codec: string, width: number, height: number, bytes: number, gatewayUnixMs: number) => void;
  resetDiagnostics: () => void;
  resetQualityWindow: () => void;
  lastInboundAtRef?: RefObject<number>;
  onSilentDisconnectRef?: RefObject<((sock: WebSocket | RemoteSocket) => void) | null>;
  probeDiagnosticsNow?: (options?: { fastProbe?: boolean }) => void;
  telemetryStore: TelemetryStore;
  clearSessionTip: () => void;
  resetSessionPointer: () => void;
  onZoomReset?: () => void;
  onSessionReset?: () => void;
  reconnectingSession?: boolean;
  setReconnectingSession?: Dispatch<SetStateAction<boolean>>;
}

export function useGatewaySession(context: GatewaySessionContext) {
  const {
    peerId,
    idServer,
    relayServer,
    serverKey,
    forceRelay,
    host,
    port,
    reconnectRequest,
    phaseRef,
    sizeRef,
    displayPrefsRef,
    clearSessionTip,
    setRestartState,
    setPhase,
    setConnectDialog,
    setMenuOpen,
    setAuthRequired,
    setGatewayAuthenticated,
    setPeer,
    setCursorEmbedded,
    setStats,
    setViewMode,
    setZoom,
    setPan,
    onZoomReset,
    onSessionReset,
    setPrivacyPending,
    setPrivacyEnabled,
    setSessionWarning,
    setMobilePanel,
    setResolutionOptions,
    setCursorShape,
    setRtt,
    setGatewayVideo,
    setStatusDetail,
    rememberDevicePassword,
    handleClearSavedPassword,
    placeCursor,
    send,
    mode,
    gatewayTokenNeedsInput,
    webRtcMode,
    directWssProfiles,
    devicesRef,
    phase,
    peer,
    restartState,
    restartDeadline,
    connectGeneration,
    wsRef,
    resetDecoder,
    canvasRef,
    frameStatsRef,
    statAccRef,
    lastInputPointRef,
    setQuality,
    setTargetFps,
    setSoftKeys,
    resetSessionKeyboard,
    setToolbarExpanded,
    ensureDecoder,
    clearRenderedFrame,
    noteFrame,
    resetDiagnostics,
    resetQualityWindow,
    lastInboundAtRef,
    onSilentDisconnectRef,
    probeDiagnosticsNow,
    telemetryStore,
    resetSessionPointer,
    emptyStats: EMPTY_STATS,
  } = context;

  const [releasedTarget, setReleasedTarget] = useState<ConnectionTarget | null>(null);
  const [codecSupport, setCodecSupport] = useState<CodecSupport | null>(null);
  const connectRetryRef = useRef<(req: ConnectRequest) => void>(() => {});
  const connectFormRef = useRef({
    mode, peerId, idServer, relayServer, serverKey, forceRelay, host, port, webRtcMode,
  });
  connectFormRef.current = {
    mode, peerId, idServer, relayServer, serverKey, forceRelay, host, port, webRtcMode,
  };
  const restartStateRef = useRef(restartState);
  restartStateRef.current = restartState;
  const {
    autoReconnect,
    autoReconnectAttemptRef,
    autoReconnectAttempt,
    autoReconnectMaxAttempts,
    reconnectingSession,
    scheduleAutoReconnect,
    markSessionLive,
    cancelAutoReconnect,
    retryAutoReconnectNow,
  } = useAutoReconnect({
    phase,
    paused: context.screenLocked,
    desktop: !context.isTouchLayout,
    restartState,
    reconnectRequest,
    reconnectingSession: context.reconnectingSession,
    setReconnectingSession: context.setReconnectingSession,
    onRetry: useCallback((req: ConnectRequest) => connectRetryRef.current(req), []),
  });

  const messageDisposer = useRef<(() => void) | null>(null);
  const clearSessionMessages = useCallback(() => {
    messageDisposer.current?.();
    messageDisposer.current = null;
  }, []);
  useEffect(() => clearSessionMessages, [clearSessionMessages]);

  const directWss = mode === 'id' && Boolean(wssForServer(directWssProfiles, { idServer, serverKey }));
  const gatewayHealth = useGatewayHealth(setAuthRequired, setGatewayAuthenticated, context.gatewayAuthRevision, directWss);
  const { webRtcEnabled, supportsRelayPreference } = gatewayHealth;
  const [routeQuality] = useState(() => new RouteQuality());
  useEffect(() => {
    const route = peer?.route;
    if (phase !== 'live' || !route) return;
    const observe = () => {
      const { diagSummary, rtt } = telemetryStore.getSnapshot();
      routeQuality.observe(route, diagSummary, rtt, Date.now());
    };
    observe();
    return telemetryStore.subscribe(observe);
  }, [phase, peer?.route, telemetryStore, routeQuality]);

  // This preference is limited to the current desktop, including its reconnects and file sessions.
  const fallbackUntil = useRef(0);
  useEffect(() => {
    const resetQuality = () => {
      fallbackUntil.current = 0;
      routeQuality.reset();
      if (phaseRef.current === 'live') resetQualityWindow();
      else resetDiagnostics();
    };
    const onOnline = () => {
      resetQuality();
      if (phaseRef.current === 'live') probeDiagnosticsNow?.();
    };
    const network = (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection;
    // Chrome also fires change when its throughput/RTT estimate changes.
    let type = network?.type;
    const onNetworkChange = () => {
      if (type !== network?.type) {
        resetQuality();
        if (phaseRef.current === 'live' && network?.type !== 'none') {
          probeDiagnosticsNow?.({ fastProbe: true });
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

  const failSocket = useCallback(
    (sock: WebSocket | RemoteSocket, { close = true } = {}) => {
      if (wsRef.current !== sock) return;
      const wasLive = phaseRef.current === 'live';
      wsRef.current = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      clearSessionMessages();
      phaseRef.current = 'error';
      setPhase('error');
      setConnectDialog(true);
      setMenuOpen(false);
      setStatusDetail(null, {
        code: wasLive ? 'SESSION_INTERRUPTED' : 'GATEWAY_UNAVAILABLE',
        stage: 'transport',
        detail: '',
      });
      scheduleAutoReconnect(wasLive);
      if (close) sock.close();
    },
    [clearSessionMessages, phaseRef, scheduleAutoReconnect, setConnectDialog, setMenuOpen, setPhase, setStatusDetail, wsRef],
  );

  const connectSession = useCallback(
    async (req?: ConnectRequest, retry = false) => {
      const generation = ++connectGeneration.current;
      onZoomReset?.();
      clearSessionTip();
      if (!retry) {
        onSessionReset?.();
        setReleasedTarget(null);
        fallbackUntil.current = 0;
        resetSessionKeyboard();
        setRestartState(null);
        cancelAutoReconnect();
        reconnectRequest.current = null;
      }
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
        phaseRef.current = 'error';
        setPhase('error');
        setConnectDialog(true);
        setStatusDetail('directWssServerMismatch');
        return;
      }
      const targetDeviceKey = passwordKeyFor({
        mode: activeMode,
        peerId: targetPeerId,
        idServer: targetIdServer,
        serverKey: targetServerKey,
        host: targetHost,
        port: targetPortStr,
      }, directWssProfiles);

      const codecError = webCodecsError();
      if (codecError) {
        cancelAutoReconnect();
        phaseRef.current = 'error';
        setPhase('error');
        setSessionWarning(codecError);
        setStatusDetail(null, codecError);
        setConnectDialog(true);
        return;
      }

      // Detach any previous socket before awaiting probeCodecs() so its close/error
      // cannot flash GATEWAY_UNAVAILABLE or reopen the connect dialog mid-switch.
      clearSessionMessages();
      if (wsRef.current) {
        const previous = wsRef.current;
        wsRef.current = null;
        previous.onopen = null;
        previous.onclose = null;
        previous.onerror = null;
        previous.onmessage = null;
        previous.close();
      }
      // Lock the target immediately, including while the codec probe is pending.
      phaseRef.current = 'connecting';
      setPhase('connecting');
      setStatusDetail('detailOpeningSocket');
      const rawSupport = await probeCodecs();
      if (generation !== connectGeneration.current) return;
      setCodecSupport(rawSupport);
      if (
        !rawSupport.vp8 &&
        !rawSupport.vp9 &&
        !rawSupport.h264 &&
        !rawSupport.h265 &&
        !rawSupport.av1
      ) {
        cancelAutoReconnect();
        phaseRef.current = 'error';
        setPhase('error');
        setSessionWarning({ code: 'CODEC_UNSUPPORTED', stage: 'codec', detail: '' });
        setStatusDetail('detailNoCodecs');
        setConnectDialog(true);
        return;
      }
      const savedDevicePrefs = devicesRef?.current.find(d => d.key === deviceKeyFor({
        mode: activeMode,
        peerId: targetPeerId,
        idServer: targetIdServer,
        serverKey: targetServerKey,
        host: targetHost,
        port: targetPortStr,
      }))?.prefs;
      const effectivePrefs = resolveEffectiveDisplayPrefs(displayPrefsRef.current, savedDevicePrefs);
      const preferredCodec = effectivePrefs.codec;
      const initialTrueColor = effectivePrefs.trueColor;
      const support = rawSupport;

      resetSessionPointer();
      resetDecoder(retry);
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
        setPan({ panX: 0, panY: 0 });
        setPeer(null);
        setResolutionOptions(null);
        setCursorShape(null);
        setCursorEmbedded(false);
        lastInputPointRef.current = null;
        placeCursor(sizeRef.current.width / 2, sizeRef.current.height / 2);
        setStats(EMPTY_STATS);
      }
      setPrivacyEnabled(false);
      setPrivacyPending(false);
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
      routeQuality.begin(routeTarget);
      const now = Date.now();
      const plan = routeQuality.plan(routeTarget,
        activeWebRtcMode === 'auto' && now < fallbackUntil.current ? 'off' : activeWebRtcMode, supportsRelayPreference, now);
      const sock = openSessionSocket(wsUrl(), activeMode, targetForceRelay, {
        directWssUrl: targetWssUrl,
        webRtcMode: plan.webRtcMode,
        preferTurn: plan.preferTurn,
        gatewayWebRtcEnabled: webRtcEnabled,
        gatewayTokenNeedsInput,
      });
      sock.binaryType = 'arraybuffer';
      wsRef.current = sock;
      let receivedSessionError = false;
      let fellBack = false;
      let reachedLive = false;
      let activeDisplay: number | undefined;
      let videoWidth = 0;
      let videoHeight = 0;
      let resizeAtFrame: number | undefined;

      sock.onopen = () => {
        if (wsRef.current !== sock) return;
        setStatusDetail('detailAuthenticating');
        const clientId = getClientId();
        const clientSeq = nextClientSeq();
        if (activeMode === 'id') {
          sock.send(
            JSON.stringify({
              type: 'connect',
              media: { cursorIds: true, audioBinary: true, delayEcho: true },
              mode: 'id',
              peerId: targetPeerId,
              idServer: targetIdServer,
              relayServer: targetRelayServer,
              key: targetServerKey,
              forceRelay: targetForceRelay,
              ...(plan.preferRelay && { preferRelay: true }),
              password: targetPassword,
              ...(targetGatewayToken ? { token: targetGatewayToken } : {}),
              clientId,
              clientSeq,
              codecs: support,
              quality: initialQuality,
              customQuality,
              lockAfterSessionEnd: displayPrefsRef.current.lockAfterSessionEnd,
              fps: initialFps,
              codec: preferredCodec,
              trueColor: initialTrueColor,
            }),
          );
        } else {
          sock.send(
            JSON.stringify({
              type: 'connect',
              media: { cursorIds: true, audioBinary: true, delayEcho: true },
              mode: 'direct',
              host: targetHost,
              port: Number(targetPortStr),
              password: targetPassword,
              ...(targetGatewayToken ? { token: targetGatewayToken } : {}),
              clientId,
              clientSeq,
              codecs: support,
              quality: initialQuality,
              customQuality,
              lockAfterSessionEnd: displayPrefsRef.current.lockAfterSessionEnd,
              fps: initialFps,
              codec: preferredCodec,
              trueColor: initialTrueColor,
            }),
          );
        }
      };

      const handleSessionMessage = createSessionMessageHandler({
        ...context,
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
          clearSessionMessages();
          sock.onmessage = null;
          sock.close();
          const wasLive = phaseRef.current === 'live';
          const retrying = phaseRef.current === 'connecting' && autoReconnectAttemptRef.current > 0;
          if ((wasLive || retrying) && RECONNECTABLE_STAGES.has(stage) && RECONNECTABLE_CODES.has(code)) {
            scheduleAutoReconnect(wasLive);
          } else {
            cancelAutoReconnect();
          }
        },
      });

      messageDisposer.current = () => {
        // A speculative route that could not connect must not trap retries.
        if (!reachedLive && (plan.preferTurn || plan.preferRelay || plan.webRtcMode !== activeWebRtcMode)) {
          routeQuality.reset();
        }
        handleSessionMessage.dispose();
      };

      sock.onmessage = (ev) => {
        if (wsRef.current !== sock) return;
        if (lastInboundAtRef) lastInboundAtRef.current = performance.now();
        if (ev.data instanceof ArrayBuffer) {
          // Ignore frames already in flight and hosts without capture subscription support.
          if (context.powerRef.current === 'paused') return;
          const audio = decodeAudioFrame(ev.data);
          if (audio) { context.audioRef.current?.push(audio); return; }
          const packet = decodeFrame(ev.data);
          if (!packet) {
            void recordIssue('logInvalidMessage', undefined, 'warning');
            return;
          }
          if (activeDisplay !== undefined && packet.display !== activeDisplay) return;
          // Keep filtering until a matching picture actually paints. A header
          // can reflect the new peer metadata before the bitstream does.
          if (resizeAtFrame !== undefined) {
            if (frameStatsRef.current.totalRendered !== resizeAtFrame) resizeAtFrame = undefined;
            else {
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
          // The Worker can detach the entire RDV1 buffer synchronously.
          const payloadBytes = packet.data.byteLength;
          ensureDecoder()?.push(packet, canvasRef.current, ev.data);
          noteFrame(
            packet.codecName,
            packet.width,
            packet.height,
            payloadBytes,
            packet.gatewayUnixMs,
          );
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

        if (msg.type === 'audioFrame' && context.powerRef.current === 'paused') return;
        if (msg.type === 'display' || msg.type === 'peer') {
          const next = msg.type === 'display' ? msg.display : msg.currentDisplay;
          const size = msg.type === 'display' ? msg : msg.displays[next];
          const switched = activeDisplay !== undefined && next !== activeDisplay;
          const resized = size && size.width > 0 && size.height > 0 && videoWidth > 0 &&
            (size.width !== videoWidth || size.height !== videoHeight);
          if (switched || resized) {
            resizeAtFrame = switched ? undefined : frameStatsRef.current.totalRendered;
            videoWidth = switched ? 0 : size.width;
            videoHeight = switched ? 0 : size.height;
            resetSessionPointer();
            resetDecoder(true);
          }
          activeDisplay = next;
        }
        if (msg.type === 'webrtcFallback') fellBack = true;
        if (msg.type === 'status' && msg.state === 'live' && fellBack) {
          fallbackUntil.current = Date.now() + FALLBACK_REUSE_MS;
          fellBack = false;
        }
        if (msg.type === 'status' && msg.state === 'live' && phaseRef.current !== 'live') {
          reachedLive = true;
          markSessionLive();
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
    },
    [
      rememberDevicePassword,
      handleClearSavedPassword,
      gatewayTokenNeedsInput,
      webRtcEnabled,
      supportsRelayPreference,
      routeQuality,
      directWssProfiles,
      devicesRef,
      ensureDecoder,
      resetDecoder,
      displayPrefsRef,
      setViewMode,
      setZoom,
      setPan,
      onZoomReset,
      onSessionReset,
      noteFrame,
      placeCursor,
      resetDiagnostics,
      resetSessionKeyboard,
      resetSessionPointer,
      clearSessionTip,
      setStatusDetail,
      cancelAutoReconnect,
      scheduleAutoReconnect,
      failSocket,
      markSessionLive,
    ],
  );

  connectRetryRef.current = (req) => {
    void connectSession(req, true);
  };

  if (onSilentDisconnectRef) {
    onSilentDisconnectRef.current = (deadSock) => {
      if (phaseRef.current !== 'live' || restartStateRef.current) return;
      failSocket(deadSock);
    };
  }

  useEffect(() => {
    if (!restartState) {
      if ((phase === 'idle' || phase === 'error') && !autoReconnect && autoReconnectAttemptRef.current === 0) {
        reconnectRequest.current = null;
      }
      return;
    }
    if (restartState === 'requested' && phase !== 'live') {
      setRestartState('waiting');
      return;
    }
    if (restartState === 'waiting' && (phase === 'idle' || phase === 'error')) {
      const timer = window.setTimeout(() => {
        if (reconnectRequest.current && Date.now() < restartDeadline.current) {
          connectRetryRef.current(reconnectRequest.current);
        }
      }, 5000);
      return () => window.clearTimeout(timer);
    }
  }, [restartState, phase, autoReconnect]);

  useEffect(() => {
    if (!restartState) return;
    const timer = window.setTimeout(() => {
      setRestartState(null);
      setStatusDetail(restartState === 'requested' ? 'restartFailed' : 'retryEnded');
      if (restartState === 'requested') {
        setSessionWarning('restartFailed');
        setMobilePanel('actions');
        setMenuOpen(true);
      }
    }, restartState === 'requested' ? 45000 : Math.max(0, restartDeadline.current - Date.now()));
    return () => window.clearTimeout(timer);
  }, [restartState, setStatusDetail, setSessionWarning]);

  const requestRestart = () => {
    if (displayPrefsRef.current.viewOnly || restartState || !peer?.restartAllowed || wsRef.current?.readyState !== WebSocket.OPEN) return;
    restartDeadline.current = Date.now() + 180000;
    setRestartState('requested');
    setMenuOpen(false);
    send({ type: 'restart' });
  };

  // Disconnect cleanly and return to idle state

  const disconnect = useCallback(() => {
    clearSessionMessages();
    onZoomReset?.();
    onSessionReset?.();
    connectGeneration.current++;
    clearSessionTip();
    cancelAutoReconnect();
    reconnectRequest.current = null;
    setRestartState(null);
    resetSessionPointer();
    // Native WebRTC can close synchronously while processing disconnect.
    if (wsRef.current) {
      wsRef.current.onopen = null;
      wsRef.current.onclose = null;
      wsRef.current.onerror = null;
      wsRef.current.onmessage = null;
    }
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
  }, [cancelAutoReconnect, resetDecoder, clearSessionTip, resetSessionPointer, resetDiagnostics, onZoomReset, onSessionReset, send, setStatusDetail]);

  const handleDismissError = useCallback(() => {
    cancelAutoReconnect();
    clearRenderedFrame();
    reconnectRequest.current = null;
    setSessionWarning(null);
    if (phaseRef.current === 'error') {
      setPhase('idle');
      setStatusDetail('detailIdle');
    }
  }, [cancelAutoReconnect, clearRenderedFrame, setStatusDetail]);

  function rejectGatewayToken() {
    setAuthRequired(true);
    setGatewayAuthenticated(false);
    context.setGatewayTokenRejected(true);
  }

  const fileConnectionForCurrentDesktop = (): OpenFileConnection | null => {
    const target = reconnectRequest.current;
    const desktop = wsRef.current;
    if (phaseRef.current !== 'live' || !target?.mode || desktop?.readyState !== WebSocket.OPEN) {
      return null;
    }
    return retry => ({
      ...openFileSocket(target, {
        webRtcMode: webRtcMode === 'auto' && Date.now() < fallbackUntil.current ? 'off' : webRtcMode,
        gatewayWebRtcEnabled: webRtcEnabled,
        routeQuality: retry ? undefined : routeQuality,
        supportsRelayPreference,
        gatewayTokenNeedsInput,
      }),
      desktopPeer: peer ?? undefined,
      onGatewayTokenRejected: rejectGatewayToken,
    });
  };

  // Use the authenticated target, independent of editable preferences.
  const current = reconnectRequest.current;
  const liveTarget: ConnectionTarget | undefined = current?.mode && {
    mode: current.mode, peerId: current.peerId, idServer: current.idServer,
    serverKey: current.serverKey, host: current.host, port: current.port,
    relayServer: current.relayServer, forceRelay: current.forceRelay,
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
    requestRestart,
    handleDismissError,
    codecSupport,
    autoReconnect,
    autoReconnectAttempt,
    autoReconnectMaxAttempts,
    reconnectingSession,
    cancelAutoReconnect: disconnect,
    retryAutoReconnectNow,
    gatewayHealth,
    routeQuality,
    fileConnectionForCurrentDesktop,
    rejectGatewayToken,
  };
}
