import { recordIssue } from './errorLog';
import { CursorImages } from './cursorImages';
import { asAppError, normalizeCredentialError, readErrorPayload, type ErrorPayload, type RejectedCredential } from '../../shared/errors';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { SessionStats } from './sessionStats';
import type { ConnectionMode, ConnectionPhase, ConnectRequest } from '../types';
import { recordAuthenticatedDevice } from './deviceAuth';
import type { ConnectionTarget, SavedDevice } from './devices';
import type { DisplayPrefs } from './displayPrefs';
import { computeDiagnosticsSummary, recordPongReceived, resetQualityWindow, PING_TIMEOUT_MS, type DiagnosticsState, type DiagnosticsSummary } from './diagnostics';
import type { SessionWarning } from './errors';
import type { I18nKey } from './i18n';
import type { Point, ViewMode, ViewPan } from './mapping';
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
  isDesktopPaused: () => boolean;
  sizeRef: RefObject<{ width: number; height: number }>;
  hasPaintedLayout?: () => boolean;
  displayPrefsRef: RefObject<DisplayPrefs>;
  cursorRef: RefObject<Point>;
  cursorElRef: RefObject<HTMLDivElement | null>;
  localCursorActiveUntilRef?: RefObject<number>;
  isMousePanelDragging?: () => boolean;
  audioRef: RefObject<Pick<RemoteAudio, 'configure' | 'push'> | null>;
  diagStateRef: RefObject<DiagnosticsState>;
  restart: {
    clear: () => void;
    onResult: (sent: boolean) => void;
  };
  setGatewayTokenRejected: Setter<boolean>;
  setGatewayAuthenticated: (authenticated: boolean) => void;
  setPhase: (phase: ConnectionPhase) => void;
  setConnectDialog: Setter<boolean>;
  setMenuOpen: Setter<boolean>;
  setAuthRequired: Setter<boolean>;
  setPeer: Setter<PeerMessage | null>;
  onKeyboardPermission?: (allowed: boolean) => void;
  setDisplay: Setter<number>;
  setCursorEmbedded: Setter<boolean>;
  setStats: Setter<SessionStats>;
  setDevices: Setter<SavedDevice[]>;
  privacy: {
    onPermission: (allowed: boolean) => void;
    onResult: (result: { enabled?: boolean; failed: boolean }) => void;
  };
  setSessionWarning: (warning: SessionWarning) => void;
  setViewMode: Setter<ViewMode>;
  setZoom: Setter<number>;
  setPan: Setter<ViewPan>;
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
  placeCursor: (x: number, y: number, options?: { follow: boolean }) => void;
  showSessionTip: (key: I18nKey, error?: boolean) => void;
  stopAudio: () => void;
  send: (message: ClientMessage) => void;
  clipboard: { receive: (text: string) => void; permission: (allowed: boolean) => void };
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
    reconnectRequest,
    phaseRef,
    sizeRef,
    displayPrefsRef,
    cursorRef,
    cursorElRef,
    audioRef,
    diagStateRef,
    restart,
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
    privacy,
    setSessionWarning,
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
  } = context.connection;
  const authEffects = {
    setDevices,
    setGatewayAuthenticated,
    rememberDevicePassword,
    clearSavedPassword: handleClearSavedPassword,
    onPeerSaved: context.onPeerSaved,
  };
  let pendingRemember = context.connection.shouldRemember;
  let path: Pick<PeerMessage, 'route' | 'gatewayFamily' | 'gatewayTransport'> = {};
  let keyboardAllowed: boolean | undefined;
  let clipboardAllowed: boolean | undefined;
  function updateKeyboardPermission(value: boolean | undefined) {
    if (typeof value !== 'boolean' || value === keyboardAllowed) return;
    keyboardAllowed = value;
    context.onKeyboardPermission?.(value);
  }
  const cursorImages = new CursorImages(id => send({ type: 'cursorRequest', id }));
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cursorImages.clear();
    setCursorShape(null);
  };
  let sessionDisplays: PeerMessage['displays'] = [];
  // Peer metadata and login can arrive in either order. The idle controller
  // restores the preference when capture resumes.
  function syncFollowWindow() {
    if (phaseRef.current !== 'live' || sessionDisplays.length < 2 || context.isDesktopPaused()) return;
    try {
      send({ type: 'followWindow', enabled: displayPrefsRef.current.followWindow });
    } catch (error) {
      void recordIssue('logConnection', error, 'warning');
    }
  }
  let activeDisplay: number | undefined;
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
    const changed = index !== (activeDisplay ?? 0) || width !== sizeRef.current.width || height !== sizeRef.current.height;
    const moved = x !== cursorDisplayOrigin.x || y !== cursorDisplayOrigin.y;
    activeDisplay = index;
    cursorDisplayOrigin = { x, y };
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
      // Initial placement is not a cursor move. The view may still use the old frame size.
      placeCursor(width / 2, height / 2, { follow: false });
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

  const applyError = (raw: ErrorPayload, structured: boolean): { failure: ErrorPayload; rejected: RejectedCredential } => {
    const normalized = normalizeCredentialError(raw, {
      phase: phaseRef.current,
      structured,
      directWss: Boolean(targetWssUrl),
    });
    if (normalized.rejected === 'password') {
      handleClearSavedPassword(targetDeviceKey, targetPassword);
    } else if (normalized.rejected === 'gatewayToken') {
      setAuthRequired(true);
      setGatewayAuthenticated(false);
      setGatewayTokenRejected(true);
    }
    if (normalized.rejected !== null) restart.clear();
    return normalized;
  };

  const handlers: MessageHandlers = {
    hello() {},
    mediaAnswer() {},
    mediaIce() {},
    mediaTransport() {},
    webrtcFallback(msg) {
      const tip = msg.route === 'wss-relay' ? 'webRtcWssFallback' : 'webRtcFallback';
      void recordIssue(tip, readErrorPayload(msg) ?? asAppError(msg.reason, 'transport'), 'warning');
      showSessionTip(tip);
    },
    status(msg) {
      if (msg.state === 'live') {
        const enteringLive = phaseRef.current !== 'live';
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
        restart.clear();
        recordAuthenticatedDevice(
          {
            target,
            directWssUrl: targetWssUrl,
            password: targetPassword,
            passwordKey: targetDeviceKey,
            remember: pendingRemember,
          },
          authEffects,
        );
        phaseRef.current = 'live';
        setPhase('live');
        setConnectDialog(false);
        setMenuOpen(false);
        setStatusDetail(
          msg.detail === 'encrypted' ? 'detailEncryptedSession' : 'linkPlain',
        );
        pendingRemember = undefined;
        focusDesktopCapture();
        if (enteringLive) syncFollowWindow();
      } else if (msg.state === 'connecting') {
        phaseRef.current = 'connecting';
        setPhase('connecting');
        setStatusDetail('detailDialingHost');
      } else if (msg.state === 'error') {
        const payload = readErrorPayload(msg);
        const { failure, rejected } = applyError(payload ?? asAppError(msg.detail), Boolean(payload));
        onSessionError(failure);
        phaseRef.current = 'error';
        setPhase('error');
        setConnectDialog(true);
        setMenuOpen(false);
        if (rejected === 'gatewayToken') {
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
      const hadMultipleDisplays = sessionDisplays.length > 1;
      sessionDisplays = msg.displays;
      if (!hadMultipleDisplays) syncFollowWindow();
      // A monitor-only update can omit the whole path. An explicit route is a
      // new snapshot: TCP gateways omit the transport and must clear old KCP.
      path = {
        ...(msg.route ? { route: msg.route } : path),
        ...(msg.gatewayFamily && { gatewayFamily: msg.gatewayFamily }),
        ...(msg.gatewayTransport && { gatewayTransport: msg.gatewayTransport }),
      };
      // Legacy peers can omit this flag; a refresh must not undo an explicit denial.
      if (typeof msg.clipboardAllowed === 'boolean') clipboardAllowed = msg.clipboardAllowed;
      clipboard.permission(clipboardAllowed !== false);
      updateKeyboardPermission(msg.keyboardAllowed);
      setPeer({ ...msg, ...path, ...(keyboardAllowed !== undefined && { keyboardAllowed }),
        ...(clipboardAllowed !== undefined && { clipboardAllowed }) });
      const display = msg.displays.find(d => d.index === msg.currentDisplay);
      // A name or resolution refresh repeats the current screen while a switch is pending.
      // Keep its geometry, but only report the first snapshot and actual screen changes.
      const switched = msg.currentDisplay !== activeDisplay;
      if (switched) setDisplay(msg.currentDisplay);
      if (display || !hasDisplaySize || switched) {
        updateDisplay(msg.currentDisplay, display ?? msg.displays[0]);
      }
      recordAuthenticatedDevice(
        {
          target: activeMode === 'id'
            ? {
                mode: 'id',
                peerId: targetPeerId,
                idServer: targetIdServer,
                relayServer: targetRelayServer,
                serverKey: targetServerKey,
                forceRelay: targetForceRelay,
              }
            : {
                mode: 'direct',
                host: targetHost,
                port: targetPortStr,
              },
          peer: msg,
          authenticated: false,
        },
        authEffects,
      );
    },
    fileWindow() {},
    fileEvent() {}, // File events are consumed on the dedicated file connection.
    fileApprovalPending() {},
    permissions(msg) {
      updateKeyboardPermission(msg.keyboardAllowed);
      clipboardAllowed = msg.clipboardAllowed;
      clipboard.permission(clipboardAllowed);
      setPeer(previous => previous ? { ...previous, privacyAllowed: msg.privacyAllowed, clipboardAllowed: msg.clipboardAllowed,
        ...(keyboardAllowed !== undefined && { keyboardAllowed }),
        fileTransferAllowed: msg.fileTransferAllowed ?? previous.fileTransferAllowed } : previous);
      privacy.onPermission(msg.privacyAllowed);
    },
    privacyResult(msg) {
      privacy.onResult(msg);
    },
    restartPermission(msg) {
      setPeer(previous => previous ? { ...previous, restartAllowed: msg.allowed } : previous);
    },
    restartResult(msg) {
      restart.onResult(msg.sent);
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
      // An explicit reply can reject a switch by reaffirming the current screen.
      setDisplay(msg.display);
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
      if (!displayPrefsRef.current.clipboardSyncEnabled || clipboardAllowed === false || typeof msg.text !== 'string') return;
      // A legacy image may carry an empty text fallback. Only plain text can clear the clipboard.
      if (!msg.text && 'image' in msg) return;
      clipboard.receive(msg.text);
    },
    rtt(msg) {
      const route = msg.route;
      const currentRoute = path.route;
      if ((route === 'webrtc-direct' || route === 'webrtc-relay') && route !== currentRoute &&
          (currentRoute === 'webrtc' || currentRoute === 'webrtc-direct' || currentRoute === 'webrtc-relay')) {
        path = { route };
        // Pongs still in flight belong to the previous ICE pair.
        diagStateRef.current = resetQualityWindow(diagStateRef.current);
        setDiagSummary(computeDiagnosticsSummary(diagStateRef.current, performance.now()));
        setPeer(previous => previous ? { ...previous, route } : previous);
      }
      setRtt(msg.ms, msg.pacingMs ?? msg.ms);
    },
    videoStats(msg) {
      setGatewayVideo(msg.gatewayVideo);
    },
    targetBitrate({ bps }) {
      const targetBitrate = bps !== null && Number.isSafeInteger(bps) && bps > 0 ? bps : undefined;
      setStats(prev => ({ ...prev, targetBitrate }));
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
      const payload = readErrorPayload(msg);
      const rawFailure = payload ?? asAppError(msg.message);
      if (phaseRef.current === 'connecting') {
        const { failure } = applyError(rawFailure, Boolean(payload));
        setSessionWarning(failure);
        setStatusDetail(null, failure);
        onSessionError(failure);
        phaseRef.current = 'error';
        setPhase('error');
        setConnectDialog(true);
      } else {
        const { failure } = normalizeCredentialError(rawFailure, {
          phase: phaseRef.current,
          structured: Boolean(payload),
          directWss: Boolean(targetWssUrl),
        });
        setSessionWarning(failure);
        setStatusDetail(null, failure);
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
  return Object.assign(handle, { dispose, getRoute: () => path.route });
}
