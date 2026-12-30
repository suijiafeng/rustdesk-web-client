import { CursorPublisher, CursorShapes } from '../shared/cursor.ts';
import { zstdCompressSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import test, { type TestContext } from 'node:test';
import type { WebSocket } from 'ws';
import { EncryptedFramedStream } from './bytesCodec.ts';
import { createClientMessageHandler } from './clientMessages.ts';
import { createWebSocketTransport } from './clientTransport.ts';
import { parseConnectInput } from '../shared/connectMessage.ts';
import { selectCodecs } from '../shared/control.ts';
import { BoolOptionValues, ClipboardFormatValues, decodeMessage } from '../shared/protos.ts';
import type { ConnectedHost } from './rustdeskClient.ts';
import type { SessionState } from './sessionState.ts';
import { GatewayVideoBuffer } from './videoBuffer.ts';

function fixture(t: TestContext, phase: SessionState['phase'] = 'live') {
  const stream = new EncryptedFramedStream(new Socket());
  t.after(() => stream.close());
  const replies: Record<string, unknown>[] = [];
  const writes: ReturnType<typeof decodeMessage>[] = [];
  const effects: string[] = [];
  const sendRaw = t.mock.method(stream, 'sendRaw', async (data: Uint8Array) => {
    writes.push(decodeMessage(data));
    effects.push('host');
  });
  const conn: ConnectedHost = {
    stream, route: 'direct', privacyAllowed: true, clipboardAllowed: true, restartAllowed: true, audioAllowed: true,
    peerInfo: { platform: 'Linux', version: '1.5.3', features: { privacy_mode: true } },
    username: 'test', encrypted: true,
  };
  const state: SessionState = {
    phase, hostConn: phase === 'live' ? conn : null, resolutionDisplay: 0,
    sizes: [{ width: 1280, height: 720 }], sessionCodecs: selectCodecs(), preferredCodec: 'vp8',
    privacyImpl: 'test-impl', audioRequested: false, audioAllowed: true,
    audioFormat: { sampleRate: 48000, channels: 2 }, currentSize: { width: 1280, height: 720 },
  };
  const closed: boolean[] = [];
  let deadlineCleared = 0;
  const videoBuffer = new GatewayVideoBuffer();
  const transport = createWebSocketTransport({
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send(data: string | Uint8Array) {
      if (data instanceof Uint8Array) throw new Error('Client messages must not send binary browser frames');
    },
    close() {},
  } as unknown as WebSocket);
  const handler = createClientMessageHandler({
    state, transport, videoBuffer,
    sendJson: reply => { replies.push(reply); effects.push(String(reply.type)); },
    cleanup: notify => { closed.push(notify); state.phase = 'closed'; },
    config: { token: 'test-token' }, connectionSignal: new AbortController().signal,
    clearConnectDeadline: () => { deadlineCleared++; },
    startHostPump: async () => { throw new Error('This fixture must not start a host connection'); },
  });
  return {
    state, conn, replies, writes, effects, sendRaw, closed, videoBuffer,
    deadlineCleared: () => deadlineCleared,
    send: (message: unknown, binary = false) => handler(Buffer.from(JSON.stringify(message)), binary),
  };
}

test('the refresh command cannot bypass video recovery or duplicate a recent request', async t => {
  const f = fixture(t);
  f.videoBuffer.shouldForward(0, false, 100, 1024 * 1024);
  await f.send({ type: 'refresh' });
  assert.equal(f.writes.length, 0);
  f.videoBuffer.shouldForward(0, true, 100, 0);
  // Viewing a desktop does not require permission to control its keyboard/mouse.
  f.conn.keyboardAllowed = false;
  await f.send({ type: 'refresh' });
  await f.send({ type: 'refresh' });
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].misc?.refresh_video, true);
});

test('dispatch preserves pre-auth messages, connecting gates and duplicate-connect errors', async t => {
  const f = fixture(t, 'awaiting-connect');
  await f.send({ type: 'ping', seq: 3 });
  assert.equal(f.replies.at(-1)?.type, 'pong');
  assert.equal(f.replies.at(-1)?.gatewayVideo, undefined);
  await f.send({ type: 'mouse', x: 1 });
  assert.equal(f.replies.at(-1)?.message, 'send a connect message first');
  f.state.phase = 'connecting';
  const count = f.replies.length;
  await f.send({ type: 'audio', enabled: true });
  assert.equal(f.replies.length, count);
  assert.equal(f.state.audioRequested, false);
  await f.send({ type: 'connect' });
  assert.equal(f.replies.at(-1)?.message, 'already connected');
  await f.send({ type: 'disconnect' });
  assert.deepEqual(f.closed, [true]);
  await f.send({ type: 'ping' });
  assert.equal(f.replies.at(-1)?.message, 'already connected');
  assert.equal(f.writes.length, 0);
});

test('connect still validates the gateway token before dialing', async t => {
  const f = fixture(t, 'awaiting-connect');
  await f.send({ type: 'connect', token: 'wrong-token' });
  assert.equal(f.deadlineCleared(), 1);
  assert.match(String(f.replies.at(-1)?.detail), /token is missing or incorrect/);
  assert.deepEqual(f.closed, [false]);
  assert.equal(f.writes.length, 0);
});

test('older desktop and file clients can submit saved URLs without forwarding paths or queries', () => {
  for (const fileTransfer of [true, false]) {
    const target = {
      type: 'connect', mode: 'id', peerId: '123456789', fileTransfer, password: ' 密码 ',
      idServer: 'https://rd_server.example:21116/private?query=1', relayServer: 'relay.example：21117/',
    } as const;
    assert.deepEqual(parseConnectInput(target), {
      ...target, idServer: 'rd_server.example:21116', relayServer: 'relay.example:21117',
    });
  }
});

test('connection input is checked before dialing or claiming a session', async t => {
  const id = { type: 'connect', mode: 'id', peerId: 'workstation-01', idServer: 'example.test', token: 'test-token' } as const;
  const direct = { type: 'connect', mode: 'direct', host: '127.0.0.1', port: 21118, token: 'test-token' } as const;
  assert.ok(parseConnectInput({ ...id, password: '', fileTransfer: true }));
  assert.ok(parseConnectInput({ ...id, idServer: '[::1]:21116', relayServer: 'relay.test:21117' }));
  assert.equal(parseConnectInput({ ...id, preferRelay: true })?.preferRelay, true);
  assert.equal(parseConnectInput({ ...id, fileTransfer: true, preferRelay: false })?.preferRelay, false);
  assert.ok(parseConnectInput({ ...direct, password: ' pass ', media: { audioBinary: true } }));
  for (const message of [
    { ...id, mode: 'unknown' }, { ...id, username: 'private' }, { ...id, password: ['private'] },
    { ...id, clientId: {} }, { ...id, peerId: 'invalid id' }, { ...id, idServer: 'a:65536' },
    { ...id, peerId: null }, { ...id, peerId: '123 456' }, { ...id, idServer: 'https://user@example.test/private' },
    { ...id, relayServer: 'relay.test:0/path' }, { ...id, idServer: 'example.test\n' }, { ...direct, host: ' box' },
    { ...id, relayServer: 'a:0' }, { ...id, key: 'wrong' }, { ...id, forceRelay: 'false' },
    { ...id, preferRelay: 'false' }, { ...id, preferRelay: 1 }, { ...id, preferRelay: null },
    { ...direct, preferRelay: true }, { ...direct, preferRelay: false },
    { ...direct, quality: 'high' }, { ...direct, fps: '25' }, { ...direct, customQuality: 99 },
    { ...direct, fps: 9 }, { ...id, fps: 61 },
    { ...direct, port: '22' }, { ...direct, port: 0 }, { ...direct, host: 'box:22' },
    { ...direct, host: 42 }, { ...direct, media: { audioBinary: 'yes' } }, { ...direct, fileTransfer: 1 },
    { ...direct, password: 'private'.repeat(150) }, { ...direct, peerId: 'unexpected' },
  ]) {
    const f = fixture(t, 'awaiting-connect');
    await f.send(message);
    assert.equal(f.replies.length, 1);
    assert.equal(f.replies[0].code, 'INVALID_REQUEST');
    assert.equal(f.replies[0].stage, 'input');
    assert.equal(JSON.stringify(f.replies).includes('private'), false);
    assert.deepEqual(f.closed, [false]);
    assert.equal(f.writes.length, 0);
  }
});

test('live messages validate fields before changing state, scheduling work or writing to a host', async t => {
  const f = fixture(t);
  f.conn.peerInfo.displays = [{}, {}];
  let resumed = false;
  f.state.fileWindow = { seq: 1, resume: () => { resumed = true; } };
  f.state.delayEcho = true;
  f.state.pendingDelayProbes = new Map([[1, { time: '12345' }]]);
  for (const message of [
    { type: 'ping', seq: '1' }, { type: 'ping', clientTs: -1 }, { type: 'disconnect', extra: 'private' },
    { type: 'privacy', enabled: 1 }, { type: 'audio', enabled: 'true' }, { type: 'followWindow', enabled: null },
    { type: 'lockAfterSessionEnd', enabled: [] }, { type: 'restart', extra: 'private' },
    { type: 'delayAck', id: 1, extra: true }, { type: 'fileWindowAck', seq: 1, extra: true },
    { type: 'mouse', action: 'move', x: '42', y: 0 }, { type: 'mouse', action: 'down', x: 1, y: 0 },
    { type: 'mouse', action: 'wheel', x: 0, y: 1.5 }, { type: 'mouse', action: 'other', x: 0, y: 0 },
    { type: 'mouse', action: 'up', button: 'other', x: 0, y: 0 }, { type: 'mouse', action: 'move', x: 2 ** 31, y: 0 },
    { type: 'key', action: 'press', control: 'constructor' }, { type: 'key', action: 'down', control: 'CtrlAltDel' },
    { type: 'key', action: 'down', chr: 'ab' }, { type: 'key', action: 'down', control: 'Tab', chr: 'x' },
    { type: 'key', action: 'hold', chr: 'x' }, { type: 'key', action: 'up', chr: 'x', modifiers: ['Enter'] },
    { type: 'key', action: 'down', mode: 'map', rawCode: -1 }, { type: 'key', action: 'down', mode: 'map', rawCode: '1' },
    { type: 'clipboard', text: 'private\0text' }, { type: 'clipboard', text: '你'.repeat(90_000) },
    { type: 'clipboard', text: 'private', filename: 'private' }, { type: 'text', text: 'x', enabled: true },
    { type: 'switchDisplay', display: '1' }, { type: 'switchDisplay', display: 2 }, { type: 'captureDisplay', display: 2 },
    { type: 'resolution', display: 0, width: '1280', height: 720 }, { type: 'quality' }, { type: 'quality', fps: 61 },
    { type: 'quality', codec: 'vp9', fps: '20' }, { type: 'quality', trueColor: 'false' }, { type: 'quality', quality: 'other' },
  ]) {
    await f.send(message);
    assert.equal(f.replies.length, 1, message.type);
    const reply = f.replies.pop()!;
    assert.equal(reply.code, 'INVALID_REQUEST', message.type);
    assert.equal(reply.stage, 'input');
    assert.equal(JSON.stringify(reply).includes('private'), false);
  }
  assert.equal(f.writes.length, 0);
  assert.equal(f.state.audioRequested, false);
  assert.equal(f.state.preferredCodec, 'vp8');
  assert.equal(f.state.pendingDelayProbes.size, 1);
  assert.equal(resumed, false);
  assert.deepEqual(f.closed, []);
  await f.send({ type: 'ping', seq: 1, clientTs: 123.45 });
  assert.equal(f.replies.at(-1)?.clientTs, 123.45);
  await f.send({ type: 'mouse', action: 'move', x: -1200, y: 24 });
  await f.send({ type: 'key', action: 'down', mode: 'map', rawCode: 0, modifiers: ['Meta'] });
  await f.send({ type: 'key', action: 'press', chr: '🌐' });
  await f.send({ type: 'switchDisplay', display: 1 });
  assert.equal(f.writes[0].mouse_event?.x, -1200);
  assert.ok(f.writes[1].key_event);
  assert.equal(f.writes[2].key_event?.chr, 0x1f310);
  assert.equal(f.writes[3].misc?.switch_display?.display, 1);
});

test('the gateway stops keyboard, text and queued pointer input when the host disables controls', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  let queued = 300 * 1024;
  Object.defineProperty(f.conn.stream, 'sendQueueBytes', { get: () => queued });
  await f.send({ type: 'mouse', action: 'move', x: 10, y: 20 });
  f.conn.keyboardAllowed = false;
  queued = 0;
  t.mock.timers.tick(100);
  await f.send({ type: 'mouse', action: 'down', button: 'left', x: 10, y: 20 });
  await f.send({ type: 'key', action: 'press', control: 'Enter' });
  await f.send({ type: 'text', text: 'private' });
  await f.send({ type: 'mouse', action: 'up', button: 'left', x: 10, y: 20 });
  await f.send({ type: 'key', action: 'up', control: 'Enter' });
  assert.equal(f.writes.length, 0);
  f.conn.keyboardAllowed = true;
  await f.send({ type: 'key', action: 'press', control: 'Enter' });
  assert.equal(f.writes.length, 1);
});

test('only bounded Unicode text chunks reach the remote keyboard', async t => {
  const f = fixture(t);
  for (const type of ['text', 'key']) {
    for (const text of [123, ['hello'], '', '\ud800', 'a\0b', 'x'.repeat(65), '😀'.repeat(65)]) {
      await f.send({ type, text });
    }
  }
  assert.equal(f.writes.length, 0);
  const chunk = '你好\n' + '😀'.repeat(61);
  await f.send({ type: 'text', text: chunk });
  assert.equal(f.writes[0].key_event?.seq, chunk);
});

test('unknown and prototype message types cannot dispatch handlers', async t => {
  const f = fixture(t);
  for (const type of ['unknown', '__proto__', 'constructor', 'toString', 'hasOwnProperty']) await f.send({ type });
  await f.send({ type: 'disconnect' }, true);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.closed, []);
  await f.send({ type: 'text', text: 'hello' });
  assert.equal(f.writes[0].key_event?.seq, 'hello');
});

test('desktop idle controls update the host stream but never enter a file session', async t => {
  const f = fixture(t);
  await f.send({ type: 'quality', fps: 5 });
  await f.send({ type: 'captureDisplay', display: null });
  await f.send({ type: 'keepAlive' });
  await f.send({ type: 'captureDisplay', display: 0 });
  assert.equal(f.writes[0].misc?.option?.custom_fps, 5);
  assert.ok(f.writes[1].misc?.capture_displays, 'an empty CaptureDisplays must survive encoding');
  assert.deepEqual(f.writes[1].misc.capture_displays.set ?? [], []);
  assert.equal(f.writes[2].test_delay?.from_client, true);
  assert.deepEqual(f.writes[3].misc?.capture_displays?.set, [0]);
  for (const display of [-1, 2.5, '0', undefined, 2 ** 31]) await f.send({ type: 'captureDisplay', display });
  f.conn.fileTransferSession = true;
  await f.send({ type: 'captureDisplay', display: null });
  await f.send({ type: 'keepAlive' });
  assert.equal(f.writes.length, 4);
  assert.equal(f.replies.at(-1)?.type, 'error');
});

test('audio retains permission checks, format-before-control ordering and nonblocking forwarding', { timeout: 2000 }, async t => {
  const f = fixture(t);
  f.state.audioAllowed = false;
  await f.send({ type: 'audio', enabled: true });
  assert.deepEqual(f.effects, ['audioDenied']);
  assert.equal(f.state.audioRequested, false);
  f.state.audioAllowed = true;
  f.effects.length = 0;
  await f.send({ type: 'audio', enabled: true });
  assert.deepEqual(f.effects, ['audioFormat', 'host']);
  assert.equal(f.writes[0].misc?.option?.disable_audio, BoolOptionValues.No);
  f.sendRaw.mock.mockImplementation(() => new Promise<void>(() => {}));
  await f.send({ type: 'audio', enabled: false });
  assert.equal(f.state.audioRequested, false);
});

test('legacy clipboard images never reach the host or clear its clipboard', async t => {
  const f = fixture(t);
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await f.send({ type: 'clipboard', image });
  await f.send({ type: 'clipboard', image, text: '' });
  assert.equal(f.writes.length, 0);

  await f.send({ type: 'clipboard', image, text: 'caption' });
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].clipboard?.format ?? 0, ClipboardFormatValues.Text);
  assert.deepEqual(f.writes[0].clipboard?.content, Buffer.from('caption'));
});

test('clipboard and privacy keep their permission checks and restart waits for its send result', async t => {
  const f = fixture(t);
  f.conn.clipboardAllowed = false;
  await f.send({ type: 'clipboard', text: 'secret' });
  f.conn.privacyAllowed = false;
  await f.send({ type: 'privacy', enabled: true });
  assert.equal(f.writes.length, 0);
  assert.deepEqual(f.replies.at(-1), { type: 'privacyResult', failed: true, lockRelease: 'rejected' });
  f.conn.clipboardAllowed = true;
  await f.send({ type: 'clipboard', text: 'hello' });
  assert.deepEqual(f.writes[0].clipboard?.content, Buffer.from('hello'));
  f.conn.privacyAllowed = true;
  await f.send({ type: 'privacy', enabled: true });
  assert.equal(f.writes[1].misc?.option?.lock_after_session_end, BoolOptionValues.Yes);
  assert.equal(f.writes[2].misc?.toggle_privacy_mode?.impl_key, 'test-impl');
  await f.send({ type: 'lockAfterSessionEnd', enabled: false });
  assert.equal(f.writes.at(-1)?.misc?.option?.lock_after_session_end, BoolOptionValues.Yes, 'preferences must not disarm privacy lock');
  f.conn.keyboardAllowed = false;
  const before = f.writes.length;
  await f.send({ type: 'privacy', enabled: true });
  assert.equal(f.writes.length, before, 'host keyboard denial prevents new privacy/lock request');
  f.conn.keyboardAllowed = true;

  let finish!: () => void;
  f.sendRaw.mock.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  const pending = f.send({ type: 'restart' });
  assert.equal(f.replies.some(reply => reply.type === 'restartResult'), false);
  finish();
  await pending;
  assert.deepEqual(f.replies.at(-1), { type: 'restartResult', sent: true });
});

test('a host-confirmed display can resume capture and change resolution before the monitor list refreshes', async t => {
  const f = fixture(t);
  f.conn.peerInfo.displays = [{}];
  f.state.resolutionDisplay = 1;
  await f.send({ type: 'captureDisplay', display: 1 });
  await f.send({ type: 'resolution', display: 1, width: 1280, height: 720 });
  assert.deepEqual(f.writes[0].misc?.capture_displays?.set, [1]);
  assert.equal(f.writes[1].misc?.change_display_resolution?.display, 1);
  assert.equal(f.replies.length, 0);

  await f.send({ type: 'resolution', display: 1, width: 800, height: 600 });
  assert.match(String(f.replies.at(-1)?.message), /does not offer/);
  await f.send({ type: 'switchDisplay', display: 1 });
  await f.send({ type: 'captureDisplay', display: 2 });
  f.state.resolutionDisplay = 0;
  await f.send({ type: 'captureDisplay', display: 1 });
  assert.deepEqual(f.replies.slice(1).map(reply => reply.code), ['INVALID_REQUEST', 'INVALID_REQUEST', 'INVALID_REQUEST']);
  assert.equal(f.writes.length, 2);
});

test('resolution validates offered sizes and keeps legacy versus modern wire messages', async t => {
  const f = fixture(t);
  await f.send({ type: 'resolution', display: 1, width: 1280, height: 720 });
  assert.equal(f.writes.length, 0);
  assert.match(String(f.replies.at(-1)?.message), /does not offer/);
  await f.send({ type: 'resolution', display: 0, width: 1280, height: 720 });
  assert.equal(f.writes[0].misc?.change_display_resolution?.resolution?.width, 1280);
  f.conn.peerInfo.version = '1.2.3';
  await f.send({ type: 'resolution', display: 0, width: 1280, height: 720 });
  assert.equal(f.writes[1].misc?.change_resolution?.width, 1280);
});

test('quality sends decoder changes before refresh and forwarding failures close the session', async t => {
  const f = fixture(t);
  await f.send({ type: 'quality', codec: 'vp8', quality: 'balanced' });
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].misc?.option?.supported_decoding, undefined);
  await f.send({ type: 'quality', codec: 'vp9', quality: 'best' });
  assert.equal(f.writes.length, 3);
  assert.ok(f.writes[1].misc?.option?.supported_decoding);
  assert.equal(f.writes[2].misc?.refresh_video, true);
  assert.equal(f.state.preferredCodec, 'vp9');
  f.sendRaw.mock.mockImplementation(async () => { throw new Error('write failed'); });
  await f.send({ type: 'text', text: 'hello' });
  assert.equal(f.replies.at(-1)?.state, 'error');
  assert.deepEqual(f.closed, [false]);
});

test('continuous quality updates preserve FPS, switch back to presets and reject invalid values without closing', async t => {
  const f = fixture(t);
  await f.send({ type: 'quality', quality: 'custom', customQuality: 100, fps: 25 });
  assert.equal(f.writes[0].misc?.option?.image_quality ?? 0, 0);
  assert.equal(f.writes[0].misc?.option?.custom_image_quality, 50 * 256);
  assert.equal(f.writes[0].misc?.option?.custom_fps, 25);
  await f.send({ type: 'quality', quality: 'best', customQuality: 100, fps: 25 });
  assert.equal(f.writes[1].misc?.option?.image_quality, 4);
  assert.equal(f.writes[1].misc?.option?.custom_image_quality, undefined);
  await f.send({ type: 'quality', quality: 'custom', customQuality: 201, codec: 'vp9' });
  assert.equal(f.writes.length, 2);
  assert.equal(f.state.preferredCodec, 'vp8');
  assert.match(String(f.replies.at(-1)?.message), /even percentage/);
  assert.deepEqual(f.closed, []);
});

test('receiver FPS feedback preserves quality and codec without requesting another keyframe', async t => {
  const f = fixture(t);
  await f.send({ type: 'quality', fps: 18 });
  assert.equal(f.writes.length, 1, 'FPS feedback sends one option message and no refresh');
  const option = f.writes[0].misc?.option;
  assert.ok(option);
  assert.equal(option.custom_fps, 18);
  assert.equal(option.image_quality ?? 0, 0, 'NotSet leaves native image quality unchanged');
  assert.equal(option.custom_image_quality, undefined);
  assert.equal(option.supported_decoding, undefined);
  assert.equal(f.state.preferredCodec, 'vp8');
});


test('session-end lock settings reach the host before disconnect and reject non-boolean values', async t => {
  const f = fixture(t);
  await f.send({ type: 'lockAfterSessionEnd', enabled: true });
  assert.equal(f.writes[0].misc?.option?.lock_after_session_end, BoolOptionValues.Yes);
  await f.send({ type: 'lockAfterSessionEnd', enabled: false });
  assert.equal(f.writes[1].misc?.option?.lock_after_session_end, BoolOptionValues.No);
  await f.send({ type: 'lockAfterSessionEnd', enabled: 'true' });
  assert.equal(f.writes.length, 2);
  await f.send({ type: 'disconnect' });
  assert.deepEqual(f.closed, [true]);
  assert.equal(f.writes.length, 2, 'disconnect does not race a final synthetic LockScreen key');
});


test('cursor recovery only sends cached bitmaps to clients that negotiated IDs', async t => {
  const f = fixture(t);
  f.state.cursorPublisher = new CursorPublisher(new CursorShapes(), true);
  f.state.cursorPublisher.update({ id: '7', width: 1, height: 1, colors: zstdCompressSync(Buffer.alloc(4)) });
  await f.send({ type: 'cursorRequest', id: '7' });
  assert.equal(f.replies.length, 0);
  f.state.cursorIds = true;
  await f.send({ type: 'cursorRequest', id: '7' });
  assert.equal(f.replies.at(-1)?.type, 'cursorShape');
  assert.equal(f.replies.at(-1)?.id, '7');
  assert.ok(f.replies.at(-1)?.shape);
  await f.send({ type: 'cursorRequest', id: 'unknown' });
  assert.equal(f.replies.at(-1)?.shape, null);
  await f.send({ type: 'cursorRequest', id: 'x'.repeat(129) });
  assert.equal(f.replies.at(-1)?.code, 'INVALID_REQUEST');
});

test('delayAck echoes a pending host TestDelay probe once and ignores unknown or replayed IDs', async t => {
  const f = fixture(t);
  const probe = { time: '123456', from_client: false, last_delay: 25 };
  f.state.pendingDelayProbes = new Map([[1, probe]]);
  await f.send({ type: 'delayAck', id: 1 });
  assert.equal(f.writes.length, 0, 'unnegotiated sessions ignore delayAck');
  f.state.delayEcho = true;
  await f.send({ type: 'delayAck', id: 999 });
  await f.send({ type: 'delayAck', id: -1 });
  assert.equal(f.writes.length, 0);
  await f.send({ type: 'delayAck', id: 1 });
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].test_delay?.time, '123456');
  assert.equal(Boolean(f.writes[0].test_delay?.from_client), false);
  await f.send({ type: 'delayAck', id: 1 });
  assert.equal(f.writes.length, 1, 'replayed delayAck IDs must not echo twice');
});

test('mouse moves are shed under host send-queue pressure while clicks still forward and final resting move flushes on drain', async t => {
  const { SEND_PRESSURE_BYTES } = await import('./bytesCodec.ts');
  const f = fixture(t);
  let queued = SEND_PRESSURE_BYTES + 1;
  Object.defineProperty(f.conn.stream, 'sendQueueBytes', { get: () => queued, configurable: true });
  await f.send({ type: 'mouse', action: 'move', x: 10, y: 20 });
  assert.equal(f.writes.length, 0);
  await f.send({ type: 'mouse', action: 'down', button: 'left', x: 10, y: 20 });
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].mouse_event?.x, 10);

  // Burst of shed moves while congested coalesces to the final resting coordinate once drained
  await f.send({ type: 'mouse', action: 'move', x: 100, y: 120 });
  await f.send({ type: 'mouse', action: 'move', x: 240, y: 360 });
  assert.equal(f.writes.length, 1);
  queued = 0;
  await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(f.writes.length, 2);
  assert.equal(f.writes[1].mouse_event?.x, 240);
  assert.equal(f.writes[1].mouse_event?.y, 360);
});

test('keyboard and text input follow the last pending position under host pressure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  let queued = 1024 * 1024;
  Object.defineProperty(f.conn.stream, 'sendQueueBytes', { get: () => queued });
  await f.send({ type: 'mouse', action: 'move', x: 10, y: 1 });
  await f.send({ type: 'mouse', action: 'move', x: 20, y: 1 });
  await f.send({ type: 'key', action: 'press', control: 'Enter' });
  await f.send({ type: 'mouse', action: 'move', x: 30, y: 1 });
  await f.send({ type: 'text', text: 'hello' });
  queued = 0;
  t.mock.timers.tick(100);
  assert.deepEqual(f.writes.map(m => m.mouse_event?.x ?? m.key_event?.seq ?? 'key'), [20, 'key', 30, 'hello']);
});

test('a wheel event under pressure follows only the latest cursor location', async t => {
  const f = fixture(t);
  Object.defineProperty(f.conn.stream, 'sendQueueBytes', { value: 1024 * 1024, configurable: true });
  await f.send({ type: 'mouse', action: 'move', x: 40, y: 20 });
  await f.send({ type: 'mouse', action: 'move', x: 800, y: 600 });
  await f.send({ type: 'mouse', action: 'wheel', x: 0, y: 1 });
  assert.deepEqual(f.writes.map(m => [m.mouse_event?.x ?? 0, m.mouse_event?.y]), [[800, 600], [0, 1]]);
});

test('unexpected handler errors are caught instead of rejecting the WebSocket listener', async t => {
  const f = fixture(t);
  f.state.cursorIds = true;
  f.state.cursorPublisher = {
    select: () => { throw new Error('unexpected cursor lookup failure'); },
    clear: () => {},
  } as unknown as CursorPublisher;
  await assert.doesNotReject(() => f.send({ type: 'cursorRequest', id: 'abc' }));
  assert.equal(f.replies.at(-1)?.type, 'error');
  assert.equal(f.replies.at(-1)?.stage, 'input');
  assert.match(String(f.replies.at(-1)?.message), /unexpected cursor lookup failure/);
});

test('privacy control requests are serialized and keep lockAfterSessionEnd before toggle_privacy_mode', async t => {
  const f = fixture(t);
  f.conn.peerInfo = { version: '1.5.3', features: { privacy_mode: true } };
  f.conn.privacyAllowed = true;
  f.conn.keyboardAllowed = true;
  const resolvers: Array<() => void> = [];
  const originalSendRaw = f.conn.stream.sendRaw.bind(f.conn.stream);
  f.conn.stream.sendRaw = (bytes: Uint8Array) => {
    void originalSendRaw(bytes);
    return new Promise<void>(resolve => resolvers.push(resolve));
  };

  const first = f.send({ type: 'privacy', enabled: true });
  const second = f.send({ type: 'privacy', enabled: false });
  // Release each write in order as privacyQueue serializes them.
  for (let expected = 1; expected <= 3; expected++) {
    while (resolvers.length < 1) await Promise.resolve();
    resolvers.shift()!();
    await Promise.resolve();
  }
  await Promise.all([first, second]);

  assert.deepEqual(
    f.writes.map(m => m.misc?.option?.lock_after_session_end !== undefined
      ? `lock:${m.misc.option.lock_after_session_end}`
      : `privacy:${Boolean(m.misc?.toggle_privacy_mode?.on)}`),
    ['lock:2', 'privacy:true', 'privacy:false'],
  );
  assert.equal(f.state.privacyLockOpening, false);
});

test('buildQualityControlMessage remembers codec and trueColor even when refreshVideo is false', async () => {
  const { buildQualityControlMessage } = await import('../shared/hostSession.ts');
  const { selectCodecs } = await import('../shared/control.ts');
  const codecs = selectCodecs({
    vp8: true, vp9: true, h264: true, h265: false, av1: false, reported: true, i444: { vp9: true, av1: false },
  });
  const state = { sessionCodecs: codecs, preferredCodec: 'auto', trueColor: false };
  // Pin h264 when auto already selects h264 -> refreshVideo is false, yet preferredCodec must update.
  const pin = buildQualityControlMessage(state, { type: 'quality', quality: 'balanced', fps: 30, codec: 'h264' }, () => {});
  assert.ok(pin);
  assert.equal(pin.refreshVideo, false);
  assert.equal(state.preferredCodec, 'h264');

  // Enabling trueColor while h264 is pinned keeps h264 and updates trueColor.
  const trueColorOn = buildQualityControlMessage(state, { type: 'quality', quality: 'balanced', fps: 30, trueColor: true }, () => {});
  assert.ok(trueColorOn);
  assert.equal(state.preferredCodec, 'h264');
  assert.equal(state.trueColor, true);

  // Switching to vp9 now preserves trueColor: true!
  const vp9 = buildQualityControlMessage(state, { type: 'quality', quality: 'balanced', fps: 30, codec: 'vp9' }, () => {});
  assert.ok(vp9);
  assert.equal(vp9.refreshVideo, true);
  assert.equal(state.preferredCodec, 'vp9');
  assert.equal(state.trueColor, true);
});
