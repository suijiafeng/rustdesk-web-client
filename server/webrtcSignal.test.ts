import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter, once } from 'node:events';
import nacl from 'tweetnacl';
import { WebSocket, WebSocketServer } from 'ws';
import { serveWebRtcSignal } from './webrtcSignal.ts';
import { clearRendezvousKeyExchangeCache, isRendezvousKeyExchangeAbsent } from './handshake.ts';
import { BytesFrameDecoder, EncryptedFramedStream, encodeBytesFrame } from './bytesCodec.ts';
import { decodeRendezvous, encodeRendezvous, PunchFailureValues } from '../shared/protos.ts';
import { encodeEndpoint } from '../shared/webrtc.ts';
import { parseRuntimeConfig, setRuntimeConfig } from './config.ts';

test('signaling releases listeners and closes once when the error reply fails', async t => {
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1,
    send() { throw new Error('simulated write failure'); },
    close: t.mock.fn(() => socket.emit('close')),
  });
  const cleanup = serveWebRtcSignal(socket as unknown as WebSocket, '');
  t.after(cleanup);
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(1000) });
  socket.emit('message', Buffer.from('invalid'), false);
  await closed;
  cleanup();
  assert.equal(socket.close.mock.callCount(), 1);
  assert.equal(socket.listenerCount('message'), 0);
});

test('signaling requires a token, excludes passwords and filters ICE by session', async () => {
  const fingerprint = 'sha-256 ' + Array(32).fill('B2').join(':');
  const sdp = `v=0\r\na=fingerprint:${fingerprint}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`;
  const sockets = new Set<net.Socket>();
  const requests: Record<string, any>[] = [];
  const hbbs = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const decoder = new BytesFrameDecoder();
    socket.on('data', chunk => {
      for (const frame of decoder.push(chunk)) {
        const message = decodeRendezvous(frame);
        requests.push(message);
        if (!message.punch_hole_request) continue;
        socket.write(encodeBytesFrame(encodeRendezvous({ punch_hole_response: {
          webrtc_sdp_answer: encodeEndpoint({ type: 'answer', sdp }), pk: Buffer.from('signed-key'),
        } })));
        socket.write(encodeBytesFrame(encodeRendezvous({ ice_candidate: {
          session_key: fingerprint, candidate: 'invalid',
        } })));
        for (const session_key of ['wrong-session', fingerprint]) {
          socket.write(encodeBytesFrame(encodeRendezvous({ ice_candidate: {
            session_key, candidate: JSON.stringify({ candidate: 'candidate:test', sdpMid: '0' }),
          } })));
        }
      }
    });
  });
  hbbs.listen(0, '127.0.0.1');
  await once(hbbs, 'listening');
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  server.on('connection', ws => serveWebRtcSignal(ws, 'gateway-secret'));
  const connect = () => new WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
  const offer = { type: 'offer', peerId: '123456789', key: '',
    idServer: `127.0.0.1:${(hbbs.address() as net.AddressInfo).port}`,
    offer: encodeEndpoint({ type: 'offer', sdp }) };
  try {
    const invalid = connect();
    await once(invalid, 'open');
    const rejected = once(invalid, 'message');
    invalid.send(JSON.stringify({ ...offer, token: 'wrong' }));
    assert.match(JSON.parse(String((await rejected)[0])).message, /token/i);
    for (const invalidFields of [
      { password: 'must-not-be-forwarded' }, { key: 'bad-key' }, { idServer: 'example.test:0' },
      { idServer: 'https://user@host.test/must-not-be-forwarded' },
      { offer: 'webrtc://' + Buffer.from('must-not-be-forwarded').toString('base64') },
      { offer: 'webrtc://' + Buffer.from(JSON.stringify({ type: 'offer', sdp, ice_policy: ['must-not-be-forwarded'] })).toString('base64') },
    ]) {
      const malformed = connect();
      await once(malformed, 'open');
      const failure = once(malformed, 'message');
      malformed.send(JSON.stringify({ ...offer, token: 'gateway-secret', ...invalidFields }));
      const data = JSON.parse(String((await failure)[0]));
      assert.equal(data.code, 'INVALID_REQUEST');
      assert.equal(data.stage, 'input');
      assert.ok(!JSON.stringify(data).includes('must-not-be-forwarded'));
    }
    assert.equal(requests.length, 0);
    const valid = connect();
    const messages: any[] = [];
    const ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Signaling test timed out')), 3000);
      valid.on('message', raw => {
        const message = JSON.parse(raw.toString());
        messages.push(message);
        if (message.type === 'candidate') { clearTimeout(timeout); resolve(); }
      });
    });
    await once(valid, 'open');
    valid.send(JSON.stringify({ ...offer, idServer: `https://${offer.idServer}/must-not-be-forwarded`,
      token: 'gateway-secret', fileTransfer: true }));
    await ready;
    assert.equal(messages.filter(message => message.type === 'candidate').length, 1);
    assert.equal(messages.find(message => message.type === 'answer').signedPk, Buffer.from('signed-key').toString('base64'));
    assert.ok(requests[0].punch_hole_request.webrtc_sdp_offer);
    assert.equal(requests[0].punch_hole_request.conn_type, 1);
    const invalidCandidate = once(valid, 'message');
    valid.send(JSON.stringify({
      type: 'candidate', candidate: JSON.stringify({ candidate: 'candidate:must-not-be-forwarded', sdpMLineIndex: 65536 }),
    }));
    const failure = JSON.parse(String((await invalidCandidate)[0]));
    assert.equal(failure.type, 'candidateRejected');
    assert.equal(failure.code, 'INVALID_REQUEST');
    assert.equal(failure.stage, 'input');
    assert.ok(!JSON.stringify(failure).includes('must-not-be-forwarded'));
    assert.equal(requests.length, 1);
    assert.ok(!JSON.stringify(requests).includes('must-not-be-forwarded'));
    valid.close();
  } finally {
    for (const ws of server.clients) ws.terminate();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => hbbs.close(() => resolve()));
  }
});

const unsupported = 'This peer or ID server did not offer WebRTC';
const failures = [
  { name: 'omitted proto3 ID_NOT_EXIST', reply: { punch_hole_response: {} }, error: 'ID does not exist' },
  { name: 'explicit ID_NOT_EXIST', reply: { punch_hole_response: { failure: PunchFailureValues.ID_NOT_EXIST } }, error: 'ID does not exist' },
  { name: 'offline', reply: { punch_hole_response: { failure: PunchFailureValues.OFFLINE } }, error: 'remote desktop is offline' },
  { name: 'explicit offline even with an address', reply: { punch_hole_response: { failure: PunchFailureValues.OFFLINE, socket_addr: Buffer.of(1) } }, error: 'remote desktop is offline' },
  { name: 'key mismatch', reply: { punch_hole_response: { failure: PunchFailureValues.LICENSE_MISMATCH } }, error: 'key mismatch' },
  { name: 'key overuse', reply: { punch_hole_response: { failure: PunchFailureValues.LICENSE_OVERUSE } }, error: 'key overuse' },
  { name: 'custom failure before enum default', reply: { punch_hole_response: { other_failure: ' Server rejected session ' } }, error: 'Server rejected session' },
  { name: 'unknown failure', reply: { punch_hole_response: { failure: 99 } }, error: 'punch hole failed' },
  { name: 'relay refusal', reply: { relay_response: { refuse_reason: ' Relay policy denied session ' } }, error: 'Relay policy denied session' },
  { name: 'IPv4 peer without WebRTC', reply: { punch_hole_response: { socket_addr: Buffer.of(1) } }, error: unsupported },
  { name: 'IPv6 peer without WebRTC', reply: { punch_hole_response: { socket_addr_v6: Buffer.of(1) } }, error: unsupported },
  { name: 'relay without WebRTC or failure enum', reply: { relay_response: { uuid: 'session', relay_server: 'relay.example.test' } }, error: unsupported },
];

for (const scenario of failures) {
  test(`signaling reports ${scenario.name}`, { timeout: 5_000 }, async t => {
    t.after(setRuntimeConfig(parseRuntimeConfig({ NODE_ENV: 'test', RUSTDESK_ALLOW_PRIVATE_TARGETS: 'true' })));
    const sockets = new Set<net.Socket>();
    const hbbs = net.createServer(socket => {
      sockets.add(socket);
      socket.on('error', () => {});
      const decoder = new BytesFrameDecoder();
      socket.on('data', chunk => {
        for (const frame of decoder.push(chunk)) {
          assert.ok(decodeRendezvous(frame).punch_hole_request);
          socket.write(encodeBytesFrame(encodeRendezvous(scenario.reply)));
        }
      });
    });
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    t.after(async () => {
      for (const ws of server.clients) ws.terminate();
      for (const socket of sockets) socket.destroy();
      await Promise.all([
        new Promise<void>(resolve => server.close(() => resolve())),
        new Promise<void>(resolve => hbbs.close(() => resolve())),
      ]);
    });
    hbbs.listen(0, '127.0.0.1');
    await Promise.all([once(hbbs, 'listening'), once(server, 'listening')]);
    server.on('connection', ws => serveWebRtcSignal(ws, ''));
    const client = new WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
    const result = new Promise<string>((resolve, reject) => {
      client.on('error', reject);
      client.on('message', raw => {
        const message = JSON.parse(raw.toString());
        if (message.type === 'error') resolve(message.message);
        if (message.type === 'answer') reject(new Error('Unexpected successful WebRTC answer'));
      });
    });
    await once(client, 'open');
    client.send(JSON.stringify({
      type: 'offer', peerId: '123456789', key: '', token: '',
      idServer: `127.0.0.1:${(hbbs.address() as net.AddressInfo).port}`,
      offer: encodeEndpoint({ type: 'offer', sdp: `v=0\r\na=fingerprint:sha-256 ${Array(32).fill('A1').join(':')}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n` }),
    }));
    assert.equal(await result, scenario.error);
  });
}

test('signaling caches non-KeyExchange ID servers to skip repeat probe waits', { timeout: 5_000 }, async t => {
  t.after(setRuntimeConfig(parseRuntimeConfig({ NODE_ENV: 'test', RUSTDESK_ALLOW_PRIVATE_TARGETS: 'true' })));
  t.after(() => clearRendezvousKeyExchangeCache());
  clearRendezvousKeyExchangeCache();
  const sockets = new Set<net.Socket>();
  const hbbs = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    const decoder = new BytesFrameDecoder();
    socket.on('data', chunk => {
      for (const frame of decoder.push(chunk)) {
        if (!decodeRendezvous(frame).punch_hole_request) continue;
        socket.write(encodeBytesFrame(encodeRendezvous({
          punch_hole_response: { socket_addr: Buffer.of(1) },
        })));
      }
    });
  });
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    for (const ws of server.clients) ws.terminate();
    for (const socket of sockets) socket.destroy();
    await Promise.all([
      new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => hbbs.close(() => resolve())),
    ]);
  });
  hbbs.listen(0, '127.0.0.1');
  await Promise.all([once(hbbs, 'listening'), once(server, 'listening')]);
  server.on('connection', ws => serveWebRtcSignal(ws, ''));

  const idServer = `127.0.0.1:${(hbbs.address() as net.AddressInfo).port}`;
  const key = Buffer.alloc(32, 7).toString('base64');
  const offer = encodeEndpoint({
    type: 'offer',
    sdp: `v=0\r\na=fingerprint:sha-256 ${Array(32).fill('C3').join(':')}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`,
  });

  const runAttempt = async () => {
    const start = performance.now();
    const client = new WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
    const message = new Promise<string>((resolve, reject) => {
      client.on('error', reject);
      client.on('message', raw => {
        const parsed = JSON.parse(raw.toString());
        if (parsed.type === 'error') resolve(parsed.message);
      });
    });
    await once(client, 'open');
    client.send(JSON.stringify({ type: 'offer', peerId: '123456789', key, token: '', idServer, offer }));
    const err = await message;
    const elapsedMs = performance.now() - start;
    // Settle real WebSocket close timers before the following test installs its mock clock.
    const closed = once(client, 'close');
    client.close();
    await closed;
    return { err, elapsedMs };
  };

  const first = await runAttempt();
  assert.equal(first.err, unsupported);
  assert.equal(isRendezvousKeyExchangeAbsent(idServer), true);

  const second = await runAttempt();
  assert.equal(second.err, unsupported);
  assert.ok(second.elapsedMs < 150, `expected cached signaling attempt to skip probe wait, got ${second.elapsedMs}ms`);
  assert.ok(second.elapsedMs < first.elapsedMs / 2, `expected cached attempt (${second.elapsedMs}ms) to beat initial probe (${first.elapsedMs}ms)`);
});

test('signaling holds ICE through a late exchange and scopes all retries to the active stream', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(clearRendezvousKeyExchangeCache);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const root = nacl.sign.keyPair();
  const signed = nacl.sign(nacl.box.keyPair().publicKey, root.secretKey);
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
    return { promise, resolve, reject };
  }
  const late = deferred<Buffer>();
  const handshake = deferred<Buffer>();
  const reconnect = deferred<EncryptedFramedStream>();
  const firstWrite = deferred<void>();
  const writes: string[] = [];
  let attempts = 0;
  let probes = 0;
  let secured = false;
  const first = {
    next: async () => {
      if (!probes++) throw new Error('timed out waiting for host response');
      return late.promise;
    },
    async sendRaw(raw: Buffer) {
      const ice = decodeRendezvous(raw).ice_candidate;
      if (ice) {
        writes.push('old');
        if (writes.length === 2) return firstWrite.promise;
      }
    },
    close() {},
  } as unknown as EncryptedFramedStream;
  const second = {
    next: () => secured ? new Promise(() => {}) : handshake.promise,
    setNegotiatedKey() { secured = true; },
    async sendRaw(raw: Buffer) {
      const msg = decodeRendezvous(raw);
      const kind = msg.ice_candidate ? JSON.parse(msg.ice_candidate.candidate!).candidate :
        msg.punch_hole_request ? 'offer' : 'exchange';
      writes.push(secured ? kind : 'initial-' + kind);
    },
    close() {},
  } as unknown as EncryptedFramedStream;
  t.mock.method(EncryptedFramedStream, 'connect', async () => attempts++ ? reconnect.promise : first);
  const messages: string[] = [];
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1,
    send(raw: string) { messages.push(JSON.parse(raw).type); },
    close() { this.readyState = 3; },
  });
  const close = serveWebRtcSignal(ws as unknown as WebSocket, '');
  t.after(close);
  const candidate = (value: string) => ws.emit('message', JSON.stringify({
    type: 'candidate', candidate: JSON.stringify({ candidate: 'candidate:' + value, sdpMLineIndex: 0 }),
  }), false);
  ws.emit('message', JSON.stringify({
    type: 'offer', peerId: '123456789', idServer: 'id.example.test', key: Buffer.from(root.publicKey).toString('base64'),
    offer: encodeEndpoint({ type: 'offer', sdp: `v=0\r\na=fingerprint:sha-256 ${Array(32).fill('C3').join(':')}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n` }),
  }), false);
  await flush();
  candidate('a');
  candidate('b');
  await flush();
  late.resolve(encodeRendezvous({ key_exchange: {} }));
  await flush();
  assert.equal(attempts, 2);
  candidate('c');
  t.mock.timers.tick(450);
  reconnect.resolve(second);
  await flush();
  firstWrite.reject(new Error('old connection closed'));
  candidate('d');
  await flush();
  assert.deepEqual(writes, ['old', 'old']);
  handshake.resolve(encodeRendezvous({ key_exchange: { keys: [Buffer.from(signed)], version: 0 } }));
  await flush();
  const replay = ['candidate:a', 'candidate:b', 'candidate:c', 'candidate:d'];
  assert.deepEqual(writes, ['old', 'old', 'initial-exchange', 'offer', ...replay]);
  assert.deepEqual(messages, ['ready']);
  t.mock.timers.tick(400);
  await flush();
  assert.deepEqual(writes.slice(8), replay);
  candidate('e');
  await flush();
  close();
  t.mock.timers.tick(400);
  assert.equal(writes.filter(value => value === 'candidate:e').length, 1);
});
