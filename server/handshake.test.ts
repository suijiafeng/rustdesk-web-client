import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import test, { type TestContext } from 'node:test';
import nacl from 'tweetnacl';
import { BytesFrameDecoder, EncryptedFramedStream, encodeBytesFrame } from './bytesCodec.ts';
import {
  clearRendezvousKeyExchangeCache,
  UnexpectedKeyExchangeError,
  isRendezvousKeyExchangeAbsent,
  peerSignKey,
  readUntilHash,
  startRendezvous,
} from './handshake.ts';
import { connectDirect } from './rustdeskClient.ts';
import { selectCodecs } from '../shared/control.ts';
import { initialPermissions, sessionPermissions } from '../shared/peer.ts';
import { decodeMessage, encodeIdPk, encodeMessage } from '../shared/protos.ts';

const peerId = '123456789';
const hash = { salt: 'test-salt', challenge: 'test-challenge' };

async function hostFixture(t: TestContext, first: Record<string, unknown>, beforeHash: Record<string, unknown>[] = []) {
  const frames: Buffer[] = [];
  let host: net.Socket | undefined;
  const server = net.createServer(socket => {
    host = socket;
    socket.on('error', () => {});
    const decoder = new BytesFrameDecoder();
    socket.on('data', chunk => frames.push(...decoder.push(Buffer.from(chunk))));
    // A malicious peer can pipeline a plaintext Hash after its bogus identity.
    socket.write(Buffer.concat([first, ...beforeHash, { hash }].map(message => encodeBytesFrame(encodeMessage(message)))));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = net.createConnection({ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port });
  const stream = new EncryptedFramedStream(socket);
  await once(socket, 'connect');
  t.after(async () => {
    stream.close();
    host?.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { stream, frames };
}

test('trusted host identities cannot downgrade to a plaintext challenge', async t => {
  const signing = nacl.sign.keyPair();
  const box = nacl.box.keyPair();
  const signed = (id: string, pk: Uint8Array) => nacl.sign(encodeIdPk(id, pk, 1), signing.secretKey);
  const corrupted = signed(peerId, box.publicKey);
  corrupted[0] ^= 0xff;
  const cases = [
    { name: 'bad signature', first: { signed_id: { id: corrupted } }, reason: /signature verification failed/ },
    { name: 'wrong device', first: { signed_id: { id: signed('987654321', box.publicKey) } }, reason: /does not match/ },
    { name: 'invalid exchange key', first: { signed_id: { id: signed(peerId, new Uint8Array(31)) } }, reason: /key length/ },
    { name: 'stripped identity', first: { hash }, reason: /signature is required/ },
  ];
  for (const item of cases) {
    await t.test(item.name, async context => {
      const f = await hostFixture(context, item.first);
      await assert.rejects(readUntilHash(f.stream, signing.publicKey, peerId), item.reason);
      assert.equal(f.frames.length, 0, 'A rejected identity must not receive an empty PublicKey or login');
    });
  }
});

test('a configured trust root rejects missing signed peer keys', () => {
  const root = nacl.sign.keyPair();
  const key = Buffer.from(root.publicKey).toString('base64');
  for (const signed of [undefined, new Uint8Array()]) {
    assert.throws(() => peerSignKey(key, signed, peerId), /did not provide a signed peer public key/);
  }
  assert.equal(peerSignKey('', undefined, peerId), null);
});

test('legacy direct connections with no trusted key still accept a plaintext Hash', async t => {
  const f = await hostFixture(t, { hash });
  const permissions = initialPermissions();
  assert.deepEqual(await readUntilHash(f.stream, null, '', permissions), { hash, encrypted: false });
  assert.equal(sessionPermissions(permissions).keyboardAllowed, undefined);
  assert.equal(f.frames.length, 0);
});

test('keyboard denial before Hash survives login permission initialization', async t => {
  const f = await hostFixture(t, { signed_id: { id: Buffer.from('legacy identity') } }, [
    { misc: { permission_info: {} } },
  ]);
  const permissions = initialPermissions();
  await readUntilHash(f.stream, null, '', permissions);
  assert.equal(sessionPermissions(permissions).keyboardAllowed, false);
});

test('legacy unsigned direct negotiation remains explicit when no trusted peer key exists', async t => {
  const f = await hostFixture(t, { signed_id: { id: Buffer.from('untrusted legacy identity') } });
  assert.deepEqual(await readUntilHash(f.stream, null, ''), { hash, encrypted: false });
  // sendRaw resolves after handing bytes to TCP; wait for their receipt.
  for (let i = 0; !f.frames.length && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(decodeMessage(f.frames[0]).public_key);
  assert.equal(f.stream.isSecured(), false);
});

test('only a rendezvous response confirms a negative probe, and late exchanges require a fresh handshake', async t => {
  clearRendezvousKeyExchangeCache();
  t.after(clearRendezvousKeyExchangeCache);
  const key = Buffer.alloc(32, 5).toString('base64');
  const server = 'id.example.test:21116';
  const timeout = new Error('timed out waiting for host response');
  const { encodeRendezvous } = await import('../shared/protos.ts');
  const reply = encodeRendezvous({ punch_hole_response: { socket_addr: Buffer.of(1) } });
  const late = encodeRendezvous({ key_exchange: {} });
  const stream = (...frames: Array<Error | Buffer>) => ({
    connectRttMs: 10,
    async next() {
      const next = frames.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    },
  }) as unknown as EncryptedFramedStream;

  const first = await startRendezvous(stream(timeout, late), key, server);
  assert.equal(isRendezvousKeyExchangeAbsent(server), false);
  await assert.rejects(first.next(100), UnexpectedKeyExchangeError);
  await assert.rejects(startRendezvous(stream(timeout), key, server, true), /Required rendezvous/);
  const normal = await startRendezvous(stream(timeout, reply), key, server);
  assert.equal(isRendezvousKeyExchangeAbsent(server), false);
  await normal.next(100);
  assert.equal(isRendezvousKeyExchangeAbsent(server), true);
  const cached = await startRendezvous(stream(reply, timeout), key, server);
  assert.ok((await cached.next(100)).punch_hole_response);
  await assert.rejects(cached.next(100), /timed out/);
  assert.equal(isRendezvousKeyExchangeAbsent(server), true, 'a later failure cannot invalidate a confirmed response');
  const stale = await startRendezvous(stream(late), key, server);
  await assert.rejects(stale.next(100), UnexpectedKeyExchangeError);
  assert.equal(isRendezvousKeyExchangeAbsent(server), false);
});

test('a verified rendezvous server requires another exchange on subsequent connections', async t => {
  clearRendezvousKeyExchangeCache();
  t.after(clearRendezvousKeyExchangeCache);
  const root = nacl.sign.keyPair();
  const serverBox = nacl.box.keyPair();
  const keyB64 = Buffer.from(root.publicKey).toString('base64');
  const cacheKey = '127.0.0.1:29117';
  const { encodeRendezvous } = await import('../shared/protos.ts');

  const proSockets = new Set<net.Socket>();
  const pro = net.createServer(socket => {
    proSockets.add(socket);
    socket.on('close', () => proSockets.delete(socket));
    socket.on('error', () => {});
    const signedPk = nacl.sign(serverBox.publicKey, root.secretKey);
    socket.write(encodeBytesFrame(encodeRendezvous({ key_exchange: { keys: [Buffer.from(signedPk)], version: 0 } })));
  });
  pro.listen(0, '127.0.0.1');
  await once(pro, 'listening');
  const proPort = (pro.address() as net.AddressInfo).port;
  t.after(async () => {
    for (const s of proSockets) s.destroy();
    await new Promise<void>(resolve => pro.close(() => resolve()));
  });

  const s2Socket = net.createConnection({ host: '127.0.0.1', port: proPort });
  const s2 = new EncryptedFramedStream(s2Socket);
  await once(s2Socket, 'connect');
  try {
    assert.equal((await startRendezvous(s2, keyB64, cacheKey)).secured, true);
    const silent = { next: async () => { throw new Error('timed out'); } } as unknown as EncryptedFramedStream;
    await assert.rejects(startRendezvous(silent, keyB64, cacheKey), /Required rendezvous/);
    assert.equal(s2.isSecured(), true);
  } finally {
    s2.close();
  }
});

test('connectViaId retries with secureRendezvous when a cached server sends key_exchange', async t => {
  const { parseRuntimeConfig, setRuntimeConfig } = await import('./config.ts');
  const { connectViaId } = await import('./rustdeskClient.ts');
  const { encodeAddrMangle, encodeRendezvous, decodeRendezvous } = await import('../shared/protos.ts');
  t.after(setRuntimeConfig(parseRuntimeConfig({ NODE_ENV: 'test', RUSTDESK_ALLOW_PRIVATE_TARGETS: 'true' })));
  clearRendezvousKeyExchangeCache();
  t.after(() => clearRendezvousKeyExchangeCache());

  const root = nacl.sign.keyPair();
  const serverBox = nacl.box.keyPair();
  const peerSign = nacl.sign.keyPair();
  const peerBox = nacl.box.keyPair();
  const keyB64 = Buffer.from(root.publicKey).toString('base64');
  const signedPeerPk = nacl.sign(encodeIdPk(peerId, peerSign.publicKey, 0), root.secretKey);
  const signedIdMsg = nacl.sign(encodeIdPk(peerId, peerBox.publicKey, 0), peerSign.secretKey);

  const hostSockets = new Set<net.Socket>();
  const hostServer = net.createServer(socket => {
    hostSockets.add(socket);
    socket.on('close', () => hostSockets.delete(socket));
    socket.on('error', () => {});
    const stream = new EncryptedFramedStream(socket);
    void (async () => {
      await stream.sendRaw(encodeMessage({ signed_id: { id: Buffer.from(signedIdMsg) } }));
      const pkRaw = await stream.next(2000);
      if (!pkRaw) return;
      const pkMsg = decodeMessage(pkRaw).public_key!;
      const sym = nacl.box.open(
        new Uint8Array(pkMsg.symmetric_value!), new Uint8Array(24),
        new Uint8Array(pkMsg.asymmetric_value!), peerBox.secretKey,
      )!;
      stream.setNegotiatedKey(sym, false, {
        initiatorPk: new Uint8Array(pkMsg.asymmetric_value!), responderPk: peerBox.publicKey, advertised: 0, picked: 0,
      });
      await stream.sendRaw(encodeMessage({ hash }));
      const loginRaw = await stream.next(2000);
      if (!loginRaw) return;
      await stream.sendRaw(encodeMessage({ login_response: { peer_info: { hostname: 'upgraded-peer' } } }));
    })().catch(() => {}).finally(() => { /* keep open until client closes */ });
  });
  hostServer.listen(0, '127.0.0.1');
  await once(hostServer, 'listening');
  const hostPort = (hostServer.address() as net.AddressInfo).port;
  t.after(async () => {
    for (const s of hostSockets) s.destroy();
    await new Promise<void>(resolve => hostServer.close(() => resolve()));
  });

  let mode: 'silent' | 'pro' = 'silent';
  let proAttempts = 0;
  let proSecured = false;
  const hbbsSockets = new Set<net.Socket>();
  const hbbs = net.createServer(socket => {
    hbbsSockets.add(socket);
    socket.on('close', () => hbbsSockets.delete(socket));
    socket.on('error', () => {});
    const stream = new EncryptedFramedStream(socket);
    void (async () => {
      if (mode === 'silent') {
        const first = await stream.next(2000);
        if (!first) return;
        await stream.sendRaw(encodeRendezvous({
          punch_hole_response: { socket_addr: encodeAddrMangle('127.0.0.1', hostPort), pk: Buffer.from(signedPeerPk) },
        }));
      } else {
        proAttempts++;
        const signedKx = nacl.sign(serverBox.publicKey, root.secretKey);
        await stream.sendRaw(encodeRendezvous({ key_exchange: { keys: [Buffer.from(signedKx)], version: 0 } }));
        const reply = await stream.next(2000);
        if (!reply) return;
        const kx = decodeRendezvous(reply).key_exchange;
        if (!kx?.keys || kx.keys.length !== 2) return;
        const sym = nacl.box.open(new Uint8Array(kx.keys[1]), new Uint8Array(24), new Uint8Array(kx.keys[0]), serverBox.secretKey)!;
        stream.setNegotiatedKey(sym, false, { initiatorPk: new Uint8Array(kx.keys[0]), responderPk: serverBox.publicKey, advertised: 0, picked: 0 });
        proSecured = true;
        const req = await stream.next(2000);
        if (!req) return;
        await stream.sendRaw(encodeRendezvous({
          punch_hole_response: { socket_addr: encodeAddrMangle('127.0.0.1', hostPort), pk: Buffer.from(signedPeerPk) },
        }));
      }
      await stream.next(1000).catch(() => null);
      stream.close();
    })().catch(() => {});
  });
  hbbs.listen(0, '127.0.0.1');
  await once(hbbs, 'listening');
  const hbbsPort = (hbbs.address() as net.AddressInfo).port;
  t.after(async () => {
    for (const s of hbbsSockets) s.destroy();
    await new Promise<void>(resolve => hbbs.close(() => resolve()));
  });

  const target = { peerId, password: 'pw', idServer: `127.0.0.1:${hbbsPort}`, relayServer: '', key: keyB64, forceRelay: false };
  const codecs = { vp8: true, vp9: false, h264: false, h265: false, av1: false, reported: true };
  const c1 = await connectViaId(target, codecs);
  c1.stream.close();
  assert.equal(isRendezvousKeyExchangeAbsent(`127.0.0.1:${hbbsPort}`), true);

  mode = 'pro';
  const c2 = await connectViaId(target, codecs);
  c2.stream.close();
  assert.equal(proSecured, true, 'cached absence must self-heal to encrypted rendezvous');
  assert.equal(proAttempts, 2, 'first cached attempt detects key_exchange, second retries with encryption');
  assert.equal(isRendezvousKeyExchangeAbsent(`127.0.0.1:${hbbsPort}`), false);
});

test('rendezvousProbeTimeoutMs scales from TCP connect RTT within 250ms..700ms bounds', async () => {
  const { rendezvousProbeTimeoutMs } = await import('./handshake.ts');
  assert.equal(rendezvousProbeTimeoutMs(0), 700);
  assert.equal(rendezvousProbeTimeoutMs(Number.NaN), 700);
  assert.equal(rendezvousProbeTimeoutMs(10), 250);
  assert.equal(rendezvousProbeTimeoutMs(80), 340);
  assert.equal(rendezvousProbeTimeoutMs(250), 700);
});

test('gateway answers a host delay probe while waiting for LoginResponse', async t => {
  const stream = new EncryptedFramedStream(new net.Socket());
  t.after(() => stream.close());
  const packets = [
    encodeMessage({ hash }),
    encodeMessage({ test_delay: { target_bitrate: 3763 } }),
    encodeMessage({ login_response: { peer_info: { hostname: 'desktop' } } }),
  ];
  const sent: Uint8Array[] = [];
  t.mock.method(EncryptedFramedStream, 'connect', async () => stream);
  t.mock.method(stream, 'next', async () => packets.shift() ?? null);
  t.mock.method(stream, 'sendRaw', async (packet: Uint8Array) => { sent.push(packet); });
  await connectDirect({ host: '127.0.0.1', port: 21118, password: 'pw' }, selectCodecs());
  const messages = sent.map(packet => decodeMessage(packet));
  assert.equal(messages.filter(m => m.login_request).length, 1);
  assert.equal(messages[1]?.test_delay?.target_bitrate, 3763);
  assert.equal(messages.filter(m => m.test_delay && !m.test_delay.from_client).length, 1);
});

test('readUntilHash skips pre-handshake permission_info and reports host refusal reasons', async t => {
  const f = await hostFixture(t, { misc: { permission_info: {} } });
  const permissions = initialPermissions();
  assert.deepEqual(await readUntilHash(f.stream, null, '', permissions), { hash, encrypted: false });
  assert.equal(sessionPermissions(permissions).keyboardAllowed, false);

  for (const [label, refusal, expected, expectedCode] of [
    ['close_reason', { misc: { close_reason: 'Direct IP disabled' } }, /Direct IP disabled/, 'HOST_REFUSED'],
    ['message_box', { message_box: { text: 'Not whitelisted' } }, /Not whitelisted/, 'HOST_REFUSED'],
    ['login_response_error', { login_response: { error: 'Connection rejected' } }, /Connection rejected/, 'HOST_REFUSED'],
    ['login_response_rate_limit', { login_response: { error: 'Too many failed attempts' } }, /Too many failed attempts/, 'RATE_LIMITED'],
  ] as const) {
    await t.test(`readUntilHash ${label}`, async context => {
      const refused = await hostFixture(context, refusal);
      await assert.rejects(readUntilHash(refused.stream, null, ''), (error: unknown) => {
        assert.match(error instanceof Error ? error.message : String(error), expected);
        assert.equal((error as { code?: string }).code, expectedCode);
        return true;
      });
    });
    await t.test(`recvHash ${label}`, async context => {
      const refused = await hostFixture(context, { signed_id: { id: Buffer.from('legacy') } }, [refusal]);
      await assert.rejects(readUntilHash(refused.stream, null, ''), (error: unknown) => {
        assert.match(error instanceof Error ? error.message : String(error), expected);
        assert.equal((error as { code?: string }).code, expectedCode);
        return true;
      });
    });
  }
});
