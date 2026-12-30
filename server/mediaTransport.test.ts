import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { zstdCompressSync } from 'node:zlib';
import test, { type TestContext } from 'node:test';
import type { WebSocket } from 'ws';
import { decodeAudioFrame } from '../shared/audio.ts';
import { decodeMessage, encodeMessage } from '../shared/protos.ts';
import { encodeBytesFrame, EncryptedFramedStream } from './bytesCodec.ts';
import { createWebSocketTransport } from './clientTransport.ts';
import { startHostPump } from './hostMessages.ts';
import type { ConnectedHost } from './rustdeskClient.ts';
import type { SessionState } from './sessionState.ts';
import { AUDIO_QUEUE_LIMIT_BYTES, GatewayVideoBuffer, VIDEO_QUEUE_LIMIT_BYTES } from './videoBuffer.ts';

for (const negotiated of [false, true]) {
  for (const congested of [false, true]) {
    test(`gateway media keeps format ordering, bounded audio and cursor compatibility: optimized=${negotiated}, congested=${congested}`, async t => {
      const stream = new EncryptedFramedStream(new Socket());
      t.after(() => stream.close());
      const state: SessionState = {
        phase: 'live', hostConn: null, resolutionDisplay: 0, sizes: [], sessionCodecs: undefined,
        preferredCodec: undefined, privacyImpl: '', audioRequested: true, audioAllowed: true,
        audioFormat: null, currentSize: { width: 0, height: 0 }, cursorIds: negotiated, audioBinary: negotiated,
      };
      const conn: ConnectedHost = { stream, route: 'direct', privacyAllowed: true, clipboardAllowed: true,
        restartAllowed: true, audioAllowed: true, peerInfo: { hostname: 'media-peer' }, username: 'test', encrypted: true };
      state.hostConn = conn;
      const packet = Uint8Array.from([0, 1, 255]);
      const packets = [
        encodeMessage({ misc: { audio_format: { sample_rate: 48000, channels: 2 } } }),
        encodeMessage({ audio_frame: { data: packet } }),
        encodeMessage({ audio_frame: { data: new Uint8Array(8193) } }),
        encodeMessage({ cursor_data: { id: 7, width: 1, height: 1, colors: zstdCompressSync(Buffer.alloc(4)) } }),
        encodeMessage({ cursor_id: 7 }),
        encodeMessage({ misc: { permission_info: { permission: 3, enabled: false } } }),
        encodeMessage({ audio_frame: { data: packet } }),
      ];
      t.mock.method(stream, 'next', async () => {
        if (!packets.length) { state.phase = 'closed'; return null; }
        return packets.shift()!;
      });
      const json: Array<Record<string, unknown>> = [];
      const binary: Uint8Array[] = [];
      const order: string[] = [];
      const transport = createWebSocketTransport({
        OPEN: 1,
        readyState: 1,
        bufferedAmount: congested ? AUDIO_QUEUE_LIMIT_BYTES : 0,
        send(data: string | Uint8Array) {
          if (data instanceof Uint8Array) { binary.push(data); order.push('binary'); }
        },
        close() {},
      } as unknown as WebSocket);
      await startHostPump(conn, {
        state, transport, videoBuffer: new GatewayVideoBuffer(),
        sendJson: message => { json.push(message); order.push(String(message.type)); },
        cleanup: () => { state.phase = 'closed'; },
      }, () => { throw new Error('This audio/cursor test must not produce video'); });
      assert.equal(binary.length, negotiated && !congested ? 1 : 0);
      assert.equal(json.filter(message => message.type === 'audioFrame').length, !negotiated && !congested ? 1 : 0);
      if (!congested) {
        assert.ok(order.indexOf('audioFormat') < order.indexOf(negotiated ? 'binary' : 'audioFrame'));
        if (negotiated) assert.deepEqual(decodeAudioFrame(binary[0]), packet);
        else assert.equal(json.find(message => message.type === 'audioFrame')?.packet, Buffer.from(packet).toString('base64'));
      }
      assert.equal(json.filter(message => message.type === 'cursorShape').length, negotiated ? 1 : 2);
      assert.equal(json.some(message => message.type === 'cursorId' && message.id === '7'), negotiated);
      assert.ok(json.some(message => message.type === 'audioDenied'));
    });
  }
}

test('audio continues flowing above the video cutoff and delayEcho bounces bounded TestDelay probes', async t => {
  const stream = new EncryptedFramedStream(new Socket());
  t.after(() => stream.close());
  const hostWrites: Uint8Array[] = [];
  t.mock.method(stream, 'sendRaw', async (data: Uint8Array) => { hostWrites.push(data); });
  const state: SessionState = {
    phase: 'live', hostConn: null, resolutionDisplay: 0, sizes: [], sessionCodecs: undefined,
    preferredCodec: undefined, privacyImpl: '', audioRequested: true, audioAllowed: true,
    audioFormat: null, currentSize: { width: 0, height: 0 }, audioBinary: true, delayEcho: true,
  };
  const conn: ConnectedHost = { stream, route: 'direct', privacyAllowed: true, clipboardAllowed: true,
    restartAllowed: true, audioAllowed: true, peerInfo: { hostname: 'qos-peer' }, username: 'test', encrypted: true };
  state.hostConn = conn;
  const audioPacket = Uint8Array.from([1, 2, 3]);
  const packets = [
    encodeMessage({ audio_frame: { data: audioPacket } }),
    ...Array.from({ length: 10 }, (_, index) => encodeMessage({
      test_delay: { time: index + 1, from_client: false, last_delay: 42, target_bitrate: 3763 },
    })),
  ];
  t.mock.method(stream, 'next', async () => {
    if (!packets.length) { state.phase = 'closed'; return null; }
    return packets.shift()!;
  });
  const json: Array<Record<string, unknown>> = [];
  const binary: Uint8Array[] = [];
  const transport = createWebSocketTransport({
    OPEN: 1,
    readyState: 1,
    bufferedAmount: VIDEO_QUEUE_LIMIT_BYTES + 64 * 1024,
    send(data: string | Uint8Array) {
      if (data instanceof Uint8Array) binary.push(data);
    },
    close() {},
  } as unknown as WebSocket);
  await startHostPump(conn, {
    // Above video cutoff (512 KiB) so video sheds, but below audio limit (768 KiB).
    state, transport, videoBuffer: new GatewayVideoBuffer(),
    sendJson: message => json.push(message),
    cleanup: () => { state.phase = 'closed'; },
  }, () => {});
  assert.equal(binary.length, 1);
  assert.deepEqual(decodeAudioFrame(binary[0]), audioPacket);
  // With delayEcho negotiated, gateway must NOT immediately echo TestDelay to host.
  assert.equal(hostWrites.length, 0);
  const probes = json.filter(message => message.type === 'delayProbe');
  assert.equal(probes.length, 10);
  assert.deepEqual(json.filter(m => m.type === 'targetBitrate').map(m => m.bps), [3_763_000]);
  assert.equal(state.pendingDelayProbes?.get(10)?.target_bitrate, 3763);
  assert.equal(state.pendingDelayProbes?.size, 8);
  assert.equal(state.pendingDelayProbes?.has(1), false);
  assert.equal(state.pendingDelayProbes?.has(2), false);
  assert.equal(state.pendingDelayProbes?.has(10), true);
});

function desktopFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 });
  const socket = new Socket();
  const stream = new EncryptedFramedStream(socket);
  t.after(() => stream.close());
  const conn: ConnectedHost = { stream, route: 'direct', privacyAllowed: true, clipboardAllowed: true,
    restartAllowed: true, audioAllowed: true, peerInfo: {}, username: 'test', encrypted: true };
  const state: SessionState = {
    phase: 'live', hostConn: conn, resolutionDisplay: 0, sizes: [], sessionCodecs: undefined,
    preferredCodec: undefined, privacyImpl: '', audioRequested: false, audioAllowed: true,
    audioFormat: null, currentSize: { width: 1280, height: 720 }, delayEcho: true,
  };
  const replies: Record<string, unknown>[] = [];
  const ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, send() {}, close() {} };
  const transport = createWebSocketTransport(ws as unknown as WebSocket);
  const videoBuffer = new GatewayVideoBuffer();
  const start = () => startHostPump(conn, {
    state, transport, videoBuffer,
    sendJson: message => replies.push(message),
    cleanup: () => { state.phase = 'closed'; stream.close(); },
  }, () => {});
  return { socket, stream, state, replies, ws, videoBuffer, start };
}

test('a failed delay reply after EOF preserves the final file block and completion in order', async t => {
  const { socket, stream, state, videoBuffer, ws } = desktopFixture(t);
  const conn = state.hostConn!;
  conn.fileTransferSession = true;
  state.delayEcho = false;
  const events: string[] = [];
  const transport = createWebSocketTransport(ws as unknown as WebSocket);
  transport.sendControlReliable = async payload => {
    assert.ok(!(payload instanceof Uint8Array));
    events.push(String(payload.action));
  };
  for (const msg of [
    { test_delay: { time: 1 } },
    { file_response: { block: { id: 1, data: Uint8Array.of(1) } } },
    { file_response: { done: { id: 1 } } },
  ]) socket.emit('data', encodeBytesFrame(encodeMessage(msg)));
  socket.emit('close');
  await startHostPump(conn, {
    state, transport, videoBuffer,
    sendJson: message => { if (message.state === 'error') events.push(String(message.code)); },
    cleanup: () => { state.phase = 'closed'; stream.close(); },
  }, () => {});
  assert.deepEqual(events, ['block', 'done', 'CONNECTION_CLOSED']);
});

test('a static desktop stays live on host traffic and times out after three unanswered probes', async t => {
  const { socket, stream, state, replies, start } = desktopFixture(t);
  const probes: Buffer[] = [];
  t.mock.method(stream, 'sendRaw', async (data: Buffer) => { probes.push(data); });
  const pump = start();
  const tick = () => t.mock.timers.tick(15_000);
  for (const reply of ['echo', 'cursor']) {
    tick();
    tick();
    assert.equal(probes.length, 2);
    const probe = probes.at(-1)!;
    assert.equal(decodeMessage(probe).test_delay?.from_client, true);
    const data = reply === 'echo' ? probe : encodeMessage({ cursor_position: { x: 10, y: 20 } });
    socket.emit('data', encodeBytesFrame(data));
    await new Promise(resolve => setImmediate(resolve));
    probes.length = 0;
  }
  tick();
  tick();
  tick();
  assert.equal(state.phase, 'live');
  assert.equal(probes.length, 3);
  tick();
  assert.equal(state.phase, 'closed');
  await pump;
  assert.equal(replies.at(-1)?.code, 'TIMEOUT');
  assert.equal(replies.at(-1)?.stage, 'session');
  tick();
  assert.equal(probes.length, 3);
});

test('a failed host probe closes the session once and stops further probes', async t => {
  const { stream, state, replies, start } = desktopFixture(t);
  const write = t.mock.method(stream, 'sendRaw', async () => { throw new Error('host closed the connection'); });
  const pump = start();
  t.mock.timers.tick(15_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.phase, 'closed');
  await pump;
  t.mock.timers.tick(15_000);
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual(replies.filter(m => m.state === 'error').map(m => m.code), ['CONNECTION_CLOSED']);
});

test('desktop gateway reports queue changes without diagnostics and expires stale RTT', async t => {
  const { stream, state, replies, ws, videoBuffer, start } = desktopFixture(t);
  const stats = () => replies.filter(m => m.type === 'videoStats').map(m => m.gatewayVideo);
  const delays = [40, 320, 42, 330, 340];
  const next = stream.next.bind(stream);
  t.mock.method(stream, 'next', async () => delays.length
    ? encodeMessage({ test_delay: { last_delay: delays.shift(), target_bitrate: 2500 } }) : next());
  const pump = start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(replies.filter(m => m.type === 'rtt').map(m => m.pacingMs), [0, 40, 42, 42, 330]);
  t.mock.timers.tick(250);
  assert.deepEqual(stats(), []);
  ws.bufferedAmount = VIDEO_QUEUE_LIMIT_BYTES;
  videoBuffer.shouldForward(0, false, 100, ws.bufferedAmount);
  t.mock.timers.tick(250);
  t.mock.timers.tick(250);
  assert.deepEqual(stats(), [{ queuedBytes: VIDEO_QUEUE_LIMIT_BYTES, droppedFrames: 1, recovering: true }]);
  ws.bufferedAmount = 0;
  videoBuffer.shouldForward(0, true, 100, 0);
  t.mock.timers.tick(250);
  assert.deepEqual(stats().at(-1), { queuedBytes: 0, droppedFrames: 1, recovering: false });
  // A final diagnostics pong can be the only observer of a brief backlog.
  videoBuffer.reportStats(300 * 1024);
  t.mock.timers.tick(250);
  assert.equal(stats().length, 3);
  assert.deepEqual(stats().at(-1), { queuedBytes: 0, droppedFrames: 1, recovering: false });
  t.mock.timers.tick(3750);
  assert.deepEqual(replies.filter(m => m.type === 'targetBitrate').map(m => m.bps), [2_500_000, null]);
  assert.deepEqual(replies.at(-1), { type: 'rtt', ms: 0, pacingMs: 0 });

  state.phase = 'closed';
  stream.close();
  await pump;
  ws.bufferedAmount = VIDEO_QUEUE_LIMIT_BYTES;
  t.mock.timers.tick(1000);
  assert.equal(stats().length, 3);
});
