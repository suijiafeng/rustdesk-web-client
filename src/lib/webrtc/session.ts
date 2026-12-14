import { type PeerInfo, peerToJson, initialDisplaySize } from '../../../shared/peer.ts';
import type { FileBlockHandler } from '../../../shared/fileTransfer';
import { readFileSessionEvent, sendFileCommand } from '../../../shared/fileSession.ts';
import { errorPayload } from '../../../shared/errors';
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
import { CursorShapes, CursorPublisher } from '../../../shared/cursor.ts';

const SEND_PRESSURE_BYTES = 64 * 1024;
const ACK_SUPPRESS_BYTES = 256 * 1024;
const ACK_KEEPALIVE_MS = 1_000;
const WEBRTC_STATS_POLL_MS = 1_000;
const WEBRTC_CONGESTED_POLL_MS = 250;
const RTT_STALE_MS = 5_000;

interface RttReading {
  ms: number;
  at: number;
  pacingMs: number | null;
}

function recordRtt(previous: RttReading | null, ms: number | null, now: number): RttReading | null {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) {
    // Keep the last display value until it expires, but break the sampling sequence.
    return previous && { ...previous, pacingMs: null };
  }
  // A spike must be present in two successive readings from the same source.
  const consecutive = previous && previous.pacingMs !== null && now - previous.at < RTT_STALE_MS;
  return { ms, at: now, pacingMs: consecutive ? Math.min(ms, previous.ms) : 0 };
}

export interface NativeMessageStream {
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
  stream: NativeMessageStream;
  route: 'webrtc-direct' | 'webrtc-relay' | 'webrtc' | 'wss-relay';
  encrypted: boolean;
  peerInfo: PeerInfo;
  username: string;
  privacyAllowed: boolean;
  clipboardAllowed: boolean;
  restartAllowed: boolean;
  audioAllowed?: boolean;
  readTransportRtt?: () => Promise<number | null>;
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
  const videoBuffer = new GatewayVideoBuffer();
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
  const sendBinary = (value: Uint8Array) => { if (state === 'live') onData(new Uint8Array(value).buffer); };
  const fail = (error: unknown) => {
    sendJson({ type: 'status', state: 'error', ...errorPayload(error) });
    cleanup();
  };
  let lastAckSentAt = Date.now();
  const currentVideoStats = () => ({
    queuedBytes: Math.max(conn.stream.queuedBytes, conn.stream.sendQueueBytes),
    droppedFrames: videoBuffer.droppedFrames,
    recovering: videoBuffer.recovering,
  });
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
  let lastPublishedVideoStats: { queuedBytes: number; droppedFrames: number; recovering: boolean } | null = null;
  const recordPublishedVideoStats = (stats: { queuedBytes: number; droppedFrames: number; recovering: boolean }) => {
    lastPublishedVideoStats = stats;
  };
  const publishEffectiveRtt = (now = Date.now()) => {
    if (lastHostRtt && now - lastHostRtt.at >= RTT_STALE_MS) lastHostRtt = null;
    if (lastTransportRtt && now - lastTransportRtt.at >= RTT_STALE_MS) lastTransportRtt = null;
    const ms = Math.max(lastHostRtt?.ms ?? 0, lastTransportRtt?.ms ?? 0);
    const pacingMs = Math.max(lastHostRtt?.pacingMs ?? 0, lastTransportRtt?.pacingMs ?? 0);
    if (ms !== lastPublishedRtt || pacingMs !== lastPublishedPacingRtt) {
      lastPublishedRtt = ms;
      lastPublishedPacingRtt = pacingMs;
      sendJson({ type: 'rtt', ms, pacingMs });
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
  const nextPollDelayMs = (stats: { queuedBytes: number; recovering: boolean }) => {
    const busyNow = stats.queuedBytes > 0 || stats.recovering;
    const busyPreviously = Boolean(
      lastPublishedVideoStats &&
        (lastPublishedVideoStats.queuedBytes > 0 || lastPublishedVideoStats.recovering),
    );
    return busyNow || busyPreviously ? WEBRTC_CONGESTED_POLL_MS : WEBRTC_STATS_POLL_MS;
  };
  let lastTransportPollAt = Date.now();
  const scheduleStatsPoll = (delayMs = WEBRTC_STATS_POLL_MS) => {
    if (state !== 'live' || conn.fileTransferSession) return;
    clearStatsTimer();
    statsTimer = setTimeout(() => {
      statsTimer = undefined;
      if (state !== 'live') return;
      const now = Date.now();
      const nextStats = currentVideoStats();
      const changed =
        !lastPublishedVideoStats ||
        lastPublishedVideoStats.queuedBytes !== nextStats.queuedBytes ||
        lastPublishedVideoStats.droppedFrames !== nextStats.droppedFrames ||
        lastPublishedVideoStats.recovering !== nextStats.recovering;
      if (changed && (lastPublishedVideoStats !== null || nextStats.queuedBytes > 0 || nextStats.droppedFrames > 0 || nextStats.recovering)) {
        recordPublishedVideoStats(nextStats);
        sendJson({ type: 'videoStats', gatewayVideo: nextStats });
      }
      if (conn.readTransportRtt && now - lastTransportPollAt >= WEBRTC_STATS_POLL_MS) {
        lastTransportPollAt = now;
        void conn.readTransportRtt().catch(() => null).then(rttMs => {
          if (state !== 'live') return;
          const sampledAt = Date.now();
          lastTransportRtt = recordRtt(lastTransportRtt, rttMs, sampledAt);
          publishEffectiveRtt(sampledAt);
        }).catch(fail);
      } else {
        publishEffectiveRtt(now);
      }
      scheduleStatsPoll(nextPollDelayMs(nextStats));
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
          const stats = !conn.fileTransferSession ? currentVideoStats() : undefined;
          if (stats) {
            recordPublishedVideoStats(stats);
            if (stats.queuedBytes > 0 || stats.recovering) {
              scheduleStatsPoll(WEBRTC_CONGESTED_POLL_MS);
            }
          }
          sendJson({
            type: 'pong',
            seq: Number(msg.test_delay.time),
            clientTs: 0,
            serverTs: Date.now(),
            ...(stats && { gatewayVideo: stats }),
          });
        }
        // 1. TestDelay echo + RTT reporting
        if (msg.test_delay && !msg.test_delay.from_client) {
          void conn.stream.sendRaw(encodeMessage({ test_delay: msg.test_delay })).catch(fail);
          const lastDelay = Number(msg.test_delay.last_delay ?? 0);
          const now = Date.now();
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

        // 2-4b. Misc control events, permissions, audio, clipboard, cursor, and PeerInfo
        const closed = dispatchCommonHostMessage(msg, conn, hostState, {
          sendJson,
          cursorPublisher,
          audioBinary: media?.audioBinary === true,
          onAudioFrame: sendBinary,
          onAudioBase64: (packet) => sendJson({ type: 'audioFrame', packet: Buffer.from(packet).toString('base64') }),
          onCloseReason: (reason) => {
            sendJson({ type: 'status', state: 'error', ...errorPayload(reason) });
            // Appendix B fix #8: actively close the stream on close_reason
            cleanup(false);
          },
        });
        if (closed) return;

        // 5. VideoFrame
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
      if (media?.cursorIds === true && typeof parsed.id === 'string' && parsed.id.length <= 128) sendJson(cursorPublisher.select(parsed.id, true));
      return;
    }
    if (hostConn) {
      if (parsed.type === 'mouse') {
        if (parsed.action === 'move' && hostConn.stream.sendQueueBytes > SEND_PRESSURE_BYTES) {
          deferredMouseMove = parsed;
          if (deferredMoveTimer === undefined) {
            const pollDrain = () => {
              deferredMoveTimer = undefined;
              if (state !== 'live' || !deferredMouseMove) {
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
        // A wheel event carries deltas, not a cursor position. Queue the final
        // move before the action without yielding to another input event.
        if (deferredMouseMove && parsed.action !== 'move') {
          const move = toHostMessage(deferredMouseMove, sessionCodecs);
          if (move) void hostConn.stream.sendRaw(encodeMessage(move)).catch(fail);
        }
        clearDeferredMouseMove();
      }
      if (
        parsed.type === 'clipboard' &&
        (!hostConn.clipboardAllowed || (typeof parsed.text !== 'string' && typeof parsed.image !== 'string'))
      ) {
        return;
      }
      if (parsed.type === 'privacy') {
        await sendPrivacyControl(hostConn, hostState, parsed.enabled, sendJson);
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
        const activeHost = hostConn;
        void activeHost.stream.sendRaw(encodeMessage(hostMsg)).catch((err) => {
          if (state === 'live') {
            sendJson({ type: 'status', state: 'error', ...errorPayload(err) });
            cleanup(false);
          }
        });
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
    start: () => { void startHostPump(conn); },
    send: (message: ClientMessage) => { if (state === 'live') void sendControl(message).catch(fail); },
    close: cleanup,
  };
}
