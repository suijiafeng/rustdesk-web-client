import { recordIssue } from './errorLog';
import { CursorImages } from './cursorImages';
import { asAppError, readErrorPayload, type ErrorPayload } from '../../shared/errors';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { MobilePanel } from '../components/MobileSessionPanel';
import type { SessionStats } from './sessionStats';
import type { ConnectionMode, ConnectionPhase, ConnectRequest } from '../types';
import { deviceKeyFor, upsertRecentDevice, type ConnectionTarget, type SavedDevice } from './devices';
import type { DisplayPrefs } from './displayPrefs';
import { computeDiagnosticsSummary, createDiagnosticsState, recordPongReceived, PING_TIMEOUT_MS, type DiagnosticsState, type DiagnosticsSummary } from './diagnostics';
import type { SessionWarning } from './errors';
import type { I18nKey } from './i18n';
import type { Point, ViewMode } from './mapping';
import type { ClientMessage, DisplayInfo, PeerMessage, ServerMessage } from './protocol';
import type { RemoteAudio } from './remoteAudio';

type Setter<T> = Dispatch<SetStateAction<T>>;

export interface SessionMessageConnection {
  activeMode: ConnectionMode;
  targetPeerId: string;
  targetIdServer: string;
  targetRelayServer: string;
  targetServerKey: string;
  targetForceRelay: boolean;
  targetHost: string;
  targetPortStr: string;
  targetPassword: string;
  shouldRemember: boolean | undefined;
  targetGatewayToken?: string;
  targetDeviceKey: string;
  targetWssUrl?: string;
  req: ConnectRequest | undefined;
}

export interface SessionMessageContext {
  peerId: string;
  idServer: string;
  relayServer: string;
  serverKey: string;
  forceRelay: boolean;
  host: string;
  port: string;
  reconnectRequest: RefObject<ConnectRequest | null>;
  phaseRef: RefObject<ConnectionPhase>;
  sizeRef: RefObject<{ width: number; height: number }>;
  hasPaintedLayout?: () => boolean;
  displayPrefsRef: RefObject<DisplayPrefs>;
  cursorRef: RefObject<Point>;
  cursorElRef: RefObject<HTMLDivElement | null>;
  localCursorActiveUntilRef?: RefObject<number>;
  isMousePanelDragging?: () => boolean;
  audioRef: RefObject<Pick<RemoteAudio, 'configure' | 'push'> | null>;
  diagStateRef: RefObject<DiagnosticsState>;
  setRestartState: Setter<'requested' | 'waiting' | null>;
  setGatewayTokenRejected: Setter<boolean>;
  setGatewayAuthenticated: Setter<boolean>;
  setPhase: Setter<ConnectionPhase>;
  setConnectDialog: Setter<boolean>;
  setMenuOpen: Setter<boolean>;
  setAuthRequired: Setter<boolean>;
  setPeer: Setter<PeerMessage | null>;
  setDisplay: Setter<number>;
  setCursorEmbedded: Setter<boolean>;
  setStats: Setter<SessionStats>;
  setDevices: Setter<SavedDevice[]>;
  setPrivacyPending: Setter<boolean>;
  setPrivacyEnabled: Setter<boolean>;
  setSessionWarning: Setter<SessionWarning | null>;
  setMobilePanel: Setter<MobilePanel>;
  setViewMode: Setter<ViewMode>;
  setZoom: Setter<number>;
  setPan: Setter<{ panX: number; panY: number }>;
  onZoomReset?: () => void;
  onPeerSaved?: (deviceKey: string) => void;
  setResolutionOptions: Setter<Extract<ServerMessage, { type: 'resolutions' }> | null>;
  setCursorShape: Setter<{ pixels: ImageData; hotX: number; hotY: number } | null>;
  setRtt: (ms: number, pacingMs?: number) => void;
  setGatewayVideo: Setter<Extract<ServerMessage, { type: 'pong' }>['gatewayVideo']>;
  setDiagSummary: Setter<DiagnosticsSummary>;
  setStatusDetail: (key: I18nKey | null, error?: ErrorPayload) => void;
  rememberDevicePassword: (key: string, password: string) => void;
  handleClearSavedPassword: (key: string, rejectedPassword?: string) => void;
  focusDesktopCapture: () => void;
  placeCursor: (x: number, y: number) => void;
  showSessionTip: (key: I18nKey, error?: boolean) => void;
  stopAudio: () => void;
  send: (message: ClientMessage) => void;
  clipboard: { receive: (text: string) => void };
  connection: SessionMessageConnection;
  onDesktopAuthenticated?: (target: ConnectionTarget) => void;
  onSessionError: (failure: ErrorPayload) => void;
}

type MessageHandlers = {
  [Type in ServerMessage['type']]: (message: Extract<ServerMessage, { type: Type }>) => void;
};

/** Create one dispatcher per socket; display and cursor origins belong to that session. */
export function createSessionMessageHandler(context: SessionMessageContext) {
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
    cursorRef,
    cursorElRef,
    audioRef,
    diagStateRef,
    setRestartState,
    setGatewayTokenRejected,
    setGatewayAuthenticated,
    setPhase,
    setConnectDialog,
    setMenuOpen,
    setAuthRequired,
    setPeer,
    setDisplay,
    setCursorEmbedded,
    setStats,
    setDevices,
    setPrivacyPending,
    setPrivacyEnabled,
    setSessionWarning,
    setMobilePanel,
    setViewMode,
    setZoom,
    setPan,
    setResolutionOptions,
    setCursorShape,
    setRtt,
    setGatewayVideo,
    setDiagSummary,
    setStatusDetail,
    rememberDevicePassword,
    handleClearSavedPassword,
    focusDesktopCapture,
    placeCursor,
    showSessionTip,
    stopAudio,
    send,
    clipboard,
    onSessionError,
  } = context;
  const {
    activeMode,
    targetPeerId,
    targetIdServer,
    targetRelayServer,
    targetServerKey,
    targetForceRelay,
    targetHost,
    targetPortStr,
    targetPassword,
    targetGatewayToken,
    targetDeviceKey,
    targetWssUrl,
    req,
  } = context.connection;
  let pendingRemember = context.connection.shouldRemember;
  let currentRoute: PeerMessage['route'];
  const cursorImages = new CursorImages(id => send({ type: 'cursorRequest', id }));
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cursorImages.clear();
    setCursorShape(null);
  };
  let sessionDisplays: PeerMessage['displays'] = [];
  let activeDisplay = 0;
  let cursorDisplayOrigin = { x: 0, y: 0 };
  let hasDisplaySize = false;
  let hiddenCursor: Point | null = null;

  function localPosition(point: Point) {
    const x = point.x - cursorDisplayOrigin.x;
    const y = point.y - cursorDisplayOrigin.y;
    const { width, height } = sizeRef.current;
    return x >= 0 && x < width && y >= 0 && y < height ? { x, y } : null;
  }

  function updateDisplay(index: number, display?: Partial<DisplayInfo>) {
    const { x = 0, y = 0, width = 0, height = 0 } = display ?? {};
    const changed = index !== activeDisplay || width !== sizeRef.current.width || height !== sizeRef.current.height;
    const moved = x !== cursorDisplayOrigin.x || y !== cursorDisplayOrigin.y;
    activeDisplay = index;
    cursorDisplayOrigin = { x, y };
    setDisplay(index);
    setCursorEmbedded(Boolean(display?.cursorEmbedded));
    if (!(width > 0 && height > 0)) return false;
    // Once video exists, only a real paint may change its coordinate space.
    if (!context.hasPaintedLayout?.()) {
      sizeRef.current = { width, height };
      setStats(prev => ({ ...prev, width, height }));
    }

    // A peer refresh can arrive mid-drag. Center only on the first display.
    if (!hasDisplaySize) {
      hasDisplaySize = true;
      placeCursor(width / 2, height / 2);
    } else if (changed || moved) {
      // The host can report a position on another monitor before switching to it.
      // Local movement already made the cursor visible and takes precedence.
      const hidden = cursorElRef.current?.style.visibility === 'hidden';
      const restored = hidden && hiddenCursor ? localPosition(hiddenCursor) : null;
      const point = restored ?? cursorRef.current;
      if (hidden || point.x > width - 1 || point.y > height - 1) {
        placeCursor(Math.min(point.x, width - 1), Math.min(point.y, height - 1));
      }
      hiddenCursor = null;
    }
    return changed;
  }

  const handleRejectedCredentials = ({ code }: ErrorPayload) => {
    if (code === 'PASSWORD_INVALID' || code === 'PASSWORD_REQUIRED') {
      handleClearSavedPassword(targetDeviceKey, targetPassword);
    } else if (code === 'GATEWAY_TOKEN_INVALID') {
      setAuthRequired(true);
      setGatewayAuthenticated(false);
      setGatewayTokenRejected(true);
    } else if (code !== 'TWO_FACTOR_REQUIRED') return;
    setRestartState(null);
  };

  const handlers: MessageHandlers = {
    hello() {},
    webrtcFallback(msg) {
      const tip = msg.route === 'wss-relay' ? 'webRtcWssFallback' : 'webRtcFallback';
      void recordIssue(tip, readErrorPayload(msg) ?? asAppError(msg.reason, 'transport'), 'warning');
      showSessionTip(tip);
    },
    status(msg) {
      if (msg.state === 'live') {
        const target = {
          mode: activeMode, peerId: targetPeerId, idServer: targetIdServer, relayServer: targetRelayServer,
          serverKey: targetServerKey, forceRelay: targetForceRelay, host: targetHost, port: targetPortStr,
        };
        // A pending, rejected or cancelled history login must not change the default server.
        context.onDesktopAuthenticated?.(target);
        reconnectRequest.current = {
          ...target,
          directWssUrl: targetWssUrl, password: targetPassword, gatewayToken: targetGatewayToken,
        };
        setRestartState(null);
        if (!targetWssUrl) {
          setGatewayTokenRejected(false);
          setGatewayAuthenticated(true);
        }
        phaseRef.current = 'live';
        setPhase('live');
        setConnectDialog(false);
        setMenuOpen(false);
        setStatusDetail(
          msg.detail === 'encrypted' ? 'detailEncryptedSession' : 'linkPlain',
        );
        if (pendingRemember && targetPassword) {
          rememberDevicePassword(targetDeviceKey, targetPassword);
        } else if (pendingRemember === false) {
          handleClearSavedPassword(targetDeviceKey);
        }
        pendingRemember = undefined;
        focusDesktopCapture();
      } else if (msg.state === 'connecting') {
        phaseRef.current = 'connecting';
        setPhase('connecting');
        setStatusDetail('detailDialingHost');
      } else if (msg.state === 'error') {
        const payload = readErrorPayload(msg);
        const failure = payload ?? asAppError(msg.detail);
        handleRejectedCredentials(failure);
        onSessionError(failure);
        phaseRef.current = 'error';
        setPhase('error');
        setConnectDialog(true);
        setMenuOpen(false);
        if (failure.code === 'GATEWAY_TOKEN_INVALID') {
          setStatusDetail('detailTokenError', failure);
        } else if (msg.detail || payload) {
          setStatusDetail(null, failure);
        } else {
          setStatusDetail('detailHostRejected');
        }
      } else if (msg.state === 'closed') {
        phaseRef.current = 'idle';
        setPhase('idle');
        setStatusDetail('detailDisconnected');
      }
    },
    peer(msg) {
      sessionDisplays = msg.displays;
      currentRoute = msg.route;
      setPeer(msg);
      updateDisplay(msg.currentDisplay, msg.displays[msg.currentDisplay] ?? msg.displays[0]);
      const peerDevice = activeMode === 'id'
        ? {
            mode: 'id' as const,
            peerId: targetPeerId,
            idServer: targetIdServer,
            relayServer: targetRelayServer,
            serverKey: targetServerKey,
            forceRelay: targetForceRelay,
            hostname: msg.hostname || '',
            platform: msg.platform || '',
          }
        : {
            mode: 'direct' as const,
            host: targetHost,
            port: targetPortStr,
            hostname: msg.hostname || '',
            platform: msg.platform || '',
          };
      setDevices((prev) => upsertRecentDevice(prev, peerDevice, Date.now()));
      context.onPeerSaved?.(deviceKeyFor(peerDevice));
    },
    fileWindow() {},
    fileEvent() {}, // File events are consumed on the dedicated file connection.
    fileApprovalPending() {},
    permissions(msg) {
      setPeer(previous => previous ? { ...previous, privacyAllowed: msg.privacyAllowed, clipboardAllowed: msg.clipboardAllowed,
        fileTransferAllowed: msg.fileTransferAllowed ?? previous.fileTransferAllowed } : previous);
      if (!msg.privacyAllowed) setPrivacyPending(false);
    },
    privacyResult(msg) {
      showSessionTip(msg.failed ? 'privacyFailed' : msg.enabled ? 'privacyOn' : 'privacyOff', msg.failed);
      if (typeof msg.enabled === 'boolean') setPrivacyEnabled(msg.enabled);
      setPrivacyPending(false);
    },
    restartPermission(msg) {
      setPeer(previous => previous ? { ...previous, restartAllowed: msg.allowed } : previous);
    },
    restartResult(msg) {
      if (!msg.sent) {
        setRestartState(null);
        void recordIssue('restartFailed');
        setSessionWarning('restartFailed');
        setMobilePanel('actions');
        setMenuOpen(true);
      }
    },
    audioDenied() {
      stopAudio();
      showSessionTip('audioDenied', true);
    },
    audioFormat(msg) {
      audioRef.current?.configure(msg.sampleRate, msg.channels);
    },
    audioFrame(msg) {
      audioRef.current?.push(msg.packet);
    },
    focusedDisplay(msg) {
      if (displayPrefsRef.current.followWindow && msg.display !== activeDisplay &&
          sessionDisplays.some(d => d.index === msg.display && d.online !== false)) {
        send({ type: 'switchDisplay', display: msg.display });
      }
    },
    display(msg) {
      // Hosts may repeat the current display when resuming an existing session.
      if (updateDisplay(msg.display, msg)) {
        context.onZoomReset?.();
        setViewMode('fit');
        setZoom(1);
        setPan({ panX: 0, panY: 0 });
      }
    },
    cursor(msg) {
      const suppressUntil = context.localCursorActiveUntilRef?.current ?? 0;
      // A held virtual button can span multiple swipes with pauses between them.
      if (context.isMousePanelDragging?.() || (suppressUntil > 0 && performance.now() < suppressUntil)) {
        return;
      }
      const point = localPosition(msg);
      if (point) {
        hiddenCursor = null;
        placeCursor(point.x, point.y);
      } else if (cursorElRef.current) {
        hiddenCursor = msg;
        cursorElRef.current.style.visibility = 'hidden';
      }
    },
    resolutions(msg) {
      setResolutionOptions(msg);
    },
    cursorShape(msg) {
      setCursorShape(cursorImages.receive(msg));
    },
    cursorId(msg) {
      setCursorShape(cursorImages.select(msg.id));
    },
    clipboard(msg) {
      if (displayPrefsRef.current.disableClipboard || typeof msg.text !== 'string') return;
      // A legacy image may carry an empty text fallback. Only plain text can clear the clipboard.
      if (!msg.text && 'image' in msg) return;
      clipboard.receive(msg.text);
    },
    rtt(msg) {
      const route = msg.route;
      if ((route === 'webrtc-direct' || route === 'webrtc-relay') && route !== currentRoute &&
          (currentRoute === 'webrtc' || currentRoute === 'webrtc-direct' || currentRoute === 'webrtc-relay')) {
        currentRoute = route;
        // Pongs still in flight belong to the previous ICE pair.
        diagStateRef.current = createDiagnosticsState();
        setDiagSummary(computeDiagnosticsSummary(diagStateRef.current, performance.now()));
        setPeer(previous => previous ? { ...previous, route } : previous);
      }
      setRtt(msg.ms, msg.pacingMs ?? msg.ms);
    },
    videoStats(msg) {
      setGatewayVideo(msg.gatewayVideo);
    },
    delayProbe(msg) {
      send({ type: 'delayAck', id: msg.id });
    },
    pong(msg) {
      const now = performance.now();
      const next = recordPongReceived(diagStateRef.current, msg.seq, now);
      if (next === diagStateRef.current) return;
      diagStateRef.current = next;
      setGatewayVideo(msg.gatewayVideo);
      setDiagSummary(computeDiagnosticsSummary(next, now, PING_TIMEOUT_MS));
    },
    error(msg) {
      const failure = readErrorPayload(msg) ?? asAppError(msg.message);
      setSessionWarning(failure);
      setStatusDetail(null, failure);
      if (phaseRef.current === 'connecting') {
        handleRejectedCredentials(failure);
        onSessionError(failure);
        phaseRef.current = 'error';
        setPhase('error');
        setConnectDialog(true);
      }
    },
  };

  const handle = (message: ServerMessage) => {
    if (disposed) return;
    // The discriminant selects the matching payload type from the exhaustive map.
    if (!Object.hasOwn(handlers, message.type)) return;
    const handler = handlers[message.type] as ((value: ServerMessage) => void) | undefined;
    handler?.(message);
    if (message.type === 'status' && (message.state === 'closed' || message.state === 'error')) dispose();
  };
  return Object.assign(handle, { dispose });
}
