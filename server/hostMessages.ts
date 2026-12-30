import { logGatewayIssue, logSessionReply } from './errorLog.ts';
import { CursorPublisher } from '../shared/cursor.ts';
import { encodeFileBlockFrame } from '../shared/fileBlockFrame.ts';
import { readFileSessionEvent } from '../shared/fileSession.ts';
import { AppError, errorPayload, hostCloseError } from '../shared/errors.ts';
import { dispatchCommonHostMessage, publishResolutions } from '../shared/hostSession.ts';
import { CursorShapes } from './cursor.ts';
import { decodeMessage, encodeMessage } from '../shared/protos.ts';
import type { ConnectedHost } from './rustdeskClient.ts';
import type { SessionContext } from './sessionState.ts';
import { AUDIO_QUEUE_LIMIT_BYTES } from './videoBuffer.ts';
import { peerToJson, initialDisplaySize } from '../shared/peer.ts';
import { createTargetBitrateReporter, recordRtt, RTT_STALE_MS, type RttReading } from '../shared/videoRtt.ts';
import type { VideoFrameHandler } from './videoFrames.ts';

const MAX_PENDING_DELAY_PROBES = 8;
const VIDEO_STATS_INTERVAL_MS = 250;
const HOST_PROBE_INTERVAL_MS = 15_000;
const MAX_UNANSWERED_HOST_PROBES = 3;

export async function startHostPump(
  conn: ConnectedHost,
  context: SessionContext,
  handleVideoFrame: VideoFrameHandler['handleFrame'],
): Promise<void> {
  const { state, transport, videoBuffer, sendJson, cleanup } = context;
  let nextHostProbeAt = Date.now() + HOST_PROBE_INTERVAL_MS;
  let unansweredHostProbes = 0;
  let delayProbeSeq = 0;
  let lastRtt: RttReading | null = null;
  const targetBitrate = createTargetBitrateReporter(sendJson);
  let fileBlocks = 0;
  let windowSeq = 0;
  const cursorPublisher = new CursorPublisher(new CursorShapes(), state.cursorIds);
  state.cursorPublisher = cursorPublisher;
  state.currentSize = initialDisplaySize(conn.peerInfo);
  sendJson({ ...peerToJson(conn.peerInfo, conn), ...(state.fileBinary && { fileBinary: true }) });
  if (!conn.fileTransferSession) publishResolutions(state, Number(conn.peerInfo.current_display ?? 0), conn.peerInfo.resolutions, sendJson);
  sendJson({
    type: 'status',
    state: 'live',
    detail: conn.encrypted ? 'encrypted' : 'direct',
    username: conn.username,
    ...(!conn.fileTransferSession && context.mediaWebRtcEnabled
      ? {
          mediaWebRtc: true,
          ...(context.buildMediaIceServers ? { mediaIceServers: context.buildMediaIceServers() } : {}),
        }
      : {}),
  });
  state.metrics?.live();

  function failSession(error: unknown) {
    if (state.phase !== 'live') return;
    sendJson({ type: 'status', state: 'error', ...errorPayload(error) });
    cleanup(false);
  }

  function onProbeFailure(error: unknown) {
    // After EOF the receive loop still owns any queued file blocks and completion.
    if (!conn.stream.remoteClosed) failSession(error);
  }

  // A congested link can stop delivering frames altogether. Keep sampling
  // until the socket drains, independently of diagnostics and frame arrival.
  const statsTimer = conn.fileTransferSession ? undefined : setInterval(() => {
    if (state.phase !== 'live') return;
    try {
      const now = Date.now();
      if (now >= nextHostProbeAt) {
        if (unansweredHostProbes >= MAX_UNANSWERED_HOST_PROBES) {
          return failSession(new AppError('TIMEOUT', 'session', 'Host stopped responding'));
        }
        nextHostProbeAt = now + HOST_PROBE_INTERVAL_MS;
        unansweredHostProbes++;
        void conn.stream.sendRaw(encodeMessage({ test_delay: { time: now, from_client: true } })).catch(onProbeFailure);
      }
      const queuedBytes = transport.getVideoQueuedBytes();
      state.metrics?.sampleVideo(videoBuffer.droppedFrames, queuedBytes);
      const gatewayVideo = videoBuffer.reportChangedStats(queuedBytes);
      if (gatewayVideo) sendJson({ type: 'videoStats', gatewayVideo });
      targetBitrate.expire(now);
      if (lastRtt && now - lastRtt.at >= RTT_STALE_MS) {
        lastRtt = null;
        sendJson({ type: 'rtt', ms: 0, pacingMs: 0 });
      }
    } catch (error) {
      logGatewayIssue('session.video_stats', error);
      cleanup(false);
    }
  }, VIDEO_STATS_INTERVAL_MS);
  statsTimer?.unref?.();

  try {
    while (state.phase === 'live') {
      const raw = await conn.stream.next();
      if (!raw) {
        if (state.phase === 'live') {
          throw new Error('host closed the connection');
        }
        break;
      }
      nextHostProbeAt = Date.now() + HOST_PROBE_INTERVAL_MS;
      unansweredHostProbes = 0;
      const msg = decodeMessage(raw);

      // When delayEcho is negotiated, bounce probes across the browser WebSocket
      // behind queued video frames so RustDesk's VideoQoS sees true end-to-end delay.
      if (msg.test_delay && !msg.test_delay.from_client) {
        if (state.delayEcho) {
          const id = ++delayProbeSeq;
          const pending = state.pendingDelayProbes ??= new Map();
          if (pending.size >= MAX_PENDING_DELAY_PROBES) {
            const oldest = pending.keys().next().value;
            if (oldest !== undefined) pending.delete(oldest);
          }
          pending.set(id, msg.test_delay);
          sendJson({ type: 'delayProbe', id });
        } else {
          void conn.stream.sendRaw(encodeMessage({ test_delay: msg.test_delay })).catch(onProbeFailure);
        }
        const lastDelay = Number(msg.test_delay.last_delay ?? 0);
        const now = Date.now();
        if (!conn.fileTransferSession) targetBitrate.observe(msg.test_delay.target_bitrate, now);
        lastRtt = recordRtt(lastRtt, lastDelay, now);
        if (lastRtt) sendJson({ type: 'rtt', ms: lastRtt.ms, pacingMs: lastRtt.pacingMs ?? 0 });
      }

      if (conn.fileTransferSession) {
        let frame: Uint8Array | undefined;
        const event = readFileSessionEvent(msg, conn, state.fileBinary ? block => {
          frame = encodeFileBlockFrame(block);
        } : undefined);
        const payload = frame ?? event;
        if (payload) {
          if (event?.action === 'error') logSessionReply(event);
          // Read the next host frame after this write drains. Never drop file blocks on a slow WebSocket.
          await transport.sendControlReliable(payload);
          // A WebSocket write only drains the server buffer. Bound unread data
          // at the browser too, without changing the RustDesk wire protocol.
          if (state.phase === 'live' && state.fileFlowControl && (frame || event?.action === 'block') && ++fileBlocks === 32) {
            fileBlocks = 0;
            const seq = ++windowSeq;
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => {
                state.fileWindow = undefined;
                reject(new Error('File session timed out'));
              }, 120_000);
              state.fileWindow = { seq, resume: () => {
                clearTimeout(timer);
                state.fileWindow = undefined;
                resolve();
              } };
              sendJson({ type: 'fileWindow', seq });
            });
          }
        }
        continue;
      }

      const closed = dispatchCommonHostMessage(msg, conn, state, {
        sendJson,
        onInputDisabled: state.clearDeferredMouseMove,
        onDisplayChanged: () => {
          state.clearDeferredMouseMove?.();
          videoBuffer.resetDisplay();
        },
        cursorPublisher,
        audioBinary: state.audioBinary,
        canSendAudio: () => transport.getAudioQueuedBytes(state.audioBinary) < AUDIO_QUEUE_LIMIT_BYTES,
        onAudioFrame: frame => transport.sendAudio(frame),
        onAudioBase64: (packet) => sendJson({ type: 'audioFrame', packet: Buffer.from(packet).toString('base64') }),
        onCloseReason: (reason) => {
          sendJson({ type: 'status', state: 'error', ...errorPayload(hostCloseError(reason)) });
          cleanup(false);
        },
      });
      if (closed) return;

      if (msg.video_frame) {
        handleVideoFrame(conn, msg.video_frame);
      }
    }
  } catch (err) {
    failSession(err);
  } finally {
    clearInterval(statsTimer);
  }
}
