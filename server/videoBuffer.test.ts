import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import test from 'node:test';
import type { WebSocket } from 'ws';
import { createWebSocketTransport } from './clientTransport.ts';
import { decodingPreferenceChanged } from '../shared/control.ts';
import { decodeMessage } from '../shared/protos.ts';
import { EncryptedFramedStream } from './bytesCodec.ts';
import type { ConnectedHost } from './rustdeskClient.ts';
import type { SessionState } from './sessionState.ts';
import {
  AUDIO_QUEUE_LIMIT_BYTES,
  GatewayVideoBuffer,
  VIDEO_QUEUE_LIMIT_BYTES,
  VIDEO_RESUME_BYTES,
} from './videoBuffer.ts';
import { createVideoFrameHandler } from './videoFrames.ts';

const KiB = 1024;

test('changes in the receive queue are reported even when a larger outbound queue stays fixed', () => {
  const buffer = new GatewayVideoBuffer('receive');
  const sent = 300 * KiB;
  buffer.reportStats(sent, 0);
  assert.deepEqual(buffer.reportChangedStats(sent, 96 * KiB),
    { queuedBytes: sent, receiveQueuedBytes: 96 * KiB, droppedFrames: 0, recovering: false });
  assert.equal(buffer.reportChangedStats(sent, 96 * KiB), undefined);
  assert.deepEqual(buffer.reportChangedStats(0, 0), { queuedBytes: 0, droppedFrames: 0, recovering: false });
});

test('a slow socket sheds old deltas before the hard limit and waits for drain before restarting', () => {
  const buffer = new GatewayVideoBuffer();
  // Write 80 KiB while the backlog grows by 64 KiB in 250 ms.
  for (let i = 0; i < 5; i++) {
    assert.equal(buffer.shouldForward(0, false, 16 * KiB, (80 + i * 12) * KiB, i * 50), true);
  }
  assert.equal(buffer.shouldForward(0, false, 16 * KiB, 144 * KiB, 250), false);
  assert.equal(buffer.resumeBytes, 32 * KiB);
  assert.equal(buffer.canAcknowledge(0), false);
  assert.equal(buffer.shouldRequestRefresh(64 * KiB, 500), false);
  assert.equal(buffer.shouldRequestRefresh(32 * KiB, 625), true);
  assert.equal(buffer.shouldForward(0, false, 10 * KiB, 0, 750), false);
  assert.equal(buffer.shouldForward(0, true, 2048 * KiB, 0, 800), true);
  assert.equal(buffer.canAcknowledge(0), true);
  assert.equal(buffer.resumeBytes, VIDEO_RESUME_BYTES);
  assert.equal(buffer.shouldRequestRefresh(0, 3000), false);
});

test('direct receive queues measure consumption, while fast drains, short bursts and idle gaps keep headroom', () => {
  for (const direction of ['send', 'receive'] as const) {
    const buffer = new GatewayVideoBuffer(direction);
    assert.equal(buffer.shouldForward(0, false, 96 * KiB, 100 * KiB, 0), true);
    assert.equal(buffer.shouldForward(0, false, 16 * KiB, 164 * KiB, 250), direction === 'receive');
    assert.equal(buffer.resumeBytes, (direction === 'receive' ? 48 : 32) * KiB);
  }
  const fast = new GatewayVideoBuffer();
  for (let i = 0; i < 15; i++) assert.equal(fast.shouldForward(0, false, 108 * KiB, 250 * KiB, i * 50), true);
  assert.equal(fast.resumeBytes, VIDEO_RESUME_BYTES);
  const burst = new GatewayVideoBuffer();
  assert.equal(burst.shouldForward(0, false, 16 * KiB, 400 * KiB, 0), true);
  assert.equal(burst.shouldForward(0, false, 16 * KiB, 0, 200), true);
  assert.equal(burst.shouldForward(0, false, 16 * KiB, 450 * KiB, 400), true);
  assert.equal(burst.shouldForward(0, false, 16 * KiB, 450 * KiB, 3000), true);
});

test('only sustained growth tightens the drain budget, and a draining chain survives', () => {
  for (const direction of ['send', 'receive'] as const) {
    const buffer = new GatewayVideoBuffer(direction);
    // 200 KiB drain per 250 ms window, 64 KiB net growth.
    const bytes = (direction === 'send' ? 264 : 200) * KiB;
    for (const [start, queued] of [[0, 100], [250, 164]]) {
      for (let i = 0; i < 4; i++) {
        assert.equal(buffer.shouldForward(0, false, bytes / 4, queued * KiB, start + 50 * i), true);
      }
    }
    assert.equal(buffer.resumeBytes, 100 * KiB);
    assert.equal(buffer.shouldForward(0, false, KiB, 228 * KiB, 500), false);
    assert.equal(buffer.resumeBytes, 50 * KiB);
    assert.equal(buffer.shouldForward(0, true, 64 * KiB, 0, 750), true);
    assert.equal(buffer.resumeBytes, VIDEO_RESUME_BYTES);
  }

  const draining = new GatewayVideoBuffer('receive');
  draining.shouldForward(0, false, 200 * KiB, 100 * KiB, 0);
  draining.shouldForward(0, false, 200 * KiB, 164 * KiB, 250);
  assert.equal(draining.shouldForward(0, false, KiB, 160 * KiB, 500), true);
  assert.equal(draining.resumeBytes, VIDEO_RESUME_BYTES);
});

test('a silent desktop uses the bounded refresh budget without waiting for more deltas', () => {
  for (const direction of ['send', 'receive'] as const) {
    const buffer = new GatewayVideoBuffer(direction);
    assert.equal(buffer.shouldForward(0, false, 16 * KiB, VIDEO_QUEUE_LIMIT_BYTES, 0), false);
    const attempts: number[] = [];
    for (let now = 125; now <= 60_000 && buffer.needsRefresh; now += 125) {
      assert.equal(buffer.shouldForwardRefresh(0, now), false);
      if (buffer.shouldRequestRefresh(0, now)) attempts.push(now);
    }
    assert.deepEqual(attempts, [125, 2125, 4125, 8125, 16125]);
    assert.equal(buffer.needsRefresh, false);
    assert.equal(buffer.canAcknowledge(0), false);
    assert.equal(buffer.shouldForward(0, true, 4096, 0, 60_000), true);
    assert.equal(buffer.canAcknowledge(0), true);
  }
});

test('pausing cancels outstanding recovery on a static desktop', () => {
  const buffer = new GatewayVideoBuffer();
  assert.equal(buffer.shouldForward(0, false, 16 * KiB, VIDEO_QUEUE_LIMIT_BYTES, 0), false);
  assert.equal(buffer.shouldRequestRefresh(0, 125), true);
  assert.equal(buffer.shouldRequestRefresh(0, 2000), false);
  assert.equal(buffer.shouldRequestRefresh(0, 2125), true);
  assert.equal(buffer.needsRefresh, true);
  assert.equal(buffer.shouldForward(0, false, 16 * KiB, 0, 2250), false);
  buffer.setCaptureActive(false);
  assert.equal(buffer.needsRefresh, false);
  assert.equal(buffer.shouldRequestRefresh(0, 12000), false);
  assert.equal(buffer.shouldForward(0, true, 4096, 0, 12000), false);
  assert.equal(buffer.canAcknowledge(0), false);
  buffer.setCaptureActive(true);
  assert.equal(buffer.shouldForward(0, true, 4096, 0, 12250), true);
  assert.equal(buffer.droppedFrames, 2);
});

test('browser and gateway share a bounded retry budget even under continuous packet loss', () => {
  for (const direction of ['send', 'receive'] as const) {
    const buffer = new GatewayVideoBuffer(direction);
    assert.equal(buffer.shouldForwardRefresh(VIDEO_QUEUE_LIMIT_BYTES, 0), false);
    assert.equal(buffer.shouldForward(0, false, KiB, VIDEO_QUEUE_LIMIT_BYTES, 0), false);
    const attempts: number[] = [];
    for (let now = 125; now <= 60_000; now += 125) {
      assert.equal(buffer.shouldForward(0, false, KiB, 0, now), false);
      assert.equal(buffer.shouldForwardRefresh(0, now), false);
      if (buffer.shouldRequestRefresh(0, now)) attempts.push(now);
    }
    assert.deepEqual(attempts, [125, 1125, 3125, 7125, 15125]);
    assert.equal(buffer.needsRefresh, false);
    assert.equal(buffer.shouldForward(0, true, KiB, 0, 60_001), true);
    assert.equal(buffer.shouldForwardRefresh(0, 60_002), true);
    assert.equal(buffer.shouldForwardRefresh(0, 60_003), false);
    buffer.resetDisplay();
    assert.equal(buffer.shouldForwardRefresh(0, 60_004), true);
  }
});

test('an expired last recovery key permits one final request only on full drain', () => {
  for (const mode of ['send', 'receive'] as const) {
    const buffer = new GatewayVideoBuffer(mode);
    buffer.shouldForward(0, false, KiB, VIDEO_QUEUE_LIMIT_BYTES, 0);
    for (const at of [125, 1125, 3125, 7125, 15125]) {
      buffer.shouldForward(0, false, KiB, 0, at);
      assert.equal(buffer.shouldRequestRefresh(0, at), true);
    }
    const key = { display: 0, codec: 3, width: 1920, height: 1080, key: true, pts: 10n,
      data: new Uint8Array(1200 * KiB), gatewayUnixMs: 100n };
    assert.equal(buffer.offer(key, VIDEO_QUEUE_LIMIT_BYTES, 15200), false);
    assert.equal(buffer.shouldRequestRefresh(0, 15400), false);
    assert.equal(buffer.takeDrainedPacket(0, 16200), undefined);
    assert.equal(buffer.shouldRequestRefresh(64, 16200), false);
    assert.equal(buffer.shouldRequestRefresh(0, 16200), true);
    assert.equal(buffer.offer(key, VIDEO_QUEUE_LIMIT_BYTES, 16300), false);
    assert.equal(buffer.takeDrainedPacket(0, 18000), undefined);
    assert.equal(buffer.needsRefresh, false);
    assert.equal(buffer.shouldRequestRefresh(0, 60000), false);
    assert.equal(buffer.offer(key, 0, 60001), true);
    assert.equal(buffer.recovering, false);
  }
});

test('a draining Retina frame keeps its delta chain without relaxing the hard cap', () => {
  const buffer = new GatewayVideoBuffer();
  assert.equal(buffer.shouldForward(0, true, 950 * KiB, 0, 0), true);
  for (let i = 0; i < 10; i++) {
    assert.equal(buffer.shouldForward(0, false, 16 * KiB, (950 - i * 40) * KiB, 50 * (i + 1)), true);
  }
  assert.equal(buffer.needsRefresh, false);
  assert.equal(buffer.shouldForward(0, false, 600 * KiB, 550 * KiB, 550), false);
});

test('a rejected large keyframe gets one bounded grace period for the bitrate update', () => {
  const buffer = new GatewayVideoBuffer();
  buffer.shouldForward(0, false, 16 * KiB, 120 * KiB, 0);
  assert.equal(buffer.shouldForward(0, true, 600 * KiB, 140 * KiB, 250), false);
  assert.equal(buffer.shouldRequestRefresh(0, 500), false);
  assert.equal(buffer.shouldForward(0, true, 600 * KiB, 140 * KiB, 750), false);
  assert.equal(buffer.shouldRequestRefresh(0, 1000), true);
  assert.equal(buffer.shouldForward(0, true, 280 * KiB, 0, 1100), true);
  assert.equal(buffer.shouldRequestRefresh(0, 3100), false);
});

test('preserving inexpensive deltas only uses a recent key from the same display', () => {
  for (const [display, start, keep] of [[0, 500, true], [1, 500, false], [0, 5000, false]] as const) {
    const buffer = new GatewayVideoBuffer();
    buffer.shouldForward(0, true, 800 * KiB, 0, 0);
    buffer.shouldForward(display, false, 16 * KiB, 150 * KiB, start);
    assert.equal(buffer.shouldForward(display, false, 16 * KiB, 165 * KiB, start + 250), keep);
    assert.equal(buffer.shouldForward(display, false, 16 * KiB, 400 * KiB, start + 300), false);
  }
});

test('gateway skips congested frames and resumes the affected display at a keyframe', () => {
  const buffer = new GatewayVideoBuffer();
  assert.ok(AUDIO_QUEUE_LIMIT_BYTES > VIDEO_QUEUE_LIMIT_BYTES);
  assert.equal(buffer.shouldForward(0, false, 64 * KiB, VIDEO_QUEUE_LIMIT_BYTES - 32 * KiB), false);
  assert.equal(buffer.shouldForward(0, false, 64 * KiB, 0), false);
  assert.equal(buffer.shouldForward(1, false, 64 * KiB, 0), true);
  assert.equal(buffer.shouldForward(0, true, 64 * KiB, VIDEO_RESUME_BYTES + 32 * KiB), false);
  assert.equal(buffer.droppedFrames, 3);
  assert.equal(buffer.shouldForward(0, true, 64 * KiB, 64 * KiB), true);
  assert.equal(buffer.shouldForward(0, false, 64 * KiB, 64 * KiB), true);
  assert.equal(buffer.recovering, false);
  assert.equal(buffer.shouldRequestRefresh(0, 0), false);
});

test('gateway permits one oversized keyframe and limits automatic refreshes', () => {
  const buffer = new GatewayVideoBuffer();
  assert.equal(buffer.shouldForward(0, true, 2048 * KiB, 32 * KiB), false);
  assert.equal(buffer.shouldRequestRefresh(VIDEO_RESUME_BYTES + 32 * KiB, 0), false);
  assert.equal(buffer.shouldRequestRefresh(0, 0), true);
  assert.equal(buffer.shouldRequestRefresh(0, 1500), false);
  assert.equal(buffer.shouldForward(0, false, 32 * KiB, 0), false);
  assert.equal(buffer.shouldRequestRefresh(0, 500), false);
  assert.equal(buffer.shouldRequestRefresh(0, 1000), true);
  assert.equal(buffer.shouldForward(0, true, 2048 * KiB, 0), true);
  assert.equal(buffer.needsRefresh, false);
});

test('video_received ACK is sent when healthy and suppressed when congested or dropping frames', t => {
  const stream = new EncryptedFramedStream(new Socket());
  t.after(() => stream.close());
  const acks: ReturnType<typeof decodeMessage>[] = [];
  t.mock.method(stream, 'sendRaw', async (data: Uint8Array) => { acks.push(decodeMessage(data)); });
  const conn: ConnectedHost = {
    stream, route: 'direct', privacyAllowed: true, clipboardAllowed: true, restartAllowed: true, audioAllowed: true,
    peerInfo: { hostname: 'video-peer' }, username: 'test', encrypted: true,
  };
  const state: SessionState = {
    phase: 'live', hostConn: conn, resolutionDisplay: 0, sizes: [], sessionCodecs: undefined,
    preferredCodec: undefined, privacyImpl: '', audioRequested: false, audioAllowed: true,
    audioFormat: null, currentSize: { width: 1280, height: 720 },
  };
  const ws = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send(data: string | Uint8Array) {
      if (data instanceof Uint8Array) {
        binaries.push(data);
        ws.bufferedAmount += data.byteLength;
      }
    },
    close() {},
  };
  const videoBuffer = new GatewayVideoBuffer();
  const binaries: Uint8Array[] = [];
  const transport = createWebSocketTransport(ws as unknown as WebSocket);
  const handler = createVideoFrameHandler({
    state, transport, videoBuffer,
    sendJson: () => {},
    cleanup: () => {},
  });
  t.after(() => handler.dispose());

  // Healthy empty downlink: large keyframe forwards and sends one video_received ACK.
  handler.handleFrame(conn, { display: 0, h264s: { frames: [{ key: true, data: new Uint8Array(200 * KiB) }] } });
  assert.equal(binaries.length, 1);
  assert.equal(acks.length, 1);
  assert.equal(acks[0].misc?.video_received, true);

  // Backed-up downlink (> VIDEO_RESUME_BYTES): frame still forwards under limit, but ACK is suppressed.
  ws.bufferedAmount = VIDEO_RESUME_BYTES + 16 * KiB;
  handler.handleFrame(conn, { display: 0, h264s: { frames: [{ key: false, data: new Uint8Array(16 * KiB) }] } });
  assert.equal(binaries.length, 2);
  assert.equal(acks.length, 1);

  // Congested downlink (> VIDEO_QUEUE_LIMIT_BYTES): frame is dropped and ACK is suppressed.
  ws.bufferedAmount = VIDEO_QUEUE_LIMIT_BYTES;
  handler.handleFrame(conn, { display: 0, h264s: { frames: [{ key: false, data: new Uint8Array(16 * KiB) }] } });
  assert.equal(binaries.length, 2);
  assert.equal(acks.length, 1);
});

test('quality updates only require a refresh when decoder negotiation changes', () => {
  const codecs = { h264: true, h265: false, vp8: true, vp9: true, av1: true, reported: true };
  assert.equal(decodingPreferenceChanged(codecs, 'auto', undefined), false);
  assert.equal(decodingPreferenceChanged(codecs, 'auto', 'auto'), false);
  assert.equal(decodingPreferenceChanged(codecs, 'auto', 'h264'), false);
  assert.equal(decodingPreferenceChanged(codecs, 'auto', 'h265'), false);
  assert.equal(decodingPreferenceChanged(codecs, 'auto', 'vp9'), true);
  assert.equal(decodingPreferenceChanged(codecs, 'auto', 'av1'), true);
  assert.equal(decodingPreferenceChanged(codecs, 'av1', 'auto'), true);
});

test('a large key draining at 8 Mbps retains the chain with bounded bytes and age', () => {
  const buffer = new GatewayVideoBuffer();
  const key = { display: 0, codec: 3, width: 1920, height: 1080, key: true, pts: 0n,
    data: new Uint8Array(1200 * KiB), gatewayUnixMs: 100n };
  const delta = { ...key, key: false, data: new Uint8Array(4 * KiB) };
  assert.equal(buffer.offer(key, 0, 0), true);
  let queued = key.data.length + 32;
  const sent: bigint[] = [];
  for (let i = 1; i <= 400; i++) {
    const now = i * 50;
    queued = Math.max(0, queued - 50_000);
    const write = (pts: bigint) => {
      sent.push(pts);
      queued += delta.data.length + 32;
      assert.ok(queued <= VIDEO_QUEUE_LIMIT_BYTES);
    };
    for (let held; (held = buffer.takeDrainedPacket(queued, now));) write(held.pts);
    if (buffer.offer({ ...delta, pts: BigInt(i) }, queued, now)) write(BigInt(i));
    assert.equal(buffer.shouldRequestRefresh(queued, now), false);
  }
  assert.deepEqual(sent, Array.from({ length: 400 }, (_, i) => BigInt(i + 1)));
  assert.equal(buffer.droppedFrames, 0);
  assert.equal(buffer.offer(key, 0, 21000), true);
  assert.equal(buffer.offer(delta, key.data.length, 21050), false);
  assert.equal(buffer.takeDrainedPacket(0, 21800), undefined);
  assert.equal(buffer.shouldRequestRefresh(0, 21800), true);
  assert.equal(buffer.droppedFrames, 1);
});

test('oversized keys alone cannot replenish the recovery budget', () => {
  const buffer = new GatewayVideoBuffer();
  for (let i = 0; i < 6; i++) {
    const now = i * 10000;
    assert.equal(buffer.shouldForward(0, true, 1200 * KiB, 0, now), true);
    assert.equal(buffer.shouldForward(0, false, KiB, VIDEO_QUEUE_LIMIT_BYTES, now + 1), false);
    assert.equal(buffer.shouldRequestRefresh(0, now + 2), i < 5);
  }
  buffer.shouldForward(0, true, 1200 * KiB, 0, 61000);
  assert.equal(buffer.shouldForward(0, false, KiB, 0, 61001), true);
  assert.equal(buffer.shouldForwardRefresh(0, 62001), true);
});

test('successful static desktop refreshes do not exhaust future requests or excuse missing replies', () => {
  const buffer = new GatewayVideoBuffer();
  for (let i = 0; i < 8; i++) {
    const now = i * 20000;
    assert.equal(buffer.shouldForwardRefresh(0, now), true);
    assert.equal(buffer.shouldForward(0, true, 1200 * KiB, 0, now + 100), true);
  }
  for (let i = 0; i < 6; i++) {
    assert.equal(buffer.shouldForwardRefresh(0, 160000 + i * 20000), i < 5);
  }
});

test('a complete received key is not charged against the remaining small inbound burst', () => {
  const buffer = new GatewayVideoBuffer('receive');
  const key = { display: 0, codec: 3, width: 1920, height: 1080, key: true, pts: 0n,
    data: new Uint8Array(1200 * KiB), gatewayUnixMs: 100n };
  assert.equal(buffer.offer(key, 12 * KiB, 0), true);
  for (const remaining of [8, 4, 0]) {
    assert.equal(buffer.shouldForward(0, false, 4 * KiB, remaining * KiB, 1), true);
  }
  assert.equal(buffer.droppedFrames, 0);
  assert.equal(buffer.needsRefresh, false);
});
