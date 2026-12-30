import assert from 'node:assert/strict';
import { EventEmitter, on, once } from 'node:events';
import net from 'node:net';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { GatewayAdmissionLimiter } from './admission.ts';
import { EncryptedFramedStream } from './bytesCodec.ts';
import { decodeFileBlockFrame, encodeFileBlockFrame } from '../shared/fileBlockFrame.ts';
import { FILE_BLOCK_BYTES } from '../shared/fileTransfer.ts';
import { fileSessionConfirmation } from '../shared/fileSession.ts';
import { decodeMessage, encodeMessage } from '../shared/protos.ts';
import { serveSocket } from './session.ts';
import { GatewayMetrics } from './gatewayMetrics.ts';
import { GatewaySessionRegistry } from './sessionRegistry.ts';

test('a failed host pump startup closes the stream and releases its session even if cleanup throws', async t => {
  const metrics = new GatewayMetrics();
  const sessionRegistry = new GatewaySessionRegistry();
  const stream = new EncryptedFramedStream(new net.Socket());
  const packets = [
    encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }),
    encodeMessage({ login_response: { peer_info: { platform: 'Linux', version: '1.5.3' } } }),
  ];
  t.mock.method(EncryptedFramedStream, 'connect', async () => stream);
  t.mock.method(stream, 'sendRaw', async () => {});
  t.mock.method(stream, 'next', async () => packets.shift() ?? null);
  const closeStream = stream.close.bind(stream);
  const closed = t.mock.method(stream, 'close', () => {
    closeStream();
    throw new Error('simulated cleanup failure');
  });
  const replies: string[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1, OPEN: 1, bufferedAmount: 0,
    send: (text: string) => replies.push(text),
    close() { this.readyState = 3; socket.emit('close', 1000); },
  });
  const cleanup = serveSocket(socket as unknown as WebSocket, {
    token: '', metrics, sessionRegistry,
    mediaWebRtc: { enabled: true, iceServers: [], publicIp: '', udpPortMin: 0, udpPortMax: 0 },
    buildMediaIceServers() { throw new Error('private-initialization-error'); },
  });
  t.after(cleanup);
  const ended = once(socket, 'close', { signal: AbortSignal.timeout(2000) });
  socket.emit('message', Buffer.from(JSON.stringify({
    type: 'connect', mode: 'direct', host: '127.0.0.1', clientId: 'test-client',
    password: 'password', codecs: { vp8: true },
  })), false);
  assert.equal(sessionRegistry.size, 1);
  await ended;
  cleanup();
  assert.equal(closed.mock.callCount(), 1);
  assert.equal(socket.listenerCount('message'), 0);
  assert.equal(socket.listenerCount('pong'), 0);
  assert.equal(sessionRegistry.size, 0);
  assert.equal(JSON.parse(replies.at(-1)!).code, 'SESSION_INTERRUPTED');
  assert.ok(!replies.join('').includes('private-initialization-error'));
  const summary = metrics.takeSnapshot();
  assert.equal(summary.closedBeforeLive, 1);
  assert.equal(summary.active.connecting, 0);
});

test('a host disconnect sends an error, closes the WebSocket and releases its admission', async () => {
  const hostSockets = new Set<net.Socket>();
  const host = net.createServer(socket => {
    hostSockets.add(socket);
    socket.once('close', () => hostSockets.delete(socket));
    const stream = new EncryptedFramedStream(socket);
    void (async () => {
      await stream.sendRaw(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
      await stream.next(2_000);
      await stream.sendRaw(encodeMessage({ login_response: { peer_info: {
        hostname: 'test-host', platform: 'Linux', version: '1.5.3', displays: [],
      } } }));
    })().catch(() => stream.close());
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');

  const limiter = new GatewayAdmissionLimiter();
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const serverClosed = new Promise<void>((resolve, reject) => {
    server.on('connection', ws => {
      const admission = limiter.acquire('test-client');
      assert.ok(admission);
      ws.once('close', admission.release);
      once(ws, 'close', { signal: AbortSignal.timeout(3_000) }).then(() => resolve(), reject);
      serveSocket(ws, { token: 'gateway-token', admission });
    });
  });
  const client = new WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
  const messages: Array<Record<string, unknown>> = [];
  const live = new Promise<void>(resolve => {
    client.on('message', raw => {
      const message = JSON.parse(raw.toString());
      messages.push(message);
      if (message.state === 'live') resolve();
    });
  });
  try {
    await once(client, 'open', { signal: AbortSignal.timeout(3_000) });
    client.send(JSON.stringify({ type: 'connect', mode: 'direct', token: 'gateway-token',
      host: '127.0.0.1', port: (host.address() as net.AddressInfo).port,
      password: 'password', codecs: { vp8: true } }));
    await Promise.race([live, serverClosed.then(() => { throw new Error('Session closed before login'); })]);
    const clientClosed = once(client, 'close', { signal: AbortSignal.timeout(3_000) });
    for (const socket of hostSockets) socket.destroy();
    await Promise.all([clientClosed, serverClosed]);
    assert.ok(messages.some(message => message.state === 'error' && message.detail === 'host closed the connection'));
    assert.equal(client.readyState, WebSocket.CLOSED);
    for (let index = 0; index < 4; index++) assert.ok(limiter.acquire('test-client'));
    assert.equal(limiter.acquire('test-client'), null);
  } finally {
    client.terminate();
    for (const ws of server.clients) ws.terminate();
    for (const socket of hostSockets) socket.destroy();
    await Promise.all([
      new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => host.close(() => resolve())),
    ]);
  }
});

test('a dedicated Windows file session can confirm only the current session advertised by the host', () => {
  const sessions = [{ sid: 1 }, { sid: 7 }];
  assert.equal(fileSessionConfirmation({ platform: 'Linux' }), null);
  assert.throws(() => fileSessionConfirmation({ windows_sessions: { sessions, current_sid: 8 } }), /current Windows session/);
  assert.throws(() => fileSessionConfirmation({ windows_sessions: { sessions } }), /current Windows session/);
});

for (const { fileFlowControl, fileBinary, disconnectAtWindow } of [
  { fileFlowControl: undefined, fileBinary: undefined },
  { fileFlowControl: true, fileBinary: undefined },
  { fileFlowControl: true, fileBinary: true },
  { fileFlowControl: true, fileBinary: true, disconnectAtWindow: true },
]) test(
  disconnectAtWindow ? 'disconnect releases a file session waiting for a window acknowledgment' :
    'dedicated file WebSocket streams both ways and stops on revocation with ' +
  (fileBinary ? 'binary blocks' : fileFlowControl ? 'acknowledged windows' : 'a legacy client'), { timeout: 5_000 }, async t => {
  const host = net.createServer();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const gateway = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  host.listen(0, '127.0.0.1');
  await Promise.all([once(host, 'listening'), once(gateway, 'listening')]);
  const metrics = new GatewayMetrics();
  gateway.on('connection', socket => serveSocket(socket, { token: 'gateway-token', metrics }));
  const client = new WebSocket(`ws://127.0.0.1:${(gateway.address() as net.AddressInfo).port}`);
  let tcp: net.Socket | undefined;
  t.after(async () => {
    client.terminate();
    for (const socket of gateway.clients) socket.terminate();
    tcp?.destroy();
    await Promise.all([
      new Promise<void>(resolve => gateway.close(() => resolve())),
      new Promise<void>(resolve => host.close(() => resolve())),
    ]);
  });
  const replies = on(client, 'message', { signal: AbortSignal.timeout(4_000) });
  const next = async () => JSON.parse(String((await replies.next()).value![0]));
  await once(client, 'open');
  assert.equal((await next()).type, 'hello');
  const dialed = once(host, 'connection');
  client.send(JSON.stringify({ type: 'connect', mode: 'direct', token: 'gateway-token',
    fileTransfer: true, fileFlowControl, fileBinary, host: '127.0.0.1', port: (host.address() as net.AddressInfo).port,
    password: '', codecs: { reported: true } }));
  [tcp] = await dialed as [net.Socket];
  const stream = new EncryptedFramedStream(tcp);
  const hostMessage = async () => decodeMessage((await stream.next(2_000))!);
  await stream.sendRaw(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  const login = (await hostMessage()).login_request;
  assert.equal(login?.union, 'file_transfer');
  assert.equal(login?.password?.length ?? 0, 0, 'A host can approve a passwordless login locally');
  assert.equal(login?.option, undefined);
  await stream.sendRaw(encodeMessage({ peer_info: { hostname: 'not-an-approval' } }));
  await stream.sendRaw(encodeMessage({ login_response: { error: 'No Password Access' } }));
  await stream.sendRaw(encodeMessage({ login_response: { error: 'No Password Access' } }));
  assert.equal((await next()).state, 'connecting');
  assert.equal((await next()).type, 'fileApprovalPending');
  await stream.sendRaw(encodeMessage({ login_response: { peer_info: {
    platform: 'Windows', windows_sessions: { sessions: [{ sid: 1 }, { sid: 7 }], current_sid: 7 },
  } } }));
  assert.equal((await hostMessage()).misc?.selected_sid, 7);
  const peer = await next();
  assert.equal(peer.fileTransferSession, true);
  assert.equal(peer.fileBinary, fileBinary);
  assert.equal((await next()).state, 'live');

  client.send(JSON.stringify({ type: 'mouse', action: 'down', button: 'left', x: 12, y: 20 }));
  assert.equal((await next()).type, 'error');
  // Suppress pongs and make sure a validated command resets the missed-pong count.
  const gatewaySocket = [...gateway.clients][0];
  const ping = t.mock.method(gatewaySocket, 'ping', () => {});
  t.mock.timers.tick(50_000);
  assert.equal(ping.mock.callCount(), 2);
  client.send(JSON.stringify({ type: 'fileCommand', action: 'list', path: 'C:\\home' }));
  assert.equal((await hostMessage()).file_action?.read_dir?.path, 'C:\\home');
  t.mock.timers.tick(25_000);
  assert.equal(ping.mock.callCount(), 3);
  await stream.sendRaw(encodeMessage({ file_response: { dir: { path: 'C:\\home', entries: [] } } }));
  assert.equal((await next()).path, 'C:\\home');
  const data = Buffer.from([0, 0xff, 0x3c, 0]);
  const offset = fileBinary ? 2 ** 32 + 1 : 0;
  if (fileBinary) {
    client.send(encodeFileBlockFrame({ type: 'fileEvent', action: 'block', id: 4, fileNum: 0, data }));
    assert.equal((await next()).code, 'INVALID_REQUEST');
    client.send(encodeFileBlockFrame({ type: 'fileCommand', action: 'block', id: 4, offset, data }));
  } else {
    client.send(JSON.stringify({ type: 'fileCommand', action: 'block', id: 4, offset, data: data.toString('base64') }));
  }
  const block = (await hostMessage()).file_response?.block;
  assert.deepEqual(Buffer.from(block!.data!), data);
  assert.deepEqual(await next(), { type: 'fileEvent', action: 'ack', id: 4, offset: offset + data.length });
  for (const id of [0, -1]) {
    await stream.sendRaw(encodeMessage({ file_response: { block: { id, data } } }));
  }
  for (const invalid of [
    { id: 5, file_num: -1, data },
    { id: 6, compressed: true, data },
    { id: 8, data: Buffer.alloc(FILE_BLOCK_BYTES + 1) },
  ]) {
    await stream.sendRaw(encodeMessage({ file_response: { block: invalid } }));
    const failure = await next();
    assert.equal(failure.action, 'error');
    assert.equal(failure.id, invalid.id);
  }
  await stream.sendRaw(encodeMessage({ file_response: { block: { id: 7, file_num: 0, data } } }));
  const nextBlock = async () => {
    const [raw, binary] = (await replies.next()).value!;
    assert.equal(binary, !!fileBinary);
    const download = binary ? decodeFileBlockFrame(raw, 'download') : JSON.parse(String(raw));
    assert.equal(download.action, 'block');
    assert.equal(download.id, 7);
    assert.equal(download.fileNum, 0);
    return binary ? Buffer.from(download.data) : Buffer.from(download.data, 'base64');
  };
  assert.deepEqual(await nextBlock(), data);
  for (let i = 1; i <= 32; i++) {
    await stream.sendRaw(encodeMessage({ file_response: { block: { id: 7, data: Buffer.from([i]) } } }));
  }
  for (let i = 1; i < 32; i++) assert.deepEqual(await nextBlock(), Buffer.from([i]));
  if (fileFlowControl) {
    assert.deepEqual(await next(), { type: 'fileWindow', seq: 1 });
    if (disconnectAtWindow) {
      assert.equal(metrics.takeSnapshot().active.file, 1);
      client.close(1000);
      assert.equal(await stream.next(1_000), null);
      assert.equal(metrics.takeSnapshot().active.file, 0);
      return;
    }
    client.send(JSON.stringify({ type: 'fileWindowAck', seq: 99 }));
    client.send(JSON.stringify({ type: 'ping', seq: 42 }));
    assert.equal((await next()).type, 'pong', 'a stale ack must leave the last block pending');
    client.send(JSON.stringify({ type: 'fileWindowAck', seq: 1 }));
  }
  assert.deepEqual(await nextBlock(), Buffer.from([32]));
  await stream.sendRaw(encodeMessage({ misc: { permission_info: { permission: 4, enabled: false } } }));
  const stopped = await next();
  assert.equal(stopped.state, 'error');
  assert.match(stopped.detail, /disabled file transfer/);
  assert.equal(await stream.next(1_000), null);
});
