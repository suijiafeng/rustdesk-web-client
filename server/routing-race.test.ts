import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import net from 'node:net';
import test, { type TestContext } from 'node:test';
import nacl from 'tweetnacl';
import { passwordResponse } from './auth.ts';
import { EncryptedFramedStream } from './bytesCodec.ts';
import { selectCodecs } from '../shared/control.ts';
import { decodeMessage, decodeRendezvous, encodeAddrMangle, encodeIdPk, encodeMessage, encodeRendezvous } from '../shared/protos.ts';
import { connectDirect, connectViaId } from './rustdeskClient.ts';
import { canStartUdpHelper, probeUdpMapping } from './udpPunch.ts';
import { parseRuntimeConfig, setRuntimeConfig } from './config.ts';

type LoginOptions = NonNullable<NonNullable<ReturnType<typeof decodeMessage>['login_request']>['option']>;

type Route = 'direct' | 'relay';
type Behavior = 'ready' | 'stall' | 'close';

function completion() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// Keyed fixtures perform the same signed exchange on the TCP fallback. This
// also lets tests drive the race without waiting for a silent hbbs probe.
async function secureFixture(stream: EncryptedFramedStream, secretKey: Uint8Array, peerId?: string) {
  const box = nacl.box.keyPair();
  const signed = Buffer.from(nacl.sign(peerId ? encodeIdPk(peerId, box.publicKey, 0) : box.publicKey, secretKey));
  await stream.sendRaw(peerId
    ? encodeMessage({ signed_id: { id: signed } })
    : encodeRendezvous({ key_exchange: { keys: [signed], version: 0 } }));
  const raw = await stream.next(4_000);
  if (!raw) return false;
  const reply = peerId ? decodeMessage(raw).public_key : undefined;
  const [asymmetric, symmetric] = peerId
    ? [reply?.asymmetric_value, reply?.symmetric_value]
    : decodeRendezvous(raw).key_exchange?.keys ?? [];
  assert.ok(asymmetric && symmetric);
  const secret = nacl.box.open(symmetric, new Uint8Array(24), asymmetric, box.secretKey);
  assert.ok(secret);
  stream.setNegotiatedKey(secret, false, {
    initiatorPk: asymmetric, responderPk: box.publicKey, advertised: 0, picked: 0,
  });
  return true;
}

async function routingFixture(t: TestContext, options: {
  direct?: Behavior; relay?: Behavior; loginError?: string; defaultForceRelay?: boolean; directIp?: boolean; fileTransfer?: boolean;
  preferRelay?: boolean; ipv6Only?: boolean; closeAfterLogin?: boolean; oneShot?: boolean;
  udpBin?: string; udpReply?: 'old-server' | 'no-peer' | 'blocked' | 'unsigned' | 'wrong-id';
  waitForUdpAttempt?: boolean; udpDisabled?: boolean; keyless?: boolean; udpConcurrency?: number;
} = {}) {
  t.after(setRuntimeConfig(parseRuntimeConfig({
    NODE_ENV: 'test', RUSTDESK_ALLOW_PRIVATE_TARGETS: 'true',
    RUSTDESK_DEFAULT_FORCE_RELAY: String(options.defaultForceRelay ?? false),
    RUSTDESK_ENABLE_UDP_PUNCH: String(!!options.udpBin && !options.udpDisabled),
    RUSTDESK_UDP_KCP_BIN: options.udpBin,
    RUSTDESK_UDP_KCP_CONCURRENCY: options.udpConcurrency?.toString(),
  })));
  const sockets = new Set<net.Socket>();
  const tasks: Promise<void>[] = [];
  const errors: unknown[] = [];
  const streams: Partial<Record<Route, EncryptedFramedStream>> = {};
  const routeSockets: Partial<Record<Route, net.Socket>> = {};
  const loginCounts = { direct: 0, relay: 0 };
  const loginOptions: Partial<Record<Route, LoginOptions>> = {};
  const connected = { direct: completion(), relay: completion() };
  const closed = { direct: completion(), relay: completion() };
  const controller = new AbortController();
  const peerId = '123456789';
  const trust = options.udpBin && !options.directIp && !options.keyless
    ? { root: nacl.sign.keyPair(), peer: nacl.sign.keyPair() } : null;
  const key = trust ? Buffer.from(trust.root.publicKey).toString('base64') : '';
  const signedPeer = (id: string) => trust
    ? Buffer.from(nacl.sign(encodeIdPk(id, trust.peer.publicKey, 0), trust.root.secretKey)) : undefined;
  const password = 'race-test-password';
  const hash = { salt: 'race-salt', challenge: 'race-challenge' };
  let relayRequests = 0;
  let idConnections = 0;
  let udpPunches = 0;
  let probes = 0;
  let peerProbes = 0;
  let mappedPort = 0;
  const firstProbe = completion();
  const udpAttempt = completion();
  let requestedForceRelay = false;
  let tearingDown = false;

  function handle(socket: net.Socket, work: () => Promise<void>) {
    sockets.add(socket);
    socket.on('error', () => {});
    tasks.push(work().catch((err) => { if (!tearingDown) errors.push(err); }));
  }

  async function host(stream: EncryptedFramedStream, socket: net.Socket, route: Route) {
    streams[route] = stream;
    routeSockets[route] = socket;
    socket.once('close', () => closed[route].resolve());
    connected[route].resolve();
    const behavior = options[route] ?? 'ready';
    if (behavior === 'close') {
      stream.close();
      return;
    }
    if (trust && !await secureFixture(stream, trust.peer.secretKey, peerId)) return;
    if (behavior === 'ready') await stream.sendRaw(encodeMessage({ hash }));
    const raw = await stream.next(4_000).catch((err: NodeJS.ErrnoException) => {
      // Cancelling a route with unread Hash bytes may reset TCP instead of sending FIN.
      if (err.code === 'ECONNRESET') return null;
      throw err;
    });
    if (!raw) return;
    const login = decodeMessage(raw).login_request;
    assert.ok(login, 'only the winner sends a login request');
    assert.equal(login.union === 'file_transfer', options.fileTransfer === true);
    loginCounts[route]++;
    loginOptions[route] = login.option;
    assert.equal(login.username, options.directIp ? `127.0.0.1:${(direct.address() as net.AddressInfo).port}` : peerId);
    assert.ok(login.password);
    assert.deepEqual(Buffer.from(login.password), passwordResponse(password, hash.salt, hash.challenge));
    if (options.closeAfterLogin) return stream.close();
    await stream.sendRaw(encodeMessage({ login_response: options.loginError
      ? { error: options.loginError }
      : { peer_info: { hostname: `${route}-peer` } },
    }));
  }

  const direct = net.createServer((socket) => handle(socket, async () => {
    await host(new EncryptedFramedStream(socket), socket, 'direct');
  }));
  const relay = net.createServer((socket) => handle(socket, async () => {
    const stream = new EncryptedFramedStream(socket);
    const raw = await stream.next(4_000);
    if (!raw) return;
    const relayRequest = decodeRendezvous(raw).request_relay;
    assert.equal(relayRequest?.id, peerId);
    assert.equal(relayRequest?.conn_type ?? 0, options.fileTransfer ? 1 : 0);
    await host(stream, socket, 'relay');
  }));
  const hbbs = net.createServer((socket) => handle(socket, async () => {
    idConnections++;
    const stream = new EncryptedFramedStream(socket);
    if (trust && !await secureFixture(stream, trust.root.secretKey)) return;
    const raw = await stream.next(4_000);
    if (!raw) return;
    let message = decodeRendezvous(raw);
    const relayServer = `127.0.0.1:${(relay.address() as net.AddressInfo).port}`;
    if (message.punch_hole_request) {
      const port = message.punch_hole_request.udp_port;
      if (port) {
        udpPunches++;
        assert.equal(port, mappedPort);
        if (options.udpReply !== 'no-peer') udpAttempt.resolve();
        await stream.sendRaw(encodeRendezvous({ punch_hole_response: {
          socket_addr: encodeAddrMangle('127.0.0.1', socket.localPort!),
          is_udp: options.udpReply !== 'old-server',
          pk: options.udpReply === 'unsigned' ? undefined : signedPeer(options.udpReply === 'wrong-id' ? '987654321' : peerId),
        } }));
        return stream.close();
      }
      // A cold start of the native binary may take longer than the route head
      // start. Exercise the requested failure before allowing TCP to win.
      if (options.waitForUdpAttempt) await udpAttempt.promise;
      assert.equal(message.punch_hole_request.conn_type ?? 0, options.fileTransfer ? 1 : 0);
      requestedForceRelay = message.punch_hole_request.force_relay === true;
      await stream.sendRaw(encodeRendezvous({ punch_hole_response: {
        ...(options.ipv6Only
          ? { socket_addr_v6: encodeAddrMangle('::1', (direct.address() as net.AddressInfo).port) }
          : { socket_addr: encodeAddrMangle('127.0.0.1', (direct.address() as net.AddressInfo).port) }),
        relay_server: relayServer, pk: signedPeer(peerId),
      } }));
      if (options.oneShot || trust) return stream.close();
      const followUp = await stream.next(4_000);
      if (!followUp) return;
      message = decodeRendezvous(followUp);
    }
    assert.ok(message.request_relay);
    assert.equal(message.request_relay.conn_type ?? 0, options.fileTransfer ? 1 : 0);
    relayRequests++;
    await stream.sendRaw(encodeRendezvous({ relay_response: {
      uuid: message.request_relay.uuid, relay_server: relayServer,
    } }));
  }));
  const servers = [direct, relay, hbbs];
  t.after(async () => {
    tearingDown = true;
    udpAttempt.resolve();
    controller.abort();
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    await Promise.all(tasks);
    assert.deepEqual(errors, [], 'protocol fixture handlers completed without errors');
  });
  for (const server of servers) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  if (options.udpReply) {
    const socket = dgram.createSocket('udp4');
    socket.bind((hbbs.address() as net.AddressInfo).port, '127.0.0.1');
    await once(socket, 'listening');
    t.after(() => socket.close());
    socket.on('message', (bytes, source) => {
      if (bytes.subarray(0, 4).toString() === 'RDP?') {
        peerProbes++;
        return udpAttempt.resolve(); // Leave the KCP peer unreachable.
      }
      assert.ok(decodeRendezvous(bytes).test_nat_request);
      firstProbe.resolve();
      probes++;
      if (options.udpReply === 'blocked') return udpAttempt.resolve();
      mappedPort = source.port;
      socket.send(encodeRendezvous({ test_nat_response: { port: mappedPort } }), mappedPort, '127.0.0.1');
    });
  }
  return {
    controller, connected, closed, loginCounts, loginOptions, firstProbe,
    hbbsPort: (hbbs.address() as net.AddressInfo).port,
    get udpPunches() { return udpPunches; },
    get probes() { return probes; },
    get peerProbes() { return peerProbes; },
    get idConnections() { return idConnections; },
    get relayRequests() { return relayRequests; },
    get requestedForceRelay() { return requestedForceRelay; },
    get directSocket() { return routeSockets.direct; },
    connect(forceRelay = false, quality: { quality?: string; customQuality?: number; fps?: number; lockAfterSessionEnd?: boolean } = {}) {
      if (options.directIp) return connectDirect({
        host: '127.0.0.1', port: (direct.address() as net.AddressInfo).port, password, ...quality,
      }, selectCodecs({ vp8: true, reported: true }), controller.signal);
      return connectViaId({
        peerId, password, idServer: `127.0.0.1:${(hbbs.address() as net.AddressInfo).port}`,
        relayServer: '', key, forceRelay, preferRelay: options.preferRelay, fileTransfer: options.fileTransfer, ...quality,
      }, selectCodecs({ vp8: true, reported: true }), controller.signal);
    },
    sendHash(route: Route) { return streams[route]!.sendRaw(encodeMessage({ hash })); },
    sendRefusal(route: Route, error: string) {
      return streams[route]!.sendRaw(encodeMessage({ login_response: { error } }));
    },
  };
}

test('an optional missing KCP helper leaves the original ID connection intact', async t => {
  const fixture = await routingFixture(t, { udpBin: '/nonexistent/rustdesk-udp-kcp' });
  const connected = await fixture.connect();
  assert.equal(connected.gatewayTransport, undefined);
  assert.equal(connected.encrypted, true);
  assert.equal(fixture.idConnections, 1);
  assert.deepEqual(fixture.loginCounts, { direct: 1, relay: 0 });
  connected.stream.close();
});

// The regular JS suite does not require Rust. The native suite uses real UDP
// sockets and the same executable used in production, never an external peer.
const udpBin = process.env.RUSTDESK_TEST_UDP_KCP_BIN;
if (udpBin) {
  for (const udpReply of ['blocked', 'old-server', 'no-peer', 'unsigned', 'wrong-id'] as const) {
    test(`UDP ${udpReply} preserves TCP and logs in only once`, { timeout: 4000 }, async t => {
      const fixture = await routingFixture(t, { udpBin, udpReply, waitForUdpAttempt: true });
      const connected = await fixture.connect();
      assert.equal(connected.route, 'direct');
      assert.equal(connected.gatewayTransport, undefined);
      assert.equal(connected.encrypted, true);
      assert.ok(fixture.probes > 0);
      assert.equal(fixture.udpPunches, udpReply === 'blocked' ? 0 : 1);
      assert.equal(fixture.peerProbes > 0, udpReply === 'no-peer');
      assert.deepEqual(fixture.loginCounts, { direct: 1, relay: 0 });
      connected.stream.close();
    });
  }

  test('after a failed UDP attempt the relay still wins if TCP is unavailable', { timeout: 4_000 }, async t => {
    const fixture = await routingFixture(t, {
      udpBin, udpReply: 'old-server', direct: 'close', waitForUdpAttempt: true,
    });
    const connected = await fixture.connect();
    assert.equal(connected.route, 'relay');
    assert.equal(connected.encrypted, true);
    assert.equal(fixture.udpPunches, 1);
    assert.deepEqual(fixture.loginCounts, { direct: 0, relay: 1 });
    connected.stream.close();
  });

  for (const mode of ['forced', 'defaultForceRelay', 'directIp', 'fileTransfer', 'keyless', 'udpDisabled'] as const) {
    test(`UDP eligibility preserves ${mode} without probing`, async t => {
      const fixture = await routingFixture(t, { udpBin, udpReply: 'blocked', [mode]: true });
      const connected = await fixture.connect(mode === 'forced');
      const relay = mode === 'forced' || mode === 'defaultForceRelay';
      assert.equal(connected.route, relay ? 'relay' : 'direct');
      assert.equal(connected.encrypted, mode !== 'keyless' && mode !== 'directIp');
      assert.equal(fixture.probes, 0);
      // Keyed relay requests use a separate TCP exchange with hbbs.
      assert.equal(fixture.idConnections, mode === 'directIp' ? 0 : relay ? 2 : 1);
      connected.stream.close();
    });
  }

  test('a full UDP helper quota preserves one TCP rendezvous and one encrypted login', { timeout: 5000 }, async t => {
    const fixture = await routingFixture(t, { udpBin, udpReply: 'old-server', udpConcurrency: 1 });
    await t.waitFor(() => assert.ok(canStartUdpHelper()));
    const mapping = await probeUdpMapping('127.0.0.1', fixture.hbbsPort, fixture.controller.signal);
    t.after(mapping.close);
    assert.equal(canStartUdpHelper(), false);
    const probes = fixture.probes;
    const connected = await fixture.connect();
    assert.equal(connected.gatewayTransport, undefined);
    assert.equal(connected.encrypted, true);
    assert.equal(fixture.probes, probes);
    assert.equal(fixture.idConnections, 1);
    assert.deepEqual(fixture.loginCounts, { direct: 1, relay: 0 });
    connected.stream.close();
    mapping.close();
    await t.waitFor(() => assert.ok(canStartUdpHelper()));
  });

  test('aborting during UDP probing does not start a TCP backup', { timeout: 3000 }, async t => {
    const fixture = await routingFixture(t, { udpBin, udpReply: 'blocked' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const rejected = assert.rejects(fixture.connect(), { name: 'AbortError' });
    await fixture.firstProbe.promise;
    fixture.controller.abort();
    await rejected;
    assert.equal(fixture.idConnections, 1);
    assert.deepEqual(fixture.loginCounts, { direct: 0, relay: 0 });
  });
}

test('custom quality and session-end locking reach login over ID direct, relay and direct-IP routes', { timeout: 5_000 }, async t => {
  for (const mode of ['id-direct', 'id-relay', 'direct-ip']) await t.test(mode, async t => {
    const fixture = await routingFixture(t, { directIp: mode === 'direct-ip' });
    const connected = await fixture.connect(mode === 'id-relay', { quality: 'custom', customQuality: 120, fps: 25, lockAfterSessionEnd: true });
    const options = fixture.loginOptions[connected.route]!;
    assert.equal(options.image_quality ?? 0, 0);
    assert.equal(options.custom_image_quality, 60 * 256);
    assert.equal(options.custom_fps, 25);
    assert.equal(options.lock_after_session_end, 2);
    connected.stream.close();
  });
});

for (const oneShot of [false, true]) {
  test(`relay uses ${oneShot ? 'a new' : 'the original'} hbbs connection when the first one ${oneShot ? 'closes' : 'stays open'}`, async t => {
    const fixture = await routingFixture(t, { oneShot });
    const connection = await fixture.connect(true);
    assert.equal(connection.route, 'relay');
    assert.equal(fixture.idConnections, oneShot ? 2 : 1);
    assert.equal(fixture.relayRequests, 1);
    connection.stream.close();
  });
}

test('a relayed desktop starts at the selected high frame rate', async t => {
  const fixture = await routingFixture(t);
  const connected = await fixture.connect(true, { fps: 60 });
  assert.equal(fixture.loginOptions.relay?.custom_fps, 60);
  connected.stream.close();
});

test('a relayed file transfer uses FILE_TRANSFER at rendezvous, relay and login', async t => {
  const fixture = await routingFixture(t, { fileTransfer: true });
  const conn = await fixture.connect(true);
  assert.equal(conn.fileTransferSession, true);
  assert.equal(fixture.relayRequests, 1);
  assert.equal(fixture.loginOptions.relay, undefined);
  conn.stream.close();
});

test('a stalled direct handshake does not delay relay by the direct TCP timeout', { timeout: 5_000 }, async (t) => {
  const fixture = await routingFixture(t, { direct: 'stall' });
  const started = performance.now();
  const connected = await fixture.connect();
  assert.equal(connected.route, 'relay');
  assert.ok(performance.now() - started < 2_000, 'relay wins without waiting 3.5 seconds');
  await fixture.closed.direct.promise;
  assert.deepEqual(fixture.loginCounts, { direct: 0, relay: 1 });
  fixture.controller.abort();
  await fixture.closed.relay.promise;
});

test('a direct winner closes an already connected relay without submitting a second login', { timeout: 5_000 }, async (t) => {
  const fixture = await routingFixture(t, { direct: 'stall', relay: 'stall' });
  const connecting = fixture.connect();
  await fixture.connected.relay.promise;
  await fixture.sendHash('direct');
  const connected = await connecting;
  assert.equal(connected.route, 'direct');
  await fixture.closed.relay.promise;
  assert.deepEqual(fixture.loginCounts, { direct: 1, relay: 0 });
  fixture.controller.abort();
  await fixture.closed.direct.promise;
});

test('preferring relay grants a head start without forcing relay at rendezvous', { timeout: 5_000 }, async t => {
  const fixture = await routingFixture(t, { preferRelay: true, fileTransfer: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const conn = await fixture.connect();
  assert.equal(fixture.requestedForceRelay, false);
  assert.equal(conn.route, 'relay');
  assert.equal(fixture.directSocket, undefined);
  assert.deepEqual(fixture.loginCounts, { direct: 0, relay: 1 });
  conn.stream.close();
});

test('a stalled preferred relay still allows direct to win after 350 ms', { timeout: 5_000 }, async t => {
  const fixture = await routingFixture(t, { preferRelay: true, relay: 'stall' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const connecting = fixture.connect();
  await fixture.connected.relay.promise;
  t.mock.timers.tick(349);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.directSocket, undefined);
  t.mock.timers.tick(1);
  const conn = await connecting;
  assert.equal(conn.route, 'direct');
  await fixture.closed.relay.promise;
  assert.deepEqual(fixture.loginCounts, { direct: 1, relay: 0 });
  conn.stream.close();
});

for (const preferred of ['direct', 'relay'] as const) {
  const backup = preferred === 'relay' ? 'direct' : 'relay';
  test(`${preferred} handshake failure starts ${backup} immediately`, { timeout: 5_000 }, async t => {
    const fixture = await routingFixture(t, { preferRelay: preferred === 'relay', [preferred]: 'close' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    // With no clock ticks, only handshake failure can release the backup.
    const conn = await fixture.connect();
    assert.equal(conn.route, backup);
    assert.equal(fixture.loginCounts[preferred], 0);
    assert.equal(fixture.loginCounts[backup], 1);
    conn.stream.close();
  });
}

test('two ready handshakes still produce one login and close the losing socket', { timeout: 5_000 }, async (t) => {
  const fixture = await routingFixture(t, { direct: 'stall', relay: 'stall' });
  const connecting = fixture.connect();
  await fixture.connected.relay.promise;
  await Promise.all([fixture.sendHash('direct'), fixture.sendHash('relay')]);
  const connected = await connecting;
  const loser = connected.route === 'direct' ? 'relay' : 'direct';
  await fixture.closed[loser].promise;
  assert.equal(fixture.loginCounts[connected.route], 1);
  assert.equal(fixture.loginCounts[loser], 0);
  fixture.controller.abort();
  await fixture.closed[connected.route].promise;
});

test('both failed handshakes retain direct and relay causes', { timeout: 5_000 }, async (t) => {
  const fixture = await routingFixture(t, { direct: 'close', relay: 'close' });
  await assert.rejects(fixture.connect(), (err: unknown) => {
    assert.ok(err instanceof AggregateError);
    assert.equal(err.errors.length, 2);
    assert.match(err.message, /Direct connection failed: .*relay connection failed:/);
    return true;
  });
  await Promise.all([fixture.closed.direct.promise, fixture.closed.relay.promise]);
  assert.deepEqual(fixture.loginCounts, { direct: 0, relay: 0 });
});

test('both failed handshakes preserve the primary structured refusal code on AggregateError', async (t) => {
  const fixture = await routingFixture(t, { direct: 'close', relay: 'stall' });
  const connecting = fixture.connect();
  await fixture.connected.relay.promise;
  await fixture.sendRefusal('relay', 'Wrong Password');
  await assert.rejects(connecting, (err: unknown) => {
    assert.ok(err instanceof AggregateError);
    assert.equal((err as { code?: string }).code, 'HOST_REFUSED');
    assert.equal((err as { stage?: string }).stage, 'identity');
    assert.match(err.message, /Wrong Password/);
    return true;
  });
});

test('cancellation closes both pending handshakes', { timeout: 5_000 }, async (t) => {
  const fixture = await routingFixture(t, { direct: 'stall', relay: 'stall' });
  const connecting = fixture.connect();
  const rejected = assert.rejects(connecting, { name: 'AbortError' });
  await fixture.connected.relay.promise;
  fixture.controller.abort();
  await rejected;
  await Promise.all([fixture.closed.direct.promise, fixture.closed.relay.promise]);
  assert.deepEqual(fixture.loginCounts, { direct: 0, relay: 0 });
});

for (const preferred of ['direct', 'relay'] as const) {
  test(`cancelling during the ${preferred} head start prevents the backup`, { timeout: 5_000 }, async t => {
    const fixture = await routingFixture(t, { preferRelay: preferred === 'relay', [preferred]: 'stall' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const connecting = fixture.connect();
    const rejected = assert.rejects(connecting, { name: 'AbortError' });
    await fixture.connected[preferred].promise;
    fixture.controller.abort();
    await rejected;
    await fixture.closed[preferred].promise;
    if (preferred === 'direct') assert.equal(fixture.relayRequests, 0);
    else assert.equal(fixture.directSocket, undefined);
    assert.deepEqual(fixture.loginCounts, { direct: 0, relay: 0 });
  });
}

test('cancellation as the host sends Hash closes both routes', { timeout: 5_000 }, async (t) => {
  const fixture = await routingFixture(t, { direct: 'stall', relay: 'stall' });
  const connecting = fixture.connect();
  const rejected = assert.rejects(connecting, { name: 'AbortError' });
  await fixture.connected.relay.promise;
  await fixture.sendHash('direct');
  fixture.controller.abort();
  await rejected;
  await Promise.all([fixture.closed.direct.promise, fixture.closed.relay.promise]);
  assert.deepEqual(fixture.loginCounts, { direct: 0, relay: 0 });
});

test('a rejected login is not retried on the other route', { timeout: 5_000 }, async (t) => {
  const fixture = await routingFixture(t, { loginError: 'Wrong Password' });
  await assert.rejects(fixture.connect(), { code: 'PASSWORD_INVALID', stage: 'login', message: 'Wrong Password' });
  await fixture.closed.direct.promise;
  assert.deepEqual(fixture.loginCounts, { direct: 1, relay: 0 });
  assert.equal(fixture.relayRequests, 0);
});

test('a host closing before LoginResponse is a login failure', async t => {
  const fixture = await routingFixture(t, { closeAfterLogin: true });
  await assert.rejects(fixture.connect(), { code: 'CONNECTION_CLOSED', stage: 'login' });
});

test('an IPv6-only ID response still permits forced relay', async t => {
  const fixture = await routingFixture(t, { ipv6Only: true });
  const connected = await fixture.connect(true);
  assert.equal(connected.route, 'relay');
  assert.equal(fixture.directSocket, undefined);
  connected.stream.close();
});

for (const defaultForceRelay of [false, true]) {
  test(`${defaultForceRelay ? 'gateway default' : 'request'} force relay skips direct`, { timeout: 5_000 }, async (t) => {
    const fixture = await routingFixture(t, { defaultForceRelay });
    const connected = await fixture.connect(!defaultForceRelay);
    assert.equal(connected.route, 'relay');
    assert.equal(fixture.requestedForceRelay, true);
    assert.equal(fixture.directSocket, undefined);
    assert.deepEqual(fixture.loginCounts, { direct: 0, relay: 1 });
  });
}
