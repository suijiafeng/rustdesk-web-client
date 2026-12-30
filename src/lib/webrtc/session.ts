import { sameIcePath } from './transport';
import { type PeerInfo, peerToJson, initialDisplaySize } from '../../../shared/peer.ts';
import type { FileBlockHandler } from '../../../shared/fileTransfer';
import { readFileSessionEvent, sendFileCommand } from '../../../shared/fileSession.ts';
import { AppError, errorPayload, hostCloseError } from '../../../shared/errors';
import { isRemoteInput, sessionInputError } from '../../../shared/sessionInput.ts';
import { Buffer } from 'buffer';
import { type ClientMessage, type CodecCaps, buildRefreshVideoMessage, toHostMessage } from '../../../shared/control.ts';
import {
  buildQualityControlMessage,
  buildResolutionControlMessage,
  createSharedVideoPipeline,
  dispatchCommonHostMessage,
  handleAudioControl,
  publishResolutions,
  sendPrivacyControl,
  sendRestartControl,
  type HostSessionState,
} from '../../../shared/hostSession.ts';
import { decodeMessage, encodeMessage } from '../../../shared/protos.ts';
import { GatewayVideoBuffer } from '../../../shared/videoBuffer.ts';
import { createTargetBitrateReporter, recordRtt, RTT_STALE_MS, type RttReading } from '../../../shared/videoRtt.ts';
import { CursorShapes, CursorPublisher } from '../../../shared/cursor.ts';
import type { IcePath, KnownWebRtcRoute } from '../protocol';

const SEND_PRESSURE_BYTES = 64 * 1024;
const ACK_SUPPRESS_BYTES = 256 * 1024;
const ACK_KEEPALIVE_MS = 1_000;
const WEBRTC_STATS_POLL_MS = 1_000;
const WEBRTC_CONGESTED_POLL_MS = 250;

export interface NativeMessageStream {
  readonly remoteClosed?: boolean;
  readonly receivePeak?: { frames: number; bytes: number };
  readonly queuedBytes: number;
  readonly sendQueueBytes: number;
  next(timeout?: number): Promise<Uint8Array | null>;
  sendRaw(payload: Uint8Array): Promise<void>;
  close(): void;
}

export interface NativeConnection {
  fileTransferSession?: boolean;
  fileTransferAllowed?: boolean;
  keyboardAllowed?: boolean;
  stream: NativeMessageStream;
  route: KnownWebRtcRoute | 'webrtc' | 'wss-relay';
  encrypted: boolean;
  peerInfo: PeerInfo;
  username: string;
  privacyAllowed: boolean;
  clipboardAllowed: boolean;
  restartAllowed: boolean;
  audioAllowed?: boolean;
  readTransportRtt?: (onRoute?: (route: KnownWebRtcRoute, path?: IcePath) => void) => Promise<number | null>;
}

// Keep the gateway's session path unchanged. This adapter emits the same UI messages locally.
export function createNativeSession(
  conn: NativeConnection, sessionCodecs: CodecCaps,
  onData: (data: string | ArrayBuffer) => void, onClose: () => void,
  preferredCodec?: string,
  media?: { cursorIds?: boolean; audioBinary?: boolean },
  trueColor = false,
  onFileBlock?: FileBlockHandler,
) {
  let state: 'live' | 'closed' = 'live';
  const cursorPublisher = new CursorPublisher(new CursorShapes(), media?.cursorIds === true);
  const videoBuffer = new GatewayVideoBuffer('receive');
  const hostConn = conn;
  const hostState: HostSessionState = {
    resolutionDisplay: 0,
    sizes: [],
    sessionCodecs,
    preferredCodec,
    trueColor,
    privacyImpl: '',
    audioRequested: false,
    audioAllowed: conn.audioAllowed !== false,
    audioFormat: null,
    currentSize: { width: 0, height: 0 },
  };
  const sendJson = (value: object) => { if (state === 'live') onData(JSON.stringify(value)); };
  const targetBitrate = createTargetBitrateReporter(sendJson);
  const sendBinary = (value: Uint8Array) => {
    if (state !== 'live') return;
    // RDV1 and audio encoders allocate each frame. Never transfer a pooled backing store.
    onData(value.buffer instanceof ArrayBuffer && value.byteLength === value.buffer.byteLength
      ? value.buffer : new Uint8Array(value).buffer);
  };
  const fail = (error: unknown) => {
    // After remote EOF the receive loop owns shutdown, including any final
    // file events queued while a local write was still pending.
    if (state === 'closed' || conn.stream.remoteClosed) return;
    sendJson({ type: 'status', state: 'error', ...errorPayload(error) });
    cleanup();
  };
  let lastAckSentAt = Date.now();
  const queuedBytes = () => Math.max(conn.stream.queuedBytes, conn.stream.sendQueueBytes);
  const video = createSharedVideoPipeline<NativeConnection>({
    state: hostState,
    videoBuffer,
    getQueuedBytes: () => conn.stream.queuedBytes,
    canSendAck: () => {
      const now = Date.now();
      if (conn.stream.sendQueueBytes <= ACK_SUPPRESS_BYTES || now - lastAckSentAt >= ACK_KEEPALIVE_MS) {
        lastAckSentAt = now;
        return true;
      }
      return false;
    },
    isLive: () => state === 'live',
    sendJson,
    sendBinary,
    onSendError: (_conn, error) => fail(error),
  });
  let deferredMouseMove: Extract<ClientMessage, { type: 'mouse' }> | null = null;
  let deferredMoveTimer: ReturnType<typeof setTimeout> | undefined;
  let statsTimer: ReturnType<typeof setTimeout> | undefined;
  let lastHostRtt: RttReading | null = null;
  let lastTransportRtt: RttReading | null = null;
  let lastPublishedRtt = 0;
  let lastPublishedPacingRtt = 0;
  let lastPath: IcePath | undefined;
  const publishEffectiveRtt = (now = Date.now(), route?: KnownWebRtcRoute, path?: IcePath) => {
    if (lastHostRtt && now - lastHostRtt.at >= RTT_STALE_MS) lastHostRtt = null;
    if (lastTransportRtt && now - lastTransportRtt.at >= RTT_STALE_MS) lastTransportRtt = null;
    const ms = Math.max(lastHostRtt?.ms ?? 0, lastTransportRtt?.ms ?? 0);
    const pacingMs = Math.max(lastHostRtt?.pacingMs ?? 0, lastTransportRtt?.pacingMs ?? 0);
    if (route || path || ms !== lastPublishedRtt || pacingMs !== lastPublishedPacingRtt) {
      lastPublishedRtt = ms;
      lastPublishedPacingRtt = pacingMs;
      sendJson({ type: 'rtt', ms, pacingMs, route, path });
    }
  };
  const clearDeferredMouseMove = () => {
    deferredMouseMove = null;
    if (deferredMoveTimer !== undefined) {
      clearTimeout(deferredMoveTimer);
      deferredMoveTimer = undefined;
    }
  };
  const clearStatsTimer = () => {
    if (statsTimer !== undefined) {
      clearTimeout(statsTimer);
      statsTimer = undefined;
    }
  };
  let lastTransportPollAt = Date.now();
  const scheduleStatsPoll = (delayMs = WEBRTC_STATS_POLL_MS) => {
    if (state !== 'live' || conn.fileTransferSession) return;
    clearStatsTimer();
    statsTimer = setTimeout(() => {
      statsTimer = undefined;
      if (state !== 'live') return;
      const now = Date.now();
      const bytes = queuedBytes();
      const gatewayVideo = videoBuffer.reportChangedStats(bytes, conn.stream.queuedBytes);
      if (gatewayVideo) sendJson({ type: 'videoStats', gatewayVideo });
      targetBitrate.expire(now);
      if (conn.readTransportRtt && now - lastTransportPollAt >= WEBRTC_STATS_POLL_MS) {
        lastTransportPollAt = now;
        let nextRoute: KnownWebRtcRoute | undefined;
        let path: IcePath | undefined;
        void conn.readTransportRtt((route, selected) => { nextRoute = route; path = selected; }).catch(() => null).then(rttMs => {
          if (state !== 'live') return;
          const sampledAt = Date.now();
          const changed = nextRoute && nextRoute !== conn.route ? nextRoute : undefined;
          const pathChanged = path && (changed || !lastPath || !sameIcePath(path, lastPath));
          const publishPath = pathChanged || (path && path.alternateFamily !== lastPath?.alternateFamily);
          if (changed) conn.route = changed;
          if (changed || (pathChanged && lastPath)) {
            lastHostRtt = lastTransportRtt = null;
          }
          lastTransportRtt = recordRtt(lastTransportRtt, rttMs, sampledAt);
          if (publishPath || changed) lastPath = path;
          publishEffectiveRtt(sampledAt, changed, publishPath ? path : undefined);
        }).catch(fail);
      } else {
        publishEffectiveRtt(now);
      }
      scheduleStatsPoll(bytes > 0 || videoBuffer.recovering ? WEBRTC_CONGESTED_POLL_MS : WEBRTC_STATS_POLL_MS);
    }, delayMs);
  };
  // Only direct WSS uploads can leave the proxy's upstream read side idle.
  let uploadId: number | undefined;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  const stopProbes = () => {
    uploadId = undefined;
    clearTimeout(probeTimer);
  };
  const scheduleProbe = () => {
    clearTimeout(probeTimer);
    probeTimer = setTimeout(() => {
      if (state !== 'live' || uploadId === undefined) return;
      const id = uploadId;
      void conn.stream.sendRaw(encodeMessage({ test_delay: { time: Date.now(), from_client: true } }))
        .then(() => { if (uploadId === id) scheduleProbe(); })
        .catch(fail);
    }, 25_000);
  };
  const cleanup = (_sendClosedStatus = false) => {
    if (state === 'closed') return;
    state = 'closed';
    stopProbes();
    clearDeferredMouseMove();
    clearStatsTimer();
    video.dispose();
    cursorPublisher.clear();
    conn.stream.close();
    onClose();
  };
  const startHostPump = async (conn: NativeConnection) => {
    hostState.currentSize = initialDisplaySize(conn.peerInfo);
    sendJson(peerToJson(conn.peerInfo, conn));
    if (!conn.fileTransferSession) publishResolutions(hostState, Number(conn.peerInfo.current_display ?? 0), conn.peerInfo.resolutions, sendJson);
    sendJson({
      type: 'status',
      state: 'live',
      detail: conn.encrypted ? 'encrypted' : 'direct',
      username: conn.username,
    });
    scheduleStatsPoll();

    try {
      while (state === 'live') {
        const raw = await conn.stream.next();
        if (!raw) {
          if (state === 'live') {
            throw new Error('host closed the connection');
          }
          break;
        }
        const msg = decodeMessage(raw);
        if (uploadId !== undefined) scheduleProbe();

        if (msg.test_delay?.from_client) {
          const stats = !conn.fileTransferSession ? videoBuffer.reportStats(queuedBytes(), conn.stream.queuedBytes) : undefined;
          if (stats && (stats.queuedBytes > 0 || stats.recovering)) {
            scheduleStatsPoll(WEBRTC_CONGESTED_POLL_MS);
          }
          sendJson({
            type: 'pong',
            seq: Number(msg.test_delay.time),
            clientTs: 0,
            serverTs: Date.now(),
            ...(stats && { gatewayVideo: stats }),
          });
        }
        if (msg.test_delay && !msg.test_delay.from_client) {
          void conn.stream.sendRaw(encodeMessage({ test_delay: msg.test_delay })).catch(fail);
          const lastDelay = Number(msg.test_delay.last_delay ?? 0);
          const now = Date.now();
          if (!conn.fileTransferSession) targetBitrate.observe(msg.test_delay.target_bitrate, now);
          lastHostRtt = recordRtt(lastHostRtt, lastDelay, now);
          publishEffectiveRtt(now);
        }

        if (conn.fileTransferSession) {
          let drain: void | Promise<void> = undefined;
          const event = readFileSessionEvent(msg, conn, onFileBlock && (block => {
            drain = onFileBlock(block);
          }));
          if (drain !== undefined) await drain;
          if (event && event.id === uploadId && (event.action === 'done' || event.action === 'error')) stopProbes();
          if (event) sendJson(event);
          continue;
        }

        const closed = dispatchCommonHostMessage(msg, conn, hostState, {
          sendJson,
          onInputDisabled: clearDeferredMouseMove,
          onDisplayChanged: () => {
            clearDeferredMouseMove();
            videoBuffer.resetDisplay();
          },
          cursorPublisher,
          audioBinary: media?.audioBinary === true,
          onAudioFrame: sendBinary,
          onAudioBase64: (packet) => sendJson({ type: 'audioFrame', packet: Buffer.from(packet).toString('base64') }),
          onCloseReason: (reason) => {
            sendJson({ type: 'status', state: 'error', ...errorPayload(hostCloseError(reason)) });
            cleanup(false);
          },
        });
        if (closed) return;

        if (msg.video_frame) {
          video.handleFrame(conn, msg.video_frame);
        }
      }
    } catch (err) {
      if (state === 'live') {
        sendJson({ type: 'status', state: 'error', ...errorPayload(err) });
        cleanup(false);
      }
    }
  };

  const sendControl = async (parsed: ClientMessage) => {
    const problem = sessionInputError(parsed, conn.peerInfo, hostState.resolutionDisplay);
    if (problem) {
      sendJson({ type: 'error', message: problem, ...errorPayload(new AppError('INVALID_REQUEST', 'input', problem)) });
      return;
    }
    if (conn.keyboardAllowed === false && isRemoteInput(parsed)) return;
    if (parsed.type === 'ping') {
      await conn.stream.sendRaw(encodeMessage({ test_delay: { time: parsed.seq, from_client: true } }));
      return;
    }
    if (parsed.type === 'disconnect') { cleanup(); return; }
    if (parsed.type === 'fileCommand') {
      await sendFileCommand(conn, parsed, sendJson, () => {
        if (conn.route !== 'wss-relay') return;
        if (parsed.action === 'block' && uploadId !== parsed.id) {
          uploadId = parsed.id;
          scheduleProbe();
        } else if (parsed.action === 'cancel' && parsed.id === uploadId) stopProbes();
      });
      return;
    }
    if (conn.fileTransferSession) {
      sendJson({ type: 'error', message: 'Desktop controls are unavailable in a file transfer session.' });
      return;
    }
    if (parsed.type === 'cursorRequest') {
      if (media?.cursorIds === true) sendJson(cursorPublisher.select(parsed.id, true));
      return;
    }
    if (hostConn) {
      if (isRemoteInput(parsed)) {
        const moving = parsed.type === 'mouse' && parsed.action === 'move';
        if (moving && hostConn.stream.sendQueueBytes > SEND_PRESSURE_BYTES) {
          deferredMouseMove = parsed;
          if (deferredMoveTimer === undefined) {
            const pollDrain = () => {
              deferredMoveTimer = undefined;
              if (state !== 'live' || hostConn.keyboardAllowed === false || !deferredMouseMove) {
                deferredMouseMove = null;
                return;
              }
              if (hostConn.stream.sendQueueBytes > SEND_PRESSURE_BYTES) {
                deferredMoveTimer = setTimeout(pollDrain, 50);
                return;
              }
              const move = deferredMouseMove;
              deferredMouseMove = null;
              void sendControl(move).catch(fail);
            };
            deferredMoveTimer = setTimeout(pollDrain, 50);
          }
          return;
        }
        // Queue the last position before the next input without yielding.
        if (deferredMouseMove && !moving) {
          const move = toHostMessage(deferredMouseMove, sessionCodecs);
          if (move) void hostConn.stream.sendRaw(encodeMessage(move)).catch(fail);
        }
        clearDeferredMouseMove();
      }
      if (parsed.type === 'clipboard' && !hostConn.clipboardAllowed) return;
      if (parsed.type === 'refresh' && !videoBuffer.shouldForwardRefresh(hostConn.stream.queuedBytes)) return;
      if (parsed.type === 'privacy') {
        await sendPrivacyControl(hostConn, hostState, parsed.enabled, sendJson);
        return;
      }
      if (parsed.type === 'lockAfterSessionEnd') {
        const effective = { ...parsed, enabled: parsed.enabled || hostState.privacyLockArmed === true };
        await hostConn.stream.sendRaw(encodeMessage(toHostMessage(effective, sessionCodecs)!));
        return;
      }
      if (parsed.type === 'restart') {
        await sendRestartControl(hostConn, sendJson);
        return;
      }
      if (parsed.type === 'audio') {
        if (!handleAudioControl(hostState, parsed.enabled, sendJson)) return;
      }
      let hostMsg;
      let refreshVideo = false;
      if (parsed.type === 'resolution') {
        hostMsg = buildResolutionControlMessage(hostConn, hostState, parsed.display, parsed.width, parsed.height, sendJson);
        if (!hostMsg) return;
      } else if (parsed.type === 'quality') {
        const built = buildQualityControlMessage(hostState, parsed, sendJson);
        if (!built) return;
        hostMsg = built.hostMsg;
        refreshVideo = built.refreshVideo;
      } else {
        hostMsg = toHostMessage(parsed, sessionCodecs);
      }
      if (hostMsg) {
        if (parsed.type === 'captureDisplay') videoBuffer.setCaptureActive(parsed.display !== null);
        const activeHost = hostConn;
        void activeHost.stream.sendRaw(encodeMessage(hostMsg)).catch(fail);
        if (refreshVideo) {
          void activeHost.stream
            .sendRaw(encodeMessage(buildRefreshVideoMessage()))
            .catch(fail);
        }
      }
    }

  };
  return {
    receivePeak: conn.stream.receivePeak,
    get bufferedAmount() { return conn.stream.sendQueueBytes; },
    start: () => { void startHostPump(conn); },
    send: (message: ClientMessage) => { if (state === 'live') void sendControl(message).catch(fail); },
    close: cleanup,
  };
}
