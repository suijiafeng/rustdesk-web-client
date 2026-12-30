import { AppError, errorPayload } from '../shared/errors.ts';
import type { RawData } from 'ws';
import { decodeFileBlockFrame } from '../shared/fileBlockFrame.ts';
import { authenticateGateway, DEFAULT_DIRECT_PORT } from './auth.ts';
import { logGatewayIssue } from './errorLog.ts';
import { parseConnectInput } from '../shared/connectMessage.ts';
import { isRemoteInput, sessionInputError } from '../shared/sessionInput.ts';
import {
  type ClientMessage,
  buildRefreshVideoMessage,
  hasAnyCodec,
  sanitizeClientId,
  sanitizeClientSeq,
  selectCodecs,
  toHostMessage,
} from '../shared/control.ts';
import {
  buildQualityControlMessage,
  buildResolutionControlMessage,
  handleAudioControl,
  sendPrivacyControl,
  sendRestartControl,
} from '../shared/hostSession.ts';
import { sendFileCommand } from '../shared/fileSession.ts';
import { FILE_APPROVAL_PENDING } from '../shared/fileApproval.ts';
import { encodeMessage } from '../shared/protos.ts';
import type { HostMessage } from '../shared/protoTypes.ts';
import { SEND_PRESSURE_BYTES } from './bytesCodec.ts';
import { GatewayMediaPeerSession } from './gatewayWebRtc.ts';
import { type ConnectedHost, connectDirect, connectViaId } from './rustdeskClient.ts';
import { buildSessionTargetKey } from './sessionRegistry.ts';
import type { GatewayConfig, SessionContext } from './sessionState.ts';

interface ClientMessageContext extends SessionContext {
  config: GatewayConfig;
  connectionSignal: AbortSignal;
  onFileActivity?: () => void;
  clearConnectDeadline: () => void;
  startHostPump: (conn: ConnectedHost) => Promise<void>;
}

type MessageByType = {
  [Type in ClientMessage['type']]: Extract<ClientMessage, { type: Type }>;
};

type MessageHandlers = {
  [Type in keyof MessageByType]: (message: MessageByType[Type]) => void | Promise<void>;
};

export function createClientMessageHandler(context: ClientMessageContext) {
  const { state, transport, videoBuffer, sendJson, cleanup, config, connectionSignal, clearConnectDeadline, startHostPump } = context;

  const failLiveSession = (error: unknown) => {
    if (state.phase !== 'live' || state.hostConn?.stream.remoteClosed) return;
    try {
      sendJson({ type: 'status', state: 'error', ...errorPayload(error) });
    } finally {
      cleanup(false);
    }
  };

  const forwardToHost = (hostMsg: HostMessage | null, refreshVideo = false) => {
    const activeHost = state.hostConn;
    if (hostMsg && activeHost) {
      void activeHost.stream.sendRaw(encodeMessage(hostMsg)).catch(failLiveSession);
      if (refreshVideo) {
        void activeHost.stream
          .sendRaw(encodeMessage(buildRefreshVideoMessage()))
          .catch(failLiveSession);
      }
    }
  };

  const forwardControl = (parsed: ClientMessage) => {
    forwardToHost(toHostMessage(parsed, state.sessionCodecs));
  };

  let deferredMouseMove: Extract<ClientMessage, { type: 'mouse' }> | null = null;
  let deferredMoveTimer: ReturnType<typeof setTimeout> | undefined;
  let privacyQueue: Promise<void> = Promise.resolve();
  const clearDeferredMouseMove = () => {
    deferredMouseMove = null;
    if (deferredMoveTimer !== undefined) {
      clearTimeout(deferredMoveTimer);
      deferredMoveTimer = undefined;
    }
  };
  state.clearDeferredMouseMove = clearDeferredMouseMove;
  const forwardAtCursor = (parsed: ClientMessage) => {
    if (deferredMouseMove) {
      forwardControl(deferredMouseMove);
      clearDeferredMouseMove();
    }
    forwardControl(parsed);
  };
  const scheduleDeferredMouseMove = () => {
    if (deferredMoveTimer !== undefined) return;
    deferredMoveTimer = setTimeout(() => {
      deferredMoveTimer = undefined;
      if (state.phase !== 'live' || !state.hostConn || state.hostConn.keyboardAllowed === false || !deferredMouseMove) {
        deferredMouseMove = null;
        return;
      }
      if (state.hostConn.stream.sendQueueBytes > SEND_PRESSURE_BYTES) {
        scheduleDeferredMouseMove();
        return;
      }
      const move = deferredMouseMove;
      deferredMouseMove = null;
      forwardControl(move);
    }, 50);
    deferredMoveTimer.unref?.();
  };

  const handlers: MessageHandlers = {
    ping: parsed => {
      sendJson({
        type: 'pong',
        seq: parsed.seq ?? 0,
        clientTs: parsed.clientTs ?? 0,
        serverTs: Date.now(),
        ...(state.phase === 'live' && {
          gatewayVideo: videoBuffer.reportStats(transport.getVideoQueuedBytes()),
          mediaVideoSeq: state.mediaPeer?.lastVideoSequence,
        }),
      });
    },
    disconnect: () => {
      clearDeferredMouseMove();
      cleanup(true);
    },
    connect: async request => {
      if (state.phase !== 'awaiting-connect') {
        sendJson({ type: 'error', message: 'already connected' });
        return;
      }

      clearConnectDeadline();
      let parsed: MessageByType['connect'] | null;
      try {
        authenticateGateway(config.token, request.token, config.admission, config.cookieAuthenticated);
        parsed = parseConnectInput(request);
        if (!parsed) {
          throw new AppError('INVALID_REQUEST', 'input', 'Invalid connection parameters.');
        }
      } catch (error) {
        sendJson({ type: 'status', state: 'error', ...errorPayload(error) });
        cleanup(false);
        return;
      }

      const codecs = selectCodecs(parsed.codecs);
      if (parsed.fileTransfer !== true && !hasAnyCodec(codecs)) {
        sendJson({
          type: 'status',
          state: 'error',
          ...errorPayload(new AppError('CODEC_UNSUPPORTED', 'codec', 'This browser cannot decode VP8, VP9, H.264, HEVC, or AV1.')),
        });
        cleanup(false);
        return;
      }
      state.sessionCodecs = codecs;
      state.fileBinary = parsed.fileTransfer === true && parsed.fileBinary === true;
      state.fileFlowControl = parsed.fileTransfer === true && parsed.fileFlowControl === true;
      state.cursorIds = parsed.media?.cursorIds === true;
      state.audioBinary = parsed.media?.audioBinary === true;
      state.delayEcho = parsed.fileTransfer !== true && parsed.media?.delayEcho === true;

      const clientId = sanitizeClientId(parsed.clientId);
      const clientSeq = sanitizeClientSeq(parsed.clientSeq);
      const directPort = parsed.port ?? DEFAULT_DIRECT_PORT;
      const targetKey = clientId
        ? buildSessionTargetKey({
            kind: parsed.fileTransfer === true ? 'file' : 'desktop',
            mode: parsed.mode,
            peerId: parsed.peerId,
            idServer: parsed.idServer,
            host: parsed.host,
            port: directPort,
          })
        : null;
      if (config.sessionRegistry && clientId && targetKey) {
        const release = config.sessionRegistry.claim(targetKey, clientId, () => {
          cleanup(false);
          transport.terminate();
        }, clientSeq);
        if (!release) {
          cleanup(false);
          return;
        }
        state.releaseSession = release;
      }

      state.phase = 'connecting';
      state.metrics = config.metrics?.startConnection(parsed.fileTransfer ? 'file' : 'desktop');
      sendJson({ type: 'status', state: 'connecting', detail: 'dialing the host' });

      try {
        const onFileApprovalPending = () => { if (state.phase === 'connecting') sendJson(FILE_APPROVAL_PENDING); };
        const conn =
          parsed.mode === 'id'
            ? await connectViaId(
                {
                  peerId: parsed.peerId ?? '',
                  onFileApprovalPending,
                  fileTransfer: parsed.fileTransfer === true,
                  password: parsed.password ?? '',
                  idServer: parsed.idServer ?? '',
                  relayServer: parsed.relayServer ?? '',
                  key: parsed.key ?? '',
                  forceRelay: parsed.forceRelay === true,
                  preferRelay: parsed.preferRelay === true,
                  clientId,
                  quality: parsed.quality,
                  customQuality: parsed.customQuality,
                  lockAfterSessionEnd: parsed.lockAfterSessionEnd === true,
                  fps: parsed.fps,
                  preferCodec: parsed.codec,
                  trueColor: parsed.trueColor === true,
                },
                codecs,
                connectionSignal,
              )
            : await connectDirect(
                {
                  host: parsed.host ?? '',
                  onFileApprovalPending,
                  port: directPort,
                  fileTransfer: parsed.fileTransfer === true,
                  password: parsed.password ?? '',
                  clientId,
                  quality: parsed.quality,
                  customQuality: parsed.customQuality,
                  lockAfterSessionEnd: parsed.lockAfterSessionEnd === true,
                  fps: parsed.fps,
                  preferCodec: parsed.codec,
                  trueColor: parsed.trueColor === true,
                },
                codecs,
                connectionSignal,
              );

        if ((state.phase as string) !== 'connecting') {
          conn.stream.close();
          return;
        }
        state.preferredCodec = parsed.codec;
        state.trueColor = parsed.trueColor === true;
        state.hostConn = conn;
        state.audioAllowed = conn.audioAllowed;
        state.phase = 'live';
        // The pump outlives this connect request. Initialization can fail before its read loop.
        void startHostPump(conn).catch(error => {
          if (state.phase !== 'live') return;
          logGatewayIssue('session.host_pump', error);
          failLiveSession(new AppError('SESSION_INTERRUPTED', 'session', 'Host session interrupted.'));
        });
      } catch (err) {
        if ((state.phase as string) !== 'closed') {
          sendJson({ type: 'status', state: 'error', ...errorPayload(err) });
          cleanup(false);
        }
      }
    },
    fileWindowAck: parsed => {
      const pending = state.fileWindow;
      if (pending && pending.seq === parsed.seq) {
        context.onFileActivity?.();
        pending.resume();
      }
    },
    fileCommand: async parsed => {
      const conn = state.hostConn;
      if (!conn) return;
      try {
        await sendFileCommand(conn, parsed, sendJson, context.onFileActivity);
      } catch (error) {
        failLiveSession(error);
      }
    },
    clipboard: parsed => {
      const conn = state.hostConn;
      if (!conn?.clipboardAllowed) return;
      forwardControl(parsed);
    },
    privacy: parsed => {
      privacyQueue = privacyQueue.then(() => {
        const conn = state.hostConn;
        if (!conn) return;
        return sendPrivacyControl(conn, state, parsed.enabled, sendJson);
      });
      return privacyQueue;
    },
    restart: async () => {
      const conn = state.hostConn;
      if (!conn) return;
      await sendRestartControl(conn, sendJson);
    },
    audio: parsed => {
      if (!handleAudioControl(state, parsed.enabled, sendJson)) return;
      forwardControl(parsed);
    },
    resolution: parsed => {
      const conn = state.hostConn;
      if (!conn) return;
      const hostMsg = buildResolutionControlMessage(conn, state, parsed.display, parsed.width, parsed.height, sendJson);
      if (hostMsg) forwardToHost(hostMsg);
    },
    quality: parsed => {
      const built = buildQualityControlMessage(state, parsed, sendJson);
      if (built) forwardToHost(built.hostMsg, built.refreshVideo);
    },
    cursorRequest: parsed => {
      if (state.cursorIds) {
        const message = state.cursorPublisher?.select(parsed.id, true);
        if (message) sendJson(message);
      }
    },
    delayAck: parsed => {
      if (!state.delayEcho || parsed.id === undefined) return;
      const pending = state.pendingDelayProbes;
      const probe = pending?.get(parsed.id);
      if (!probe) return;
      pending!.delete(parsed.id);
      forwardToHost({ test_delay: probe });
    },
    mouse: parsed => {
      if (parsed.action === 'move' && state.hostConn && state.hostConn.stream.sendQueueBytes > SEND_PRESSURE_BYTES) {
        deferredMouseMove = parsed;
        scheduleDeferredMouseMove();
        return;
      }
      // Only mouse moves and buttons already carry the absolute position.
      if (parsed.action === 'wheel') return forwardAtCursor(parsed);
      clearDeferredMouseMove();
      forwardControl(parsed);
    },
    key: forwardAtCursor,
    text: forwardAtCursor,
    followWindow: forwardControl,
    lockAfterSessionEnd: parsed => {
      forwardControl({ ...parsed, enabled: parsed.enabled || state.privacyLockArmed === true });
    },
    switchDisplay: forwardControl,
    captureDisplay: parsed => {
      const message = toHostMessage(parsed, state.sessionCodecs);
      if (message) videoBuffer.setCaptureActive(parsed.display !== null);
      forwardToHost(message);
    },
    keepAlive: forwardControl,
    refresh: parsed => {
      if (videoBuffer.shouldForwardRefresh(transport.getVideoQueuedBytes())) forwardControl(parsed);
    },
    mediaOffer: async parsed => {
      const mediaConfig = config.mediaWebRtc;
      if (!mediaConfig?.enabled || state.phase !== 'live' || !state.hostConn || state.hostConn.fileTransferSession) {
        return;
      }
      if (state.mediaPeer) return;
      const peer = new GatewayMediaPeerSession(
        mediaConfig,
        {
          sendAnswer: sdp => {
            if (state.phase === 'live') sendJson({ type: 'mediaAnswer', sdp });
          },
          sendCandidate: (candidate, mid) => {
            if (state.phase === 'live') sendJson({ type: 'mediaIce', candidate, mid });
          },
          onReady: channel => {
            if (state.phase !== 'live' || state.mediaPeer !== peer) {
              channel.close();
              return;
            }
            transport.attachMedia(channel);
          },
          onClosed: (reason, wasReady) => {
            if (state.mediaPeer === peer) {
              state.mediaPeer = undefined;
              if (!wasReady && state.phase === 'live') {
                sendJson({ type: 'mediaTransport', kind: 'ws', reason });
              }
            }
          },
          onDisconnected: reason => {
            transport.detachMedia(reason);
          },
        },
        config.buildMediaIceServers?.(),
      );
      state.mediaPeer = peer;
      await peer.handleOffer(parsed.sdp);
    },
    mediaIce: parsed => {
      state.mediaPeer?.handleRemoteCandidate(parsed.candidate, parsed.mid);
    },
    mediaFallback: parsed => {
      const reason = typeof parsed.reason === 'string' && parsed.reason.length <= 64 ? parsed.reason : 'client-fallback';
      if (state.mediaPeer) {
        const peer = state.mediaPeer;
        state.mediaPeer = undefined;
        peer.close(reason);
      }
      transport.detachMedia(reason);
    },
  };

  const dispatch = <Type extends keyof MessageByType>(type: Type, message: MessageByType[Type]) => handlers[type](message);

  return async (rawData: RawData, isBinary: boolean): Promise<void> => {
    if (state.phase === 'closed' || (isBinary && !state.fileBinary)) return;
    let parsed: ClientMessage;
    try {
      if (isBinary) {
        if (!Buffer.isBuffer(rawData)) throw new Error('Invalid binary frame');
        parsed = decodeFileBlockFrame(rawData, 'upload');
      } else {
        parsed = JSON.parse(rawData.toString('utf8')) as ClientMessage;
      }
      if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
        throw new Error('missing type field');
      }
    } catch (err) {
      const failure = new AppError('INVALID_REQUEST', 'input', 'Invalid client message');
      sendJson({ type: 'error', message: failure.message, ...errorPayload(failure) });
      return;
    }

    if (parsed.type !== 'ping' && parsed.type !== 'disconnect' && parsed.type !== 'connect') {
      if (state.phase === 'awaiting-connect') {
        sendJson({ type: 'error', message: 'send a connect message first' });
        return;
      }
      if (state.phase !== 'live' || !state.hostConn) return;
      if (state.hostConn.fileTransferSession && parsed.type !== 'fileCommand' && parsed.type !== 'fileWindowAck') {
        sendJson({ type: 'error', message: 'Desktop controls are unavailable in a file transfer session.' });
        return;
      }
    }

    // Runtime messages are untrusted; inherited property names are not message types.
    if (!Object.hasOwn(handlers, parsed.type)) return;
    try {
      const problem = sessionInputError(parsed, state.hostConn?.peerInfo, state.resolutionDisplay);
      if (problem) throw new AppError('INVALID_REQUEST', 'input', problem);
      if (state.hostConn?.keyboardAllowed === false && isRemoteInput(parsed)) return;
      await dispatch(parsed.type, parsed);
    } catch (err) {
      if ((state.phase as string) !== 'closed') {
        const failure = errorPayload(err, 'input');
        sendJson({ type: 'error', message: failure.detail, ...failure });
      }
    }
  };
}
