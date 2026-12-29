// SPDX-License-Identifier: AGPL-3.0-only
// cargo build --locked --manifest-path native/udp-kcp/Cargo.toml --bins --example fixture-peer
// RUSTDESK_TEST_HBBS=/path/to/patched/hbbs node --import tsx --test tests/udp-hbbs.integration.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import dgram from 'node:dgram';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';
import nacl from 'tweetnacl';
import { passwordResponse } from '../server/auth.ts';
import { EncryptedFramedStream, KX_VERSION_LATEST } from '../server/bytesCodec.ts';
import { parseRuntimeConfig, setRuntimeConfig } from '../server/config.ts';
import { connectViaId } from '../server/rustdeskClient.ts';
import { selectCodecs } from '../shared/control.ts';
import { decodeAddrMangle, decodeMessage, encodeIdPk, encodeMessage, encodeRendezvous } from '../shared/protos.ts';

const ip = '127.0.0.1';
const peerId = '123456789';
const hbbs = process.env.RUSTDESK_TEST_HBBS;
const debug = fileURLToPath(new URL('../native/udp-kcp/target/debug/', import.meta.url));
// Only the controlled side needs the registration and incoming punch messages.
const registration = protobuf.parse(`
  syntax = "proto3";
  message RegisterPk { string id = 1; bytes uuid = 2; bytes pk = 3; }
  message RegisterPkResponse { int32 result = 1; }
  message RegisterPeer { string id = 1; }
  message RegisterPeerResponse { bool request_pk = 2; }
  message PunchHole { bytes socket_addr = 1; int32 udp_port = 4; }
  message RendezvousMessage {
    RegisterPeer register_peer = 6;
    RegisterPeerResponse register_peer_response = 7;
    PunchHole punch_hole = 9;
    RegisterPk register_pk = 15;
    RegisterPkResponse register_pk_response = 16;
  }
`, { keepCase: true }).root.lookupType('RendezvousMessage');

async function freePort() {
  // hbbs also binds the NAT and WS ports. Avoid the ephemeral range used by
  // concurrent TCP dialers and check all required listeners before launch.
  for (let i = 0; i < 10; i++) {
    const port = randomInt(24000, 31000);
    const tcp = [];
    const udp = dgram.createSocket('udp4');
    try {
      for (const p of [port - 1, port, port + 2]) {
        const probe = net.createServer().listen(p, ip);
        await once(probe, 'listening');
        tcp.push(probe);
      }
      udp.bind(port, ip);
      await once(udp, 'listening');
      return port;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    } finally {
      udp.close();
      await Promise.all(tcp.map(socket => new Promise(resolve => socket.close(resolve))));
    }
  }
  assert.fail('no free loopback port group for hbbs');
}

async function launch(cleanup, command, args, cwd, env = {}) {
  const child = spawn(command, args, {
    cwd,
    env: { HOME: cwd, ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  await once(child, 'spawn');
  const closed = once(child, 'close');
  cleanup.defer(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), 2_000);
    try { await closed; } finally { clearTimeout(timer); }
  });
  return child;
}

async function startServer(cleanup, dir, port, webRtc) {
  const args = ['-b', ip, '-p', String(port), '-r', ip + ':' + (port + 1)];
  const server = await launch(cleanup, resolve(hbbs), args, dir, {
    TEST_HBBS: 'no', ENABLE_WEBRTC: webRtc, ENABLE_UDP_PUNCH: 'Y', RUST_LOG: 'warn',
    // Prevent hbbs's automatic outbound version check.
    HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1',
  });
  server.stdout.resume();
  for (let i = 0; i < 100; i++) {
    assert.equal(server.exitCode, null, 'hbbs exited during startup');
    const probe = net.connect(port, ip);
    try {
      await once(probe, 'connect');
      return (await readFile(join(dir, 'id_ed25519.pub'), 'utf8')).trim();
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') throw error;
    } finally { probe.destroy(); }
    await sleep(40);
  }
  assert.fail('local hbbs failed to start');
}

function u16(n) {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(n);
  return bytes;
}

async function acceptPunch(cleanup, dir, socket, port, signal) {
  // A concurrent TCP attempt may also request a local address. There is no
  // TCP listener or hbbr in this fixture, so neither can satisfy the login.
  let punch;
  while (!punch?.udp_port) {
    const [packet] = await once(socket, 'message', { signal });
    punch = registration.decode(packet).punch_hole;
  }
  assert.equal(decodeAddrMangle(punch.socket_addr)?.host, ip);
  const peer = await launch(cleanup, join(debug, 'examples/fixture-peer'), ['--hbbs'], dir);
  const sent = encodeRendezvous({ punch_hole_sent: {
    id: peerId, socket_addr: punch.socket_addr, version: '1.5.5',
  } });
  // Only the fixture's data socket can send PunchHoleSent. Its observed port
  // must be reachable by the gateway through the real hbbs response.
  const address = Buffer.from([127, 0, 0, 1]);
  peer.stdin.write(Buffer.concat([address, u16(punch.udp_port), address, u16(port), u16(sent.length), sent]));
  await once(peer.stdout, 'readable', { signal });
  assert.ok(peer.stdout.read(2)?.readUInt16BE() > 0, 'fixture did not bind its UDP port');
  const host = new EncryptedFramedStream(Duplex.from({ readable: peer.stdout, writable: peer.stdin }));
  cleanup.defer(() => host.close());
  return host;
}

async function login(host, signing, password, rejectLogin) {
  const box = nacl.box.keyPair();
  const id = nacl.sign(encodeIdPk(peerId, box.publicKey, KX_VERSION_LATEST), signing.secretKey);
  await host.sendRaw(encodeMessage({ signed_id: { id } }));
  const reply = decodeMessage(await host.next(3_000)).public_key;
  assert.equal(reply?.kx_version, KX_VERSION_LATEST);
  const secret = nacl.box.open(reply.symmetric_value, new Uint8Array(24), reply.asymmetric_value, box.secretKey);
  assert.ok(secret);
  host.setNegotiatedKey(secret, false, {
    initiatorPk: reply.asymmetric_value, responderPk: box.publicKey,
    advertised: KX_VERSION_LATEST, picked: reply.kx_version,
  });
  const hash = { salt: 'local', challenge: 'challenge' };
  await host.sendRaw(encodeMessage({ hash }));
  const request = decodeMessage(await host.next(3_000)).login_request;
  assert.equal(request?.username, peerId);
  assert.deepEqual(request.password, passwordResponse(password, hash.salt, hash.challenge));
  await host.sendRaw(encodeMessage({ login_response: rejectLogin
    ? { error: 'Wrong Password' }
    : { peer_info: { hostname: 'kcp-fixture' } },
  }));
  return host;
}

async function desktop(t, webRtc, scenario = 'login') {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const dir = await mkdtemp(join(tmpdir(), 'rd-udp-integration-'));
  cleanup.defer(() => rm(dir, { recursive: true, force: true }));
  cleanup.defer(setRuntimeConfig(parseRuntimeConfig({
    NODE_ENV: 'test', RUSTDESK_ALLOW_PRIVATE_TARGETS: 'true', RUSTDESK_ENABLE_UDP_PUNCH: 'true',
    RUSTDESK_UDP_KCP_BIN: process.env.RUSTDESK_TEST_UDP_KCP_BIN || join(debug, 'rustdesk-udp-kcp'),
  })));
  const port = await freePort();
  const key = await startServer(cleanup, dir, port, webRtc);
  const socket = dgram.createSocket('udp4');
  socket.bind(0, ip);
  await once(socket, 'listening');
  cleanup.defer(() => socket.close());
  socket.connect(port, ip);
  await once(socket, 'connect');
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10_000), t.signal]);
  cleanup.defer(() => abort.abort());
  const signing = nacl.sign.keyPair();
  const password = randomBytes(16).toString('hex');
  const register = async message => {
    socket.send(registration.encode(message).finish());
    const [packet] = await once(socket, 'message', { signal });
    return registration.decode(packet);
  };
  const pk = await register({ register_pk: { id: peerId, uuid: randomBytes(16), pk: signing.publicKey } });
  assert.equal(pk.register_pk_response?.result, 0);
  const registrationAck = await register({ register_peer: { id: peerId } });
  assert.equal(registrationAck.register_peer_response?.request_pk, false);
  const invalidIdentity = scenario === 'plaintext' || scenario === 'wrong-signer';
  const accept = acceptPunch(cleanup, dir, socket, port, signal).then(async host => {
    if (!invalidIdentity) return login(host, signing, password, scenario === 'reject-login');
    if (scenario === 'plaintext') {
      await host.sendRaw(encodeMessage({ hash: { salt: 'local', challenge: 'challenge' } }));
    } else {
      const box = nacl.box.keyPair();
      const id = nacl.sign(encodeIdPk(peerId, box.publicKey, KX_VERSION_LATEST), nacl.sign.keyPair().secretKey);
      await host.sendRaw(encodeMessage({ signed_id: { id } }));
    }
    // Node can report the rejected peer's closed stdio pipe as a premature close.
    const reply = await host.next(3_000).catch(error => {
      if (error.code === 'ERR_STREAM_PREMATURE_CLOSE') return null;
      throw error;
    });
    assert.equal(reply, null, 'a refused peer must receive neither key exchange nor login');
    abort.abort(); // Only the TCP fallback remains, and this fixture has no TCP host.
  });
  const connecting = connectViaId({
    peerId, password, key, idServer: ip + ':' + port, relayServer: '', forceRelay: false,
  }, selectCodecs({ vp8: true }), signal);
  if (invalidIdentity) {
    await Promise.all([accept, assert.rejects(connecting, { name: 'AbortError' })]);
    return;
  }
  if (scenario === 'reject-login') {
    await Promise.all([accept, assert.rejects(connecting, { code: 'PASSWORD_INVALID', stage: 'login' })]);
    return;
  }
  const [host, connection] = await Promise.all([accept, connecting]);
  cleanup.defer(() => connection.stream.close());
  assert.equal(connection.route, 'direct');
  assert.equal(connection.gatewayTransport, 'udp-kcp');
  assert.equal(connection.gatewayFamily, 'IPv4');
  assert.equal(connection.encrypted, true);
  assert.equal(connection.stream.isSecured(), true);
  assert.equal(connection.peerInfo.hostname, 'kcp-fixture');
  assert.ok(decodeMessage(await host.next(2_000)).misc?.option);
  assert.ok(decodeMessage(await host.next(2_000)).misc?.refresh_video);
  const data = randomBytes(64 * 1024);
  await host.sendRaw(encodeMessage({ video_frame: { vp8s: { frames: [{ key: true, data }] } } }));
  const frame = decodeMessage(await connection.stream.next(3_000)).video_frame?.vp8s?.frames[0];
  assert.ok(frame?.data?.equals(data), 'reassembled video payload differs from the original');
  connection.stream.close();
  assert.ok(connection.stream.isClosed);
}

for (const webRtc of ['Y', 'N']) {
  test(`patched hbbs registers a peer and routes encrypted desktop login and video over KCP (ENABLE_WEBRTC=${webRtc})`, {
    skip: !hbbs && 'set RUSTDESK_TEST_HBBS to a local patched binary', timeout: 18_000,
  }, t => desktop(t, webRtc));
}

test('a rejected KCP login returns the login error without retrying via another transport', {
  skip: !hbbs && 'set RUSTDESK_TEST_HBBS to a local patched binary', timeout: 18_000,
}, t => desktop(t, 'Y', 'reject-login'));

for (const scenario of ['plaintext', 'wrong-signer']) {
  test(`KCP refuses a ${scenario} host before sending a login`, {
    skip: !hbbs && 'set RUSTDESK_TEST_HBBS to a local patched binary', timeout: 18_000,
  }, t => desktop(t, 'Y', scenario));
}
