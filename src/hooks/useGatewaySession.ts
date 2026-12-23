import { recordIssue } from '../lib/errorLog';
import { deviceKeyFor, type ConnectionTarget, type SavedDevice } from '../lib/devices';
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
import { getClientId, nextClientSeq } from '../lib/clientId';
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
    'gatewayAuthRevision' | 'setGatewayAuthenticated' | 'setGatewayTokenRejected' | 'setDevices' |
    'rememberDevicePassword' | 'handleClearSavedPassword'
  >;
  sessionPrefs: Pick<ReturnType<typeof useSessionDevicePrefs>,
    'cancelZoomSave' | 'clearSessionTouchFallback' | 'flushPendingTouchMode'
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
  restart: Pick<ReturnType<typeof useSessionRestart>, 'cancel' | 'onResult' | 'restartState' | 'restartStateRef'>;
  privacy: Pick<ReturnType<typeof useSessionPrivacy>, 'onPermission' | 'onResult' | 'reset'>;
  screenLocked: boolean;
  gatewayTokenNeedsInput: boolean;
  powerRef: RefObject<DesktopPower>;
  devicesRef: RefObject<SavedDevice[]>;
  phase: ConnectionPhase;
  peer: PeerMessage | null;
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

export function useGatewaySession(context: GatewaySessionContext) {
  const {
    phase, phaseRef, setPhase, peer, setPeer, liveTarget, reconnectRequest, connectRetryRef, connectGeneration,
    wsRef, powerRef, cursorRef, cursorElRef, lastInputPointRef, gatewayTokenNeedsInput, setAuthRequired, devicesRef,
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
    cancelZoomSave: onZoomReset, clearSessionTouchFallback: onSessionReset, flushPendingTouchMode: onPeerSaved,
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
  const connectFormRef = useRef({
    mode, peerId, idServer, relayServer, serverKey, forceRelay, host, port, webRtcMode,
  });
  connectFormRef.current = {
    mode, peerId, idServer, relayServer, serverKey, forceRelay, host, port, webRtcMode,
  };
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

  const messageDisposer = useRef<(() => void) | null>(null);
  const clearSessionMessages = useCallback(() => {
    messageDisposer.current?.();
    messageDisposer.current = null;
  }, []);
  useEffect(() => clearSessionMessages, [clearSessionMessages]);

  const directWss = mode === 'id' && Boolean(wssForServer(directWssProfiles, { idServer, serverKey }));
  const gatewayHealth = useGatewayHealth(setAuthRequired, setGatewayAuthenticated, gatewayAuthRevision, directWss);
  const { webRtcEnabled, supportsRelayPreference } = gatewayHealth;

  // Preload lazy WebRTC/WSS transport chunks when idle so tapping Connect avoids module download/parse stalls.
  useEffect(() => {
    if (context.screenLocked || typeof window === 'undefined') return;
    const needTransport = directWss || (webRtcEnabled && webRtcMode !== 'off');
    if (!needTransport) return;
    let cancelled = false;
    const preload = () => {
      if (cancelled) return;
      void import('../lib/webrtc/session').catch(() => {});
      void import('../../shared/control.ts').catch(() => {});
      if (directWss) {
        void import('../lib/directWss/signaling').catch(() => {});
        void import('../lib/directWss/relay').catch(() => {});
      } else {
        void import('../lib/webrtc/connect').catch(() => {});
      }
    };
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(preload, { timeout: 500 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback?.(idleId);
      };
    }
    const timer = window.setTimeout(preload, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [context.screenLocked, directWss, webRtcEnabled, webRtcMode]);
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
      resetPrivacy();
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
    [clearSessionMessages, phaseRef, resetPrivacy, scheduleAutoReconnect, setConnectDialog, setMenuOpen, setPhase, setStatusDetail, wsRef],
  );

  const connectSession = useCallback(
    async (req?: ConnectRequest, retry = false) => {
      const generation = ++connectGeneration.current;
      onZoomReset();
      clearSessionTip();
      if (!retry) {
        onSessionReset();
        setReleasedTarget(null);
        resetSessionKeyboard();
        clearRestart();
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
      resetPrivacy();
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
      const savedDevicePrefs = devicesRef.current.find(d => d.key === deviceKeyFor({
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
      prepareDecoder(retry);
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
      routeQuality.begin(routeTarget);
      const plan = routeQuality.plan(routeTarget, activeWebRtcMode, supportsRelayPreference, Date.now());
      const trackLogin = routeQuality.trackLogin(routeTarget);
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
      let reachedLive = false;
      let activeDisplay: number | undefined;
      let videoWidth = 0;
      let videoHeight = 0;
      let resize: { rendered: number; deadline: number } | undefined;
      const deliveryLag = createDeliveryClock();
      const sourceLag = createSourceClock();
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
        sendClockSyncProbe();
      };

      const handleSessionMessage = createSessionMessageHandler({
        peerId, idServer, relayServer, serverKey, forceRelay, host, port,
        reconnectRequest, phaseRef, sizeRef, hasPaintedLayout, displayPrefsRef,
        cursorRef, cursorElRef, localCursorActiveUntilRef, isMousePanelDragging, placeCursor,
        audioRef, stopAudio, diagStateRef, setRtt, setGatewayVideo, setDiagSummary,
        restart: { clear: clearRestart, onResult: onRestartResult },
        privacy: { onPermission: privacy.onPermission, onResult: privacy.onResult },
        setGatewayTokenRejected, setGatewayAuthenticated, setPhase, setConnectDialog, setMenuOpen,
        setAuthRequired, setPeer, setDisplay, setCursorEmbedded, setStats, setDevices,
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

      let gatewayMedia: GatewayMediaUpgrade | null = null;
      const videoSwitch = new GatewayVideoSwitch(source => {
        backlog = undefined;
        // Preserve an in-flight initial WS keyframe so WebRTC hot-upgrade does not prolong the first-frame black screen.
        if (source === 'ws' || hasPaintedLayout()) {
          resetSessionPointer();
          resetDecoder(true);
        }
        telemetryStore.setMediaTransport(source);
      });
      messageDisposer.current = () => {
        gatewayMedia?.close();
        gatewayMedia = null;
        telemetryStore.setMediaTransport(undefined);
        // A speculative route that could not connect must not trap retries.
        if (!reachedLive && (plan.preferTurn || plan.preferRelay || plan.webRtcMode !== activeWebRtcMode)) {
          routeQuality.resetMeasurements();
        }
        handleSessionMessage.dispose();
      };

      const handleBinaryMedia = (data: ArrayBuffer | Uint8Array, source: 'ws' | 'webrtc') => {
        if (wsRef.current !== sock) return;
        // Ignore frames already in flight and hosts without capture subscription support.
        if (powerRef.current === 'paused') return;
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
        // A delayed first key cannot establish its own zero-delay baseline.
        // If the clocks disagree, wait for the existing diagnostics probe to
        // calibrate them or a timely packet to establish the baseline.
        const suspectFirst = !clockEstablished && packet.gatewayUnixMs > 0 &&
          Date.now() - packet.gatewayUnixMs >= NETWORK_FRAME_LAG_MS;
        if (!suspectFirst && packet.gatewayUnixMs > 0) clockEstablished = true;
        const upstream = sourceLag(packet);
        const sentMs = packet.gatewayUnixMs - upstream;
        const lag = suspectFirst ? NETWORK_FRAME_LAG_MS : upstream + deliveryLag(packet.gatewayUnixMs, now);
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
        packet.paintByEpochMs = performance.timeOrigin + now + (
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
          noteFrame(packet.codecName, 0, 0, payloadBytes, sentMs);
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
        );
      };

      sock.onmessage = (ev) => {
        if (wsRef.current !== sock) return;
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
            if (gatewayMedia && !gatewayMedia.isClosed) {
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
        if (!reachedLive) trackLogin?.(msg);
        if (msg.type === 'status' && msg.state === 'live' && phaseRef.current !== 'live') {
          reachedLive = true;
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
      prepareDecoder,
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
      resetPrivacy,
      clearRestart,
      resetSessionKeyboard,
      resetSessionPointer,
      clearSessionTip,
      setSessionWarning,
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

  onSilentDisconnectRef.current = (deadSock) => {
    if (phaseRef.current !== 'live' || restartStateRef.current) return;
    failSocket(deadSock);
  };

  useEffect(() => {
    if (!restartState && (phase === 'idle' || phase === 'error') && !autoReconnect && autoReconnectAttemptRef.current === 0) {
      reconnectRequest.current = null;
    }
  }, [restartState, phase, autoReconnect, autoReconnectAttemptRef, reconnectRequest]);

  // Disconnect cleanly and return to idle state

  const disconnect = useCallback(() => {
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
  }, [cancelAutoReconnect, clearRestart, resetDecoder, clearSessionTip, resetPrivacy, resetSessionPointer, resetDiagnostics, onZoomReset, onSessionReset, send, setStatusDetail]);

  const handleDismissError = useCallback(() => {
    cancelAutoReconnect();
    clearRestart();
    clearRenderedFrame();
    reconnectRequest.current = null;
    setSessionWarning(null);
    if (phaseRef.current === 'error') {
      setPhase('idle');
      setStatusDetail('detailIdle');
    }
  }, [cancelAutoReconnect, clearRestart, clearRenderedFrame, setStatusDetail]);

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
        routeQuality,
        retry,
        supportsRelayPreference,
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
    gatewayHealth,
    routeQuality,
    fileConnectionForCurrentDesktop,
    rejectGatewayToken,
  };
}
