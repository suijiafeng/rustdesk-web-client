import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { selectCodecs } from '../../shared/control.ts';
import { sendFileCommand } from '../../shared/fileSession.ts';
import { FILE_BLOCK_BYTES } from '../../shared/fileTransfer.ts';
import { MAX_SEND_QUEUE_BYTES } from '../../shared/framing.ts';
import { decodeMessage, encodeMessage, encodeRendezvous } from '../../shared/protos.ts';
import { StreamCipher } from '../../shared/streamCipher.ts';
import { parseDirectWssEndpoints } from './directWss/endpoints.ts';
import { connectDirectWssRelay } from './directWss/relay.ts';
import { WsEncryptedStream } from './directWss/stream.ts';
import { createNativeSession } from './webrtc/session.ts';

const high = 1024 * 1024;
const low = 256 * 1024;

function fixture(t: TestContext, bufferedAmount: number) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const sent: Uint8Array[] = [];
  const ws = {
    readyState: WebSocket.OPEN as number,
    bufferedAmount,
    send(bytes: Uint8Array) {
      sent.push(bytes);
      this.bufferedAmount += bytes.length;
    },
    close() { this.readyState = WebSocket.CLOSED; },
  };
  const stream = new WsEncryptedStream(ws as unknown as WebSocket);
  t.after(() => stream.close());
  return { ws, stream, sent };
}

function enableEncryption(stream: WsEncryptedStream) {
  const key = new Uint8Array(32).fill(7);
  const transcript = { initiatorPk: new Uint8Array(32), responderPk: new Uint8Array(32).fill(1), advertised: 1, picked: 1 };
  stream.setNegotiatedKey(key, true, transcript);
  return StreamCipher.fromNegotiated(key, false, transcript);
}

for (const file of [false, true]) {
  test(`WSS bounds the ${file ? 'file' : 'desktop'} receive queue`, t => {
    const { ws, stream } = fixture(t, 0);
    stream.trackFileProgress = file;
    const socket = ws as unknown as WebSocket;
    const receive = () => socket.onmessage?.(new MessageEvent('message', { data: new ArrayBuffer(1) }));
    const limit = file ? 1024 : 256;
    for (let i = 0; i < limit; i++) receive();
    assert.equal(stream.receivePeak.frames, limit);
    assert.equal(ws.readyState, WebSocket.OPEN);
    receive();
    assert.equal(ws.readyState, WebSocket.CLOSED);
  });
}

test('WSS waits for the low watermark and preserves concurrent encrypted send order', async t => {
  const { ws, stream, sent } = fixture(t, high);
  const peer = enableEncryption(stream);
  await stream.sendRaw(Uint8Array.of(1));
  assert.ok(ws.bufferedAmount > high);
  const pending = Promise.all([2, 3, 4].map(n => stream.sendRaw(Uint8Array.of(n))));
  await flush();
  assert.equal(sent.length, 1);
  ws.bufferedAmount = low + 1;
  t.mock.timers.tick(500);
  await flush();
  assert.equal(sent.length, 1);
  ws.bufferedAmount = low;
  t.mock.timers.tick(500);
  await pending;
  assert.deepEqual(sent.map(bytes => [...peer.open(bytes)]), [[1], [2], [3], [4]]);
});

test('WSS counts encryption overhead toward the hard limit for pending messages', async t => {
  const { ws, stream, sent } = fixture(t, high + 1);
  enableEncryption(stream);
  const first = stream.sendRaw(Uint8Array.of(1));
  const second = stream.sendRaw(new Uint8Array(MAX_SEND_QUEUE_BYTES - 1));
  await Promise.all([first, second].map(send => assert.rejects(send, /queue is full/)));
  assert.equal(ws.readyState, WebSocket.CLOSED);
  assert.equal(sent.length, 0);
});

test('WSS allows a slow drain beyond five seconds while the send buffer keeps shrinking', async t => {
  const { ws, stream, sent } = fixture(t, MAX_SEND_QUEUE_BYTES - 1);
  const pending = stream.sendRaw(Uint8Array.of(1, 2));
  await flush();
  t.mock.timers.tick(4_800);
  ws.bufferedAmount = high;
  t.mock.timers.tick(200);
  await flush();
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(sent.length, 0);
  ws.bufferedAmount = low;
  t.mock.timers.tick(2_000);
  await pending;
  assert.equal(sent.length, 1);
});

test('WSS fails a stalled send and its queued successor after five seconds without progress', async t => {
  const { ws, stream, sent } = fixture(t, high + 1);
  const results = [1, 2].map(n => assert.rejects(stream.sendRaw(Uint8Array.of(n)), { code: 'TIMEOUT', stage: 'transport' }));
  await flush();
  t.mock.timers.tick(4_999);
  assert.equal(ws.readyState, WebSocket.OPEN);
  t.mock.timers.tick(1);
  await Promise.all(results);
  assert.equal(ws.readyState, WebSocket.CLOSED);
  assert.equal(sent.length, 0);
});

test('WSS closing during a blocked upload rejects the block without acknowledging it', async t => {
  const { ws, stream, sent } = fixture(t, high + 1);
  const replies: unknown[] = [];
  const block = sendFileCommand({ stream, fileTransferSession: true },
    { type: 'fileCommand', action: 'block', id: 1, offset: 0, data: 'AQ==' }, event => replies.push(event));
  await flush();
  stream.close();
  await assert.rejects(block, /closed/);
  ws.bufferedAmount = 0;
  t.mock.timers.tick(10_000);
  assert.equal(sent.length, 0);
  assert.deepEqual(replies, []);
});

test('WSS uploads more than the queue limit and acknowledges each block only after WebSocket.send', async t => {
  const { ws, stream, sent } = fixture(t, 0);
  const offsets: number[] = [];
  for (let i = 0; i < 40; i++) {
    const data = Buffer.alloc(FILE_BLOCK_BYTES, i);
    const blocked = ws.bufferedAmount > high;
    const block = sendFileCommand({ stream, fileTransferSession: true }, {
      type: 'fileCommand', action: 'block', id: 1, offset: i * FILE_BLOCK_BYTES, data: data.toString('base64'),
    }, event => {
      assert.equal(event.action, 'ack');
      assert.equal(sent.length, i + 1);
      offsets.push(event.offset);
    });
    if (blocked) {
      await flush();
      assert.equal(sent.length, i);
      assert.equal(offsets.length, i);
      ws.bufferedAmount = low;
      t.mock.timers.tick(500);
    }
    await block;
    assert.equal(offsets[i], (i + 1) * FILE_BLOCK_BYTES);
    assert.deepEqual(Buffer.from(decodeMessage(sent[i]).file_response!.block!.data!), data);
  }
  assert.equal(ws.readyState, WebSocket.OPEN);
});

function mockSockets(t: TestContext) {
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    bufferedAmount = 0;
    sent: Uint8Array[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: ArrayBuffer }) => void;
    onclose?: (event: { code: number }) => void;
    onerror?: () => void;
    constructor() { sockets.push(this); }
    open() { this.readyState = 1; this.onopen?.(); }
    send(bytes: Uint8Array) { this.sent.push(bytes); }
    receive(bytes: Uint8Array) { this.onmessage?.({ data: new Uint8Array(bytes).buffer }); }
    close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')!;
  Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true });
  t.after(() => Object.defineProperty(globalThis, 'WebSocket', original));
  return sockets;
}

const endpoints = parseDirectWssEndpoints('wss://rd.example.test')!;
const request = { type: 'connect' as const, mode: 'id', peerId: '123456789', password: 'test' };
const closed = { name: 'AppError', code: 'CONNECTION_CLOSED', stage: 'transport' };

test('WSS distinguishes network failures from a policy refusal or cancelled dial', async t => {
  const sockets = mockSockets(t);
  const dial = () => WsEncryptedStream.connect(endpoints.idUrl);
  const unavailable = dial();
  sockets[0].onerror!();
  await assert.rejects(unavailable, { code: 'UNREACHABLE', stage: 'transport' });
  const interrupted = dial();
  sockets[1].close();
  await assert.rejects(interrupted, closed);
  const refused = dial();
  sockets[2].close(1008);
  await assert.rejects(refused, { code: 'UNKNOWN', stage: 'admission' });
  const abort = new AbortController();
  const pending = connectDirectWssRelay(endpoints, request, abort.signal);
  sockets[3].open();
  await flush();
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('WSS send errors reject pending reads with the same transport failure', async t => {
  const { ws, stream } = fixture(t, 0);
  ws.send = () => { throw new DOMException('send failed', 'InvalidStateError'); };
  const reader = stream.next();
  await Promise.all([assert.rejects(stream.sendRaw(Uint8Array.of(1)), closed), assert.rejects(reader, closed)]);
  assert.equal(ws.readyState, WebSocket.CLOSED);
});

function relayFixture(t: TestContext) {
  const sockets = mockSockets(t);
  return async () => {
    const result = connectDirectWssRelay(endpoints, request, new AbortController().signal);
    const id = sockets.at(-1)!;
    id.open();
    await flush();
    id.receive(encodeRendezvous({ relay_response: { uuid: 'session' } }));
    await flush();
    const relay = sockets.at(-1)!;
    relay.open();
    await flush();
    return { relay, result };
  };
}

test('WSS retains early permissions and reports host refusals before and after SignedId', async t => {
  const start = relayFixture(t);
  const login = await start();
  login.relay.receive(encodeMessage({ misc: { permission_info: {} } }));
  login.relay.receive(encodeMessage({ hash: { salt: 's', challenge: 'c' } }));
  await flush();
  login.relay.receive(encodeMessage({ login_response: { peer_info: { hostname: 'peer' } } }));
  const conn = await login.result;
  assert.equal(conn.keyboardAllowed, false);
  conn.stream.close();

  const first = await start();
  first.relay.receive(encodeMessage({ misc: { close_reason: 'Direct IP disabled' } }));
  await assert.rejects(first.result, { stage: 'identity', detail: 'Direct IP disabled' });
  const second = await start();
  second.relay.receive(encodeMessage({ signed_id: { id: Buffer.from('legacy') } }));
  await flush();
  second.relay.receive(encodeMessage({ message_box: { text: 'Not whitelisted' } }));
  await assert.rejects(second.result, { stage: 'identity', detail: 'Not whitelisted' });
});

test('WSS relay network loss is retryable before login, but not after submitting credentials', async t => {
  const start = relayFixture(t);
  const handshake = await start();
  handshake.relay.onerror!();
  await assert.rejects(handshake.result, closed);
  const login = await start();
  login.relay.receive(encodeMessage({ hash: { salt: 's', challenge: 'c' } }));
  await flush();
  assert.ok(decodeMessage(login.relay.sent[1]).login_request);
  login.relay.close();
  await assert.rejects(login.result, { code: 'CONNECTION_CLOSED', stage: 'login' });
});

test('WSS error followed by close and standalone close both report one reconnectable session failure', async t => {
  const sockets = mockSockets(t);
  for (const errorFirst of [true, false]) {
    const pending = WsEncryptedStream.connect(endpoints.relayUrl);
    const ws = sockets.at(-1)!;
    ws.open();
    const stream = await pending;
    const failures: string[] = [];
    const session = createNativeSession({
      stream, route: 'wss-relay', peerInfo: {}, username: request.peerId, encrypted: false,
      privacyAllowed: true, clipboardAllowed: true, restartAllowed: true,
    }, selectCodecs(), data => {
      if (typeof data !== 'string') return;
      const message = JSON.parse(data);
      if (message.state === 'error') failures.push(message.stage + '/' + message.code);
    }, () => {});
    session.start();
    if (errorFirst) ws.onerror!();
    ws.close();
    await flush();
    session.close();
    assert.deepEqual(failures, ['transport/CONNECTION_CLOSED']);
  }
});

test('direct WSS probes idle uploads and stops after cancellation', async t => {
  const { stream, sent, ws } = fixture(t, 0);
  const session = createNativeSession({
    stream, route: 'wss-relay', peerInfo: {}, username: 'files', encrypted: false,
    privacyAllowed: false, clipboardAllowed: false, restartAllowed: false, fileTransferSession: true,
  }, selectCodecs(), () => {}, () => {});
  t.after(() => session.close());
  session.start();
  t.mock.timers.tick(30_000);
  assert.equal(sent.length, 0);
  session.send({ type: 'fileCommand', action: 'block', id: 1, offset: 0, data: 'YQ==' });
  await flush();
  t.mock.timers.tick(25_000);
  await flush();
  assert.equal(decodeMessage(sent.at(-1)!).test_delay?.from_client, true);
  const incoming = (payload: Uint8Array) => (ws as unknown as WebSocket).onmessage!(
    new MessageEvent('message', { data: new Uint8Array(payload).buffer }));
  const probes = sent.length;
  t.mock.timers.tick(20_000);
  incoming(sent.at(-1)!);
  await flush();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(sent.length, probes, 'reply renews the idle interval');
  session.send({ type: 'fileCommand', action: 'cancel', id: 1 });
  await flush();
  const count = sent.length;
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(sent.length, count);
  session.send({ type: 'fileCommand', action: 'block', id: 2, offset: 0, data: 'Yg==' });
  await flush();
  incoming(encodeMessage({ file_response: { done: { id: 2, file_num: 1 } } }));
  await flush();
  const completed = sent.length;
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(sent.length, completed);
});

test('WSS session reports the final host reason even when a pending control write fails on close', async t => {
  const sockets = mockSockets(t);
  const pending = WsEncryptedStream.connect(endpoints.relayUrl);
  const ws = sockets[0];
  ws.open();
  const stream = await pending;
  const events: string[] = [];
  const session = createNativeSession({
    stream, route: 'wss-relay', peerInfo: {}, username: request.peerId, encrypted: false,
    privacyAllowed: false, clipboardAllowed: false, restartAllowed: false,
  }, selectCodecs(), data => {
    const msg = JSON.parse(String(data));
    if (msg.state === 'error') events.push(msg.detail);
  }, () => events.push('closed'));
  t.after(() => session.close());
  session.start();
  ws.bufferedAmount = high + 1;
  session.send({ type: 'text', text: 'pending' });
  ws.receive(encodeMessage({ misc: { permission_info: {} } }));
  ws.receive(encodeMessage({ misc: { close_reason: 'Session ended by host' } }));
  ws.close();
  await flush();
  assert.deepEqual(events, ['Session ended by host', 'closed']);
});

test('WSS remote close preserves queued inbound frames until drained before rejecting', async t => {
  const { ws, stream } = fixture(t, 0);
  const socket = ws as unknown as WebSocket;
  socket.onmessage?.(new MessageEvent('message', { data: Uint8Array.of(1, 2).buffer }));
  socket.onmessage?.(new MessageEvent('message', { data: Uint8Array.of(3, 4).buffer }));
  socket.onclose?.({ code: 1000 } as CloseEvent);
  assert.deepEqual(await stream.next(), Uint8Array.of(1, 2));
  assert.deepEqual(await stream.next(), Uint8Array.of(3, 4));
  await assert.rejects(stream.next(), closed);
});

test('WSS rendezvous refusals never classify as password or gateway token failures', async t => {
  const sockets = mockSockets(t);
  for (const kind of ['relay', 'punch'] as const) {
    for (const [reason, expectedCode] of [
      ['Wrong Password', 'HOST_REFUSED'],
      ['Invalid token', 'HOST_REFUSED'],
      ['Access denied', 'HOST_REFUSED'],
      ['Too many failed attempts', 'RATE_LIMITED'],
    ] as const) {
      const result = connectDirectWssRelay(endpoints, request, new AbortController().signal);
      const id = sockets.at(-1)!;
      id.open();
      await flush();
      if (kind === 'relay') {
        id.receive(encodeRendezvous({ relay_response: { refuse_reason: reason } }));
      } else {
        id.receive(encodeRendezvous({ punch_hole_response: { other_failure: reason } }));
      }
      await assert.rejects(result, { code: expectedCode, stage: 'rendezvous' });
    }
  }
});

test('WSS live close_reason with credential text emits HOST_REFUSED at session stage', async t => {
  const sockets = mockSockets(t);
  for (const reason of ['Wrong Password', 'Invalid token']) {
    const pending = WsEncryptedStream.connect(endpoints.relayUrl);
    const ws = sockets.at(-1)!;
    ws.open();
    const stream = await pending;
    const payloads: Array<{ code: string; stage: string; detail: string }> = [];
    const session = createNativeSession({
      stream, route: 'wss-relay', peerInfo: {}, username: request.peerId, encrypted: false,
      privacyAllowed: false, clipboardAllowed: false, restartAllowed: false,
    }, selectCodecs(), data => {
      const msg = JSON.parse(String(data));
      if (msg.state === 'error') payloads.push({ code: msg.code, stage: msg.stage, detail: msg.detail });
    }, () => {});
    t.after(() => session.close());
    session.start();
    ws.receive(encodeMessage({ misc: { close_reason: reason } }));
    ws.close();
    await flush();
    assert.deepEqual(payloads, [{ code: 'HOST_REFUSED', stage: 'session', detail: reason }]);
  }
});

test('WSS preserves queued inbound frames when socket is CLOSING during send drain', async t => {
  const { ws, stream } = fixture(t, high + 1);
  const socket = ws as unknown as WebSocket;
  const pendingSend = stream.sendRaw(Uint8Array.of(9, 9));
  socket.onmessage?.(new MessageEvent('message', { data: Uint8Array.of(10, 20).buffer }));
  (ws as unknown as { readyState: number }).readyState = WebSocket.CLOSING;
  t.mock.timers.tick(50);
  await assert.rejects(pendingSend, closed);
  assert.deepEqual(await stream.next(), Uint8Array.of(10, 20));
  await assert.rejects(stream.next(), closed);
});

test('WSS preserves queued inbound frames when socket errors', async t => {
  const errFixture = fixture(t, 0);
  const errSocket = errFixture.ws as unknown as WebSocket;
  errSocket.onmessage?.(new MessageEvent('message', { data: Uint8Array.of(30, 40).buffer }));
  errSocket.onerror?.(new Event('error'));
  assert.deepEqual(await errFixture.stream.next(), Uint8Array.of(30, 40));
  await assert.rejects(errFixture.stream.next(), closed);
});
