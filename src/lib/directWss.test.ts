import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { Buffer } from 'buffer';
import nacl from 'tweetnacl';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  ConnTypeValues,
  IdPkProto,
  decodeMessage,
  decodeRendezvous,
  encodeMessage,
  encodeRendezvous,
} from '../../shared/protos.ts';
import { StreamCipher } from '../../shared/streamCipher.ts';
import { encodeEndpoint } from '../../shared/webrtc.ts';
import { selectCodecs } from '../../shared/control.ts';
import { parseConnectInput } from '../../shared/connectMessage.ts';
import { openFileSocket } from './openFileConnection.ts';
import { FileTransferSession } from './fileTransferSession.ts';
import { MAX_WSS_LENGTH } from '../../shared/serverAddress.ts';
import { parseDirectWssEndpoints } from './directWss/endpoints.ts';
import { connectDirectWssRelay } from './directWss/relay.ts';
import { connectWebRtcDirectWss } from './directWss/signaling.ts';
import { createNativeSession } from './webrtc/session.ts';
import { openSessionSocket, RemoteSocket } from './remoteSocket.ts';
import { RouteQuality } from './routeQuality.ts';
import { computeDiagnosticsSummary, createDiagnosticsState } from './diagnostics.ts';

const peerId = '123456789';
const rootKey = nacl.sign.keyPair();
const peerSignKey = nacl.sign.keyPair();
const hostBoxKey = nacl.box.keyPair();
const serverKeyB64 = Buffer.from(rootKey.publicKey).toString('base64');
const signedPeerPk = nacl.sign(
  IdPkProto.encode(IdPkProto.create({ id: peerId, pk: peerSignKey.publicKey })).finish(),
  rootKey.secretKey,
);
const fingerprint = 'sha-256 ' + Array(32).fill('B4').join(':');
const sdp = `v=0\r\na=fingerprint:${fingerprint}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`;

class MockWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.CONNECTING;
  binaryType: BinaryType = 'arraybuffer';
  bufferedAmount = 0;
  sent: Array<string | Uint8Array> = [];
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  onclose: ((event?: unknown) => void) | null = null;

  constructor(public readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.({});
  }

  send(data: string | Uint8Array): void {
    this.sent.push(typeof data === 'string' ? data : new Uint8Array(data));
  }

  receiveBinary(bytes: Uint8Array): void {
    const copy = new Uint8Array(bytes);
    this.onmessage?.({ data: copy.buffer });
  }

  fail(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onerror?.({});
  }

  close(): void {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code: 1000 });
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function installMockWebSocket(t: TestContext): void {
  MockWebSocket.instances = [];
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { value: MockWebSocket, configurable: true });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, 'WebSocket', prev);
  });
}

test('parseDirectWssEndpoints normalizes reverse-proxy URLs and rejects invalid values', () => {
  assert.deepEqual(parseDirectWssEndpoints('https://rd.example.com'), {
    base: 'wss://rd.example.com',
    idUrl: 'wss://rd.example.com/ws/id',
    relayUrl: 'wss://rd.example.com/ws/relay',
  });
  assert.deepEqual(parseDirectWssEndpoints('rd.example.com:8443/prefix/'), {
    base: 'wss://rd.example.com:8443/prefix',
    idUrl: 'wss://rd.example.com:8443/prefix/ws/id',
    relayUrl: 'wss://rd.example.com:8443/prefix/ws/relay',
  });
  assert.deepEqual(parseDirectWssEndpoints('wss://rd.example.com/ws/id'), {
    base: 'wss://rd.example.com',
    idUrl: 'wss://rd.example.com/ws/id',
    relayUrl: 'wss://rd.example.com/ws/relay',
  });
  assert.deepEqual(parseDirectWssEndpoints('http://127.0.0.1:8080'), {
    base: 'ws://127.0.0.1:8080',
    idUrl: 'ws://127.0.0.1:8080/ws/id',
    relayUrl: 'ws://127.0.0.1:8080/ws/relay',
  });
  assert.equal(parseDirectWssEndpoints(''), null);
  assert.equal(parseDirectWssEndpoints('javascript:alert(1)'), null);
  assert.equal(parseDirectWssEndpoints('https://user:pass@rd.example.com'), null);
  assert.equal(parseDirectWssEndpoints('https://rd.example.com?foo=bar'), null);
});

test('direct WSS checks the original authority and limits the saved base without losing proxy paths', () => {
  const longest = 'wss://[2001:db8::1]:8443/proxy/'.padEnd(MAX_WSS_LENGTH, 'x');
  assert.equal(parseDirectWssEndpoints(longest)?.base, longest);
  for (const raw of [
    longest + 'x', 'wss://host/' + '路'.repeat(300), 'wss://host/a\u200bb', 'wss://host/\n',
    'wss://host:/proxy', 'ws://host:0', 'wss://[::1]:65536', 'wss://127.1', 'wss://0127.0.0.1',
    'https://-host.test', 'wss://bad..example', 'wss:///host', 'wss://%65xample.com',
  ]) assert.equal(parseDirectWssEndpoints(raw), null, raw);
});

async function sendSignedHostChallenge(relayWs: MockWebSocket): Promise<StreamCipher> {
  const signedHostId = nacl.sign(
    IdPkProto.encode(IdPkProto.create({ id: peerId, pk: hostBoxKey.publicKey, kx_version: 1 })).finish(),
    peerSignKey.secretKey,
  );
  relayWs.receiveBinary(encodeMessage({ signed_id: { id: signedHostId } }));
  await flush();

  const pubKeyMsg = decodeMessage(relayWs.sent[1] as Uint8Array).public_key;
  assert.equal(pubKeyMsg?.kx_version, 1);
  const clientEphemeralPk = new Uint8Array(pubKeyMsg!.asymmetric_value!);
  const symmetricKey = nacl.box.open(
    new Uint8Array(pubKeyMsg!.symmetric_value!),
    new Uint8Array(24),
    clientEphemeralPk,
    hostBoxKey.secretKey,
  );
  assert.ok(symmetricKey);

  const hostCipher = StreamCipher.fromNegotiated(symmetricKey, false, {
    initiatorPk: clientEphemeralPk,
    responderPk: hostBoxKey.publicKey,
    advertised: 1,
    picked: 1,
  });

  // Host sends encrypted Hash challenge
  relayWs.receiveBinary(hostCipher.seal(encodeMessage({ hash: { salt: 's1', challenge: 'c1' } })));
  await flush();
  return hostCipher;
}

test('connectDirectWssRelay completes end-to-end kx_version=1 encrypted handshake over /ws/id and /ws/relay', async t => {
  installMockWebSocket(t);
  const endpoints = parseDirectWssEndpoints('https://rd.example.test')!;
  const abort = new AbortController();
  const promise = connectDirectWssRelay(
    endpoints,
    {
      type: 'connect',
      mode: 'id',
      peerId,
      idServer: 'rd.example.test',
      relayServer: 'RELAY.example.test:21117',
      key: serverKeyB64,
      password: 'secret-host-password',
      fps: 60,
    },
    abort.signal,
  );

  // 1. /ws/id PunchHoleRequest (force_relay) -> direct RelayResponse with server-signed peer pk
  assert.equal(MockWebSocket.instances.length, 1);
  const idWs = MockWebSocket.instances[0];
  assert.equal(idWs.url, 'wss://rd.example.test/ws/id');
  idWs.open();
  await flush();

  const punchReq = decodeRendezvous(idWs.sent[0] as Uint8Array).punch_hole_request;
  assert.equal(punchReq?.id, peerId);
  assert.equal(punchReq?.force_relay, true);
  assert.equal(punchReq?.licence_key, serverKeyB64);

  const relayUuid = 'relay-uuid-direct-1';
  idWs.receiveBinary(
    encodeRendezvous({
      relay_response: {
        uuid: relayUuid,
        relay_server: 'relay.example.test',
        pk: signedPeerPk,
      },
    }),
  );
  await flush();

  // 2. /ws/relay RequestRelay -> SignedId (kx_version=1) -> PublicKey -> encrypted Hash -> LoginRequest -> LoginResponse
  assert.equal(MockWebSocket.instances.length, 2);
  const relayWs = MockWebSocket.instances[1];
  assert.equal(relayWs.url, 'wss://rd.example.test/ws/relay');
  assert.equal(idWs.readyState, MockWebSocket.CLOSED);
  relayWs.open();
  await flush();

  const relayJoin = decodeRendezvous(relayWs.sent[0] as Uint8Array).request_relay;
  assert.equal(relayJoin?.uuid, relayUuid);

  const hostCipher = await sendSignedHostChallenge(relayWs);
  const loginPlain = hostCipher.open(relayWs.sent[2] as Uint8Array);
  const login = decodeMessage(loginPlain).login_request;
  assert.equal(login?.username, peerId);
  assert.equal(login?.option?.custom_fps, 60, 'relay starts at the selected frame rate');
  const expectedPw = sha256(Buffer.concat([sha256(Buffer.from('secret-host-password' + 's1')), Buffer.from('c1')]));
  assert.deepEqual(Buffer.from(login!.password!), Buffer.from(expectedPw));
  relayWs.receiveBinary(hostCipher.seal(encodeMessage({ test_delay: { target_bitrate: 3763 } })));

  relayWs.receiveBinary(
    hostCipher.seal(
      encodeMessage({
        login_response: {
          peer_info: { hostname: 'wss-host', platform: 'Linux', version: '1.5.3', features: { privacy_mode: true } },
        },
      }),
    ),
  );

  const conn = await promise;
  assert.equal(conn.route, 'wss-relay');
  assert.equal(conn.encrypted, true);
  assert.equal(conn.peerInfo.hostname, 'wss-host');

  // Verify createNativeSession runs over the direct WSS relay connection
  const replies: Array<string | ArrayBuffer> = [];
  const session = createNativeSession(conn, selectCodecs(), data => replies.push(data), () => {});
  t.after(() => session.close());
  session.start();
  await flush();
  assert.ok(replies.some(r => typeof r === 'string' && JSON.parse(r).type === 'status' && JSON.parse(r).state === 'live'));
  session.send({ type: 'privacy', enabled: true });
  await flush();
  const hostMessages = relayWs.sent.slice(3).map(frame => decodeMessage(hostCipher.open(frame as Uint8Array)));
  assert.equal(hostMessages[0]?.test_delay?.target_bitrate, 3763);
  assert.equal(hostMessages.filter(m => m.test_delay && !m.test_delay.from_client).length, 1);
  assert.equal(hostMessages.at(-2)?.misc?.option?.lock_after_session_end, 2);
  assert.equal(hostMessages.at(-1)?.misc?.toggle_privacy_mode?.on, true);
});

async function startRelay(t: TestContext, options: { idServer?: string; relayServer?: string; fileTransfer?: boolean } = {}) {
  installMockWebSocket(t);
  const endpoints = parseDirectWssEndpoints('https://rd.example.test')!;
  const abort = new AbortController();
  const promise = connectDirectWssRelay(
    endpoints,
    { type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test', key: serverKeyB64, password: 'pw', ...options },
    abort.signal,
  );
  const [first] = MockWebSocket.instances;
  assert.equal(first.url, endpoints.idUrl);
  first.open();
  await flush();
  return { first, promise, abort };
}

const offeredRelay = 'peer-offered-relay.example.test';
const manualRelay = 'manual-relay.example.test:21117';

test('direct WSS classifies a failed host probe reply after password submission as a login failure', async t => {
  const { first, promise } = await startRelay(t);
  first.receiveBinary(encodeRendezvous({ relay_response: { uuid: 'uuid-1', pk: signedPeerPk } }));
  await flush();
  const relay = MockWebSocket.instances[1];
  relay.open();
  await flush();
  const hostCipher = await sendSignedHostChallenge(relay);
  assert.ok(decodeMessage(hostCipher.open(relay.sent[2] as Uint8Array)).login_request);

  const send = t.mock.method(relay, 'send', () => { throw new Error('simulated send failure'); });
  relay.receiveBinary(hostCipher.seal(encodeMessage({ test_delay: {} })));
  await assert.rejects(promise, { code: 'CONNECTION_CLOSED', stage: 'login' });
  assert.equal(send.mock.callCount(), 1);
  assert.equal(MockWebSocket.instances.length, 2);
});

async function requestRelay(first: MockWebSocket, pk?: Uint8Array, hint = offeredRelay) {
  first.receiveBinary(encodeRendezvous({
    punch_hole_response: { socket_addr: Uint8Array.of(1, 2, 3, 4, 5, 6), relay_server: hint, pk },
  }));
  await flush();
  assert.equal(first.readyState, MockWebSocket.CLOSED);
  assert.equal(MockWebSocket.instances.length, 2);
  const second = MockWebSocket.instances[1];
  assert.equal(second.url, first.url);
  return second;
}

for (const [configured, offered, expected] of [
  ['relay.test', 'RELAY.test.:21127', 'RELAY.test.:21127'],
  ['relay.test', '', 'relay.test:21127'],
  ['relay.test', 'other.test:21127', 'relay.test:21127'],
  ['relay.test:21117', 'relay.test:21127', 'relay.test:21117'],
  ['2001:0db8::1', '[2001:db8::1]:21127', '[2001:db8::1]:21127'],
  ['2001:db8::1', '', '[2001:db8::1]:21127'],
  ['', 'other.test:31117', 'other.test:31117'],
]) {
  test(`WSS sends ${expected} in RequestRelay for setting "${configured}" and offer "${offered}"`, async t => {
    const { first, promise, abort } = await startRelay(t, { idServer: 'id.test:21126', relayServer: configured });
    const second = await requestRelay(first, signedPeerPk, offered);
    second.open();
    await flush();
    const request = decodeRendezvous(second.sent[0] as Uint8Array).request_relay;
    assert.equal(request?.relay_server, expected);
    second.receiveBinary(encodeRendezvous({ relay_response: {} }));
    await flush();
    assert.equal(MockWebSocket.instances[2]?.url, 'wss://rd.example.test/ws/relay');
    abort.abort();
    await assert.rejects(promise, { name: 'AbortError' });
  });
}

for (const [name, fileTransfer] of [
  ['uses the suggested relay and the first signed key on an empty acknowledgement', false],
  ['uses the manual relay and a late signed key for encrypted file transfer', true],
] as const) {
  test('connectDirectWssRelay ' + name, async t => {
    const { first, promise } = await startRelay(t, { fileTransfer, relayServer: fileTransfer ? manualRelay : undefined });
    const type = fileTransfer ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN;
    const punch = decodeRendezvous(first.sent[0] as Uint8Array).punch_hole_request;
    assert.equal(punch?.force_relay, true);
    assert.equal(punch?.conn_type ?? ConnTypeValues.DEFAULT_CONN, type);

    const second = await requestRelay(first, fileTransfer ? undefined : signedPeerPk);
    second.open();
    await flush();
    const request = decodeRendezvous(second.sent[0] as Uint8Array).request_relay;
    assert.equal(request?.id, peerId);
    assert.equal(request?.relay_server, fileTransfer ? manualRelay : offeredRelay);
    assert.equal(request?.secure, true);
    assert.equal(request?.licence_key, serverKeyB64);
    assert.equal(request?.conn_type ?? ConnTypeValues.DEFAULT_CONN, type);
    assert.ok(request?.uuid);

    // An acknowledgement may omit the UUID and any key already sent with PunchHoleResponse.
    second.receiveBinary(encodeRendezvous({
      relay_response: fileTransfer ? { pk: signedPeerPk, relay_server: manualRelay } : {},
    }));
    await flush();
    assert.equal(second.readyState, MockWebSocket.CLOSED);
    assert.equal(MockWebSocket.instances.length, 3);
    const relay = MockWebSocket.instances[2];
    assert.equal(relay.url, 'wss://rd.example.test/ws/relay');
    relay.open();
    await flush();
    const join = decodeRendezvous(relay.sent[0] as Uint8Array).request_relay;
    assert.equal(join?.uuid, request.uuid);
    assert.equal(join?.conn_type ?? ConnTypeValues.DEFAULT_CONN, type);

    const hostCipher = await sendSignedHostChallenge(relay);
    const login = decodeMessage(hostCipher.open(relay.sent[2] as Uint8Array)).login_request;
    assert.equal(login?.username, peerId);
    assert.equal(!!login?.file_transfer, fileTransfer);
    assert.equal(!!login?.option, !fileTransfer);
    relay.receiveBinary(
      hostCipher.seal(encodeMessage({ login_response: { peer_info: { hostname: 'punch-then-relay-host' } } })),
    );
    const conn = await promise;
    assert.equal(conn.route, 'wss-relay');
    assert.equal(conn.encrypted, true);
    assert.equal(conn.fileTransferSession, fileTransfer);
    assert.equal(conn.peerInfo.hostname, 'punch-then-relay-host');
    conn.stream.close();
  });
}

const forgedPk = nacl.sign(
  IdPkProto.encode(IdPkProto.create({ id: peerId, pk: peerSignKey.publicKey })).finish(),
  nacl.sign.keyPair().secretKey,
);
const changedPk = nacl.sign(
  IdPkProto.encode(IdPkProto.create({ id: peerId, pk: nacl.sign.keyPair().publicKey })).finish(),
  rootKey.secretKey,
);
const identityError = { code: 'IDENTITY_INVALID', stage: 'identity' };
const uuidError = { code: 'PROTOCOL_INVALID', stage: 'rendezvous' };
const relayMismatch = { code: 'RELAY_MISMATCH', stage: 'rendezvous' };

for (const [idServer, relayServer, assigned] of [
  ['id.test:21126', 'relay.test', 'relay.test:21127'],
  ['[2001:db8::2]:21126', 'relay.test:21127', 'relay.test'],
  ['id.test:65535', 'relay.test', 'relay.test:21117'],
  ['id.test', 'RELAY.Example.test.', 'relay.example.test'],
  ['id.test', '2001:0db8::1', '[2001:db8:0:0:0:0:0:1]:21117'],
  ['id.test', '[fe80:0::1%en0]:21117', 'fe80::1%en0'],
]) {
  test(`direct WSS accepts ${assigned} for ${relayServer} via ${idServer}`, async t => {
    const { first, promise, abort } = await startRelay(t, { idServer, relayServer });
    first.receiveBinary(encodeRendezvous({
      relay_response: { uuid: 'uuid-1', pk: signedPeerPk, relay_server: assigned },
    }));
    await flush();
    assert.equal(MockWebSocket.instances[1]?.url, 'wss://rd.example.test/ws/relay');
    abort.abort();
    await assert.rejects(promise, { name: 'AbortError' });
  });
}

for (const [relayServer, assigned] of [
  ['relay.test', 'relay.test:21117'],
  ['relay.test:21117', 'relay.test'],
  ['fe80::1%en0', 'fe80::1%en1'],
  ['[2001:db8::1]', '[2001:db8::2]'],
  ['192.0.2.1', 'relay.test'],
  ['relay.test', '192.0.2.1'],
]) {
  test(`direct WSS rejects ${assigned} for ${relayServer} via id.test:21126`, async t => {
    const { first, promise } = await startRelay(t, { idServer: 'id.test:21126', relayServer });
    first.receiveBinary(encodeRendezvous({
      relay_response: { uuid: 'uuid-1', pk: signedPeerPk, relay_server: assigned },
    }));
    await assert.rejects(promise, relayMismatch);
    assert.equal(MockWebSocket.instances.length, 1);
  });
}

const malformedIdPk = Uint8Array.of(0x12, 0x04, 0x01); // Truncated bytes field.
const malformedIdentityError = { ...identityError, detail: 'invalid signed peer identity' };

for (const [name, signedId, detail] of [
  ['malformed', { id: nacl.sign(malformedIdPk, peerSignKey.secretKey) }, malformedIdentityError.detail],
  ['missing', {}, 'peer did not provide its signed identity'],
  ['empty', { id: new Uint8Array() }, 'peer did not provide its signed identity'],
] as const) {
  test('direct WSS stops before key exchange when the signed host identity is ' + name, async t => {
    const { first, promise } = await startRelay(t);
    first.receiveBinary(encodeRendezvous({ relay_response: { uuid: 'uuid-1', pk: signedPeerPk } }));
    await flush();
    const relay = MockWebSocket.instances[1];
    relay.open();
    await flush();
    relay.receiveBinary(encodeMessage({ signed_id: signedId }));
    await assert.rejects(promise, { ...identityError, detail });
    assert.equal(relay.readyState, MockWebSocket.CLOSED);
    assert.equal(relay.sent.length, 1, 'only the relay join should be sent');
  });
}

for (const [name, reply, error] of [
  ['offline peer', { punch_hole_response: { failure: 2 } }, { code: 'PEER_OFFLINE', stage: 'rendezvous' }],
  ['malformed signed identity', { punch_hole_response: { pk: nacl.sign(malformedIdPk, rootKey.secretKey) } }, malformedIdentityError],
  ['forged punch key', { punch_hole_response: { pk: forgedPk } }, identityError],
  ['forged relay key', { relay_response: { uuid: 'uuid-1', pk: forgedPk } }, identityError],
  ['missing relay key', { relay_response: { uuid: 'uuid-1' } }, identityError],
  ['missing UUID', { relay_response: { pk: signedPeerPk } }, uuidError],
  ['invalid UUID', { relay_response: { uuid: 'bad/uuid', pk: signedPeerPk } }, uuidError],
  ['different relay', { relay_response: { uuid: 'uuid-1', pk: signedPeerPk, relay_server: offeredRelay } }, relayMismatch],
] as const) {
  test('connectDirectWssRelay stops after the first reply on ' + name, async t => {
    const { first, promise } = await startRelay(t, { relayServer: manualRelay });
    first.receiveBinary(encodeRendezvous(reply));
    await assert.rejects(promise, error);
    assert.equal(first.readyState, MockWebSocket.CLOSED);
    assert.equal(MockWebSocket.instances.length, 1);
  });
}

for (const [name, firstKey, reply, error] of [
  ['offline peer', signedPeerPk, { punch_hole_response: { failure: 2 } }, { code: 'PEER_OFFLINE', stage: 'rendezvous' }],
  ['missing peer', signedPeerPk, { punch_hole_response: {} }, { code: 'PEER_NOT_FOUND', stage: 'rendezvous' }],
  ['key refusal', signedPeerPk, { punch_hole_response: { other_failure: 'key mismatch' } },
    { code: 'IDENTITY_INVALID', stage: 'rendezvous' }],
  ['relay refusal', signedPeerPk, { relay_response: { refuse_reason: 'Relay declined' } },
    { stage: 'rendezvous', detail: 'Relay declined' }],
  ['invalid UUID', signedPeerPk, { relay_response: { uuid: 'bad/uuid' } }, uuidError],
  ['different relay port', signedPeerPk, { relay_response: { relay_server: 'manual-relay.example.test:21118' } }, relayMismatch],
  ['missing key in both replies', undefined, { relay_response: {} }, identityError],
  ['forged late key', undefined, { relay_response: { pk: forgedPk } }, identityError],
  ['forged repeated key', signedPeerPk, { relay_response: { pk: forgedPk } }, identityError],
  ['conflicting signed keys', signedPeerPk, { relay_response: { pk: changedPk } }, identityError],
] as const) {
  test('connectDirectWssRelay stops after the second reply on ' + name, async t => {
    const { first, promise } = await startRelay(t, { relayServer: manualRelay });
    const second = await requestRelay(first, firstKey);
    second.open();
    await flush();
    second.receiveBinary(encodeRendezvous(reply));
    await assert.rejects(promise, error);
    assert.equal(second.readyState, MockWebSocket.CLOSED);
    assert.equal(MockWebSocket.instances.length, 2);
  });
}

test('connectDirectWssRelay times out waiting for relay confirmation at the rendezvous stage', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { first, promise } = await startRelay(t);
  const second = await requestRelay(first, signedPeerPk);
  second.open();
  await flush();
  t.mock.timers.tick(12_000);
  await assert.rejects(promise, { code: 'TIMEOUT', stage: 'rendezvous' });
  assert.equal(second.readyState, MockWebSocket.CLOSED);
  assert.equal(MockWebSocket.instances.length, 2);
});

for (const phase of ['connecting', 'waiting for the reply']) {
  test('connectDirectWssRelay cancels the second /ws/id while ' + phase, async t => {
    const { first, promise, abort } = await startRelay(t);
    const second = await requestRelay(first, signedPeerPk);
    if (phase === 'waiting for the reply') {
      second.open();
      await flush();
    }
    abort.abort();
    await assert.rejects(promise, { name: 'AbortError' });
    assert.equal(second.readyState, MockWebSocket.CLOSED);
    assert.equal(MockWebSocket.instances.length, 2);
    assert.equal(second.sent.length, phase === 'connecting' ? 0 : 1);
  });
}

test('direct WSS accepts a late WebRTC answer and gives identity its own deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  installMockWebSocket(t);
  const prevPc = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');

  class FakeChannel {
    readyState: RTCDataChannelState = 'connecting';
    binaryType: BinaryType = 'arraybuffer';
    bufferedAmount = 0;
    bufferedAmountLowThreshold = 0;
    sent: Uint8Array[] = [];
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onbufferedamountlow: (() => void) | null = null;
    onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
    open() { this.readyState = 'open'; this.onopen?.(); }
    send(bytes: Uint8Array) { this.sent.push(new Uint8Array(bytes)); }
    receive(bytes: Uint8Array) {
      const frame = new Uint8Array(bytes.length + 1);
      frame.set(bytes, 1);
      this.onmessage?.({ data: frame.buffer });
    }
    close() { this.readyState = 'closed'; this.onclose?.(); }
  }

  let latestPc!: FakePeer;
  class FakePeer {
    channel = new FakeChannel();
    connectionState: RTCPeerConnectionState = 'new';
    onconnectionstatechange: (() => void) | null = null;
    onicecandidate: ((event: { candidate: { toJSON: () => RTCIceCandidateInit } | null }) => void) | null = null;
    constructor() { latestPc = this; }
    createDataChannel() { return this.channel; }
    async createOffer() { return { type: 'offer' as const, sdp }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    async addIceCandidate() {}
    async getStats() { return new Map(); }
    close() { this.connectionState = 'closed'; }
  }

  Object.defineProperty(globalThis, 'RTCPeerConnection', { value: FakePeer, configurable: true });
  t.after(() => {
    if (prevPc) Object.defineProperty(globalThis, 'RTCPeerConnection', prevPc);
  });

  const abort = new AbortController();
  const promise = connectWebRtcDirectWss(
    'wss://rd.example.test/ws/id',
    { type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test', key: serverKeyB64, password: 'pw' },
    abort.signal,
  );

  const signalWs = MockWebSocket.instances[0];
  assert.equal(signalWs.url, 'wss://rd.example.test/ws/id');
  signalWs.open();
  await flush();

  const punch = decodeRendezvous(signalWs.sent[0] as Uint8Array).punch_hole_request;
  assert.equal(punch?.id, peerId);
  assert.ok(punch?.webrtc_sdp_offer?.startsWith('webrtc://'));

  t.mock.timers.tick(5_000);
  signalWs.receiveBinary(
    encodeRendezvous({
      punch_hole_response: {
        webrtc_sdp_answer: encodeEndpoint({ type: 'answer', sdp }),
        pk: signedPeerPk,
      },
    }),
  );
  signalWs.close();
  await flush();

  t.mock.timers.tick(6_900);
  latestPc.channel.open();
  t.mock.timers.tick(500);
  const signedHostId = nacl.sign(
    IdPkProto.encode(IdPkProto.create({ id: peerId, pk: hostBoxKey.publicKey, dtls_fingerprint: fingerprint })).finish(),
    peerSignKey.secretKey,
  );
  latestPc.channel.receive(encodeMessage({ signed_id: { id: signedHostId } }));
  await flush();
  latestPc.channel.receive(encodeMessage({ hash: { salt: 's', challenge: 'c' } }));
  await flush();
  latestPc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'webrtc-wss-host' } } }));

  const conn = await promise;
  assert.equal(conn.peerInfo.hostname, 'webrtc-wss-host');
  assert.equal(conn.encrypted, true);
  conn.stream.close();
});

function mockRtcEnvironment(t: TestContext) {
  installMockWebSocket(t);
  const prevSecure = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
  const prevPc = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
  const configs: RTCConfiguration[] = [];
  const iceServers: RTCIceServer[] = [{ urls: 'stun:gateway.example.test:3478' }];
  const fetchIce = t.mock.method(globalThis, 'fetch', async () => Response.json({ iceServers }));

  const offers = t.mock.fn();
  class FailingPeer {
    constructor(private config: RTCConfiguration) { configs.push(config); }
    setConfiguration(config: RTCConfiguration) { Object.assign(this.config, config); }
    channel = {
      readyState: 'connecting',
      binaryType: 'arraybuffer',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      onopen: null, onclose: null, onerror: null, onbufferedamountlow: null, onmessage: null,
      send() {}, close() { this.readyState = 'closed'; },
    };
    connectionState = 'new';
    iceGatheringState = 'complete';
    onconnectionstatechange: (() => void) | null = null;
    onicecandidate: (() => void) | null = null;
    createDataChannel() { return this.channel; }
    async createOffer() { offers(); return { type: 'offer' as const, sdp }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() { this.connectionState = 'closed'; }
  }

  Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true });
  Object.defineProperty(globalThis, 'RTCPeerConnection', { value: FailingPeer, configurable: true });
  t.after(() => {
    if (prevSecure) Object.defineProperty(globalThis, 'isSecureContext', prevSecure);
    else Reflect.deleteProperty(globalThis, 'isSecureContext');
    if (prevPc) Object.defineProperty(globalThis, 'RTCPeerConnection', prevPc);
    else Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
  });
  return { configs, iceServers, fetchIce, offers };
}

test('RemoteSocket falls back from direct WSS WebRTC directly to direct WSS relay without dialing the Node gateway', async t => {
  const { configs, fetchIce } = mockRtcEnvironment(t);
  const sock = new RemoteSocket('wss://gateway.example.test/ws', {
    directWssUrl: 'https://rd.example.test',
    webRtcMode: 'auto',
  });
  const events: Array<Record<string, unknown>> = [];
  sock.onmessage = event => {
    if (typeof event.data === 'string') events.push(JSON.parse(event.data));
  };
  await flush();

  sock.send(
    JSON.stringify({
      type: 'connect',
      mode: 'id',
      peerId,
      idServer: 'rd.example.test',
      key: serverKeyB64,
      password: 'pw',
    }),
  );
  await flush();

  // First socket is direct /ws/id WebRTC signaling; peer answers without WebRTC support -> fallback
  assert.equal(fetchIce.mock.callCount(), 0, 'static deployments should not request gateway ICE credentials');
  assert.deepEqual(configs[0].iceServers, [{ urls: 'stun:stun.cloudflare.com:3478' }]);
  assert.equal(MockWebSocket.instances[0].url, 'wss://rd.example.test/ws/id');
  MockWebSocket.instances[0].open();
  await flush();
  MockWebSocket.instances[0].receiveBinary(
    encodeRendezvous({
      punch_hole_response: {
        socket_addr: Uint8Array.from([1, 2, 3, 4, 5, 6]),
        pk: signedPeerPk,
      },
    }),
  );
  await flush();

  // Fallback opens direct /ws/id for PunchHoleRequest (never gateway.example.test/ws!)
  assert.ok(events.some(e => e.type === 'webrtcFallback' && e.route === 'wss-relay'));
  assert.equal(MockWebSocket.instances.length, 2);
  assert.equal(MockWebSocket.instances[1].url, 'wss://rd.example.test/ws/id');
  assert.ok(MockWebSocket.instances.every(ws => !ws.url.includes('gateway.example.test')));
  sock.close();
});

const gatewayUrl = 'wss://gateway.example.test/ws';
const directWssUrl = 'https://rd.example.test';

function installGatewayWindow(t: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const window = Object.assign(new EventTarget(), { location: new URL('https://gateway.example.test') });
  Object.defineProperty(globalThis, 'window', { value: window, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
}

test('file login and reconnect requests from the browser satisfy the gateway contract', t => {
  installMockWebSocket(t);
  installGatewayWindow(t);
  for (const target of [
    { mode: 'id', peerId: '123 456 789', idServer: 'rd_server：21116/proxy', relayServer: 'https://relay.test:21117/', password: '' },
    { mode: 'id', peerId: 'office-pc', idServer: '[2001:db8::1]:21116', forceRelay: true, password: ' 密码🔑 ' },
    { mode: 'direct', host: '[2001:db8::1]:21118', password: '' },
    { mode: 'direct', host: 'office_pc', port: '02118', password: ' secret ' },
  ] as const) {
    let previousSeq = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { request, socket } = openFileSocket(target, { gatewayWebRtcEnabled: false });
      const parsed = parseConnectInput(JSON.parse(JSON.stringify(request)));
      assert.ok(parsed && parsed.fileTransfer && parsed.fileFlowControl);
      assert.equal(parsed.password, target.password);
      assert.ok(parsed.clientSeq && parsed.clientSeq > previousSeq);
      previousSeq = parsed.clientSeq;
      if (target.mode === 'direct') {
        assert.equal(parsed.host, target.host.startsWith('[') ? '2001:db8::1' : target.host);
        assert.equal(parsed.port, target.host.startsWith('[') ? 21118 : 2118);
      } else {
        assert.equal(parsed.peerId, target.peerId.replaceAll(' ', ''));
        assert.equal(parsed.idServer, target.peerId === 'office-pc' ? target.idServer : 'rd_server:21116');
      }
      socket.close();
    }
  }
});

test('Short IDs and aliases stay on the configured WSS relay for desktop and file connections', async t => {
  const { configs, fetchIce } = mockRtcEnvironment(t);
  for (const target of [
    { peerId: '12345', forceRelay: false, fileTransfer: false },
    { peerId: 'workstation-01', forceRelay: false, fileTransfer: true },
    { peerId: 'workstation-01', forceRelay: true, fileTransfer: true },
  ]) {
    const sock = openSessionSocket(gatewayUrl, 'id', target.forceRelay, {
      directWssUrl, webRtcMode: 'auto', gatewayWebRtcEnabled: true,
    });
    t.after(() => sock.close());
    await flush();
    const previous = MockWebSocket.instances.length;
    sock.send(JSON.stringify({ type: 'connect', mode: 'id', ...target, password: 'test-password' }));
    await flush();
    assert.equal(MockWebSocket.instances.length, previous + 1);
    const id = MockWebSocket.instances[previous];
    assert.equal(id.url, 'wss://rd.example.test/ws/id');
    id.open();
    await flush();
    assert.equal(id.sent.length, 1);
    const frame = id.sent[0];
    assert.ok(frame instanceof Uint8Array);
    const punch = decodeRendezvous(frame).punch_hole_request;
    assert.equal(punch?.id, target.peerId);
    assert.equal(punch?.force_relay, true);
    assert.equal(punch?.conn_type ?? ConnTypeValues.DEFAULT_CONN,
      target.fileTransfer ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN);
    sock.close();
  }
  assert.equal(configs.length, 0);
  assert.equal(fetchIce.mock.callCount(), 0);
  assert.ok(MockWebSocket.instances.every(ws => ws.url === 'wss://rd.example.test/ws/id'));
});

test('Invalid direct WSS addresses and blank IDs fail locally before ICE or any socket opens', async t => {
  const { configs, fetchIce } = mockRtcEnvironment(t);
  for (const [address, id] of [[directWssUrl, '   '], [directWssUrl, 'bad id'], ['https://rd.example.test?invalid', peerId]]) {
    const sock = openSessionSocket(gatewayUrl, 'id', false, {
      directWssUrl: address, webRtcMode: 'auto', gatewayWebRtcEnabled: true,
    });
    const events: Array<Record<string, unknown>> = [];
    sock.onmessage = (event: MessageEvent) => events.push(JSON.parse(event.data));
    await flush();
    sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId: id, password: 'test-password' }));
    await flush();
    assert.equal(sock.readyState, WebSocket.CLOSED);
    assert.deepEqual(events.map(e => [e.type, e.state, e.code, e.stage]), [['status', 'error', 'INVALID_REQUEST', 'input']]);
  }
  assert.equal(configs.length, 0);
  assert.equal(fetchIce.mock.callCount(), 0);
  assert.equal(MockWebSocket.instances.length, 0);
});

test('the native adapter rejects malformed connection options before fetching ICE or opening a socket', async t => {
  const { fetchIce } = mockRtcEnvironment(t);
  for (const fields of [
    { idServer: 'https://example.test:invalid/path' }, { forceRelay: 'false' }, { fileTransfer: 1 },
    { codecs: { reported: 'true' } }, { quality: 'custom' }, { fps: 61 }, { extra: 'private' },
  ]) {
    const sock = openSessionSocket(gatewayUrl, 'id', false, { directWssUrl, gatewayWebRtcEnabled: true });
    const replies: string[] = [];
    sock.onmessage = event => replies.push(event.data);
    await flush();
    sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, ...fields }));
    await flush();
    assert.equal(sock.readyState, WebSocket.CLOSED);
    assert.equal(JSON.parse(replies[0]).code, 'INVALID_REQUEST');
    assert.ok(!replies[0].includes('private'));
  }
  assert.equal(fetchIce.mock.callCount(), 0);
  assert.equal(MockWebSocket.instances.length, 0);
});

test('a missing native session chunk only falls back to the gateway in automatic gateway mode', async t => {
  const { offers } = mockRtcEnvironment(t);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './webrtc/session') throw new TypeError('Native session chunk unavailable');
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  for (const [webRtcMode, wss, fileTransfer] of [
    ['auto', undefined, false], ['auto', undefined, true],
    ['auto', directWssUrl, false], ['direct', undefined, false], ['turn', undefined, false],
  ] as const) {
    MockWebSocket.instances = [];
    const sock = openSessionSocket(gatewayUrl, 'id', false, { webRtcMode, directWssUrl: wss, gatewayWebRtcEnabled: true });
    const events: string[] = [];
    sock.onmessage = event => events.push(JSON.parse(event.data).type);
    await flush();
    sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test', fileTransfer }));
    await flush();
    if (webRtcMode === 'auto' && !wss) {
      assert.deepEqual(events, ['webrtcFallback']);
      assert.deepEqual(MockWebSocket.instances.map(ws => ws.url), [gatewayUrl]);
      const gateway = MockWebSocket.instances[0];
      gateway.open();
      assert.equal(gateway.sent.length, 1);
      const request = JSON.parse(String(gateway.sent[0]));
      assert.equal(request.peerId, peerId);
      assert.equal(!!request.fileTransfer, fileTransfer);
    } else {
      assert.equal(MockWebSocket.instances.length, 0);
      assert.equal(sock.readyState, WebSocket.CLOSED);
    }
    sock.close();
  }
  assert.equal(offers.mock.callCount(), 0);
});

for (const direct of [true, false]) {
  test(`Cancelling a WebRTC fallback synchronously prevents dialing the ${direct ? 'WSS relay' : 'gateway'}`, async t => {
    mockRtcEnvironment(t);
    const sock = openSessionSocket(gatewayUrl, 'id', false, {
      directWssUrl: direct ? directWssUrl : undefined, webRtcMode: 'auto', gatewayWebRtcEnabled: true,
    });
    t.after(() => sock.close());
    const events: string[] = [];
    sock.onmessage = (event: MessageEvent) => {
      const message = JSON.parse(event.data);
      events.push(message.type);
      if (message.type === 'webrtcFallback') sock.close();
    };
    await flush();
    sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test' }));
    await flush();
    const signal = MockWebSocket.instances[0];
    assert.equal(String(signal.url), direct ? 'wss://rd.example.test/ws/id' : gatewayUrl + '/webrtc');
    signal.fail();
    await flush();
    assert.deepEqual(events, ['webrtcFallback']);
    assert.equal(sock.readyState, WebSocket.CLOSED);
    assert.equal(MockWebSocket.instances.length, 1);
  });

  test(`${direct ? 'Direct WSS' : 'Gateway'} WebRTC uses advertised gateway ICE servers`, async t => {
    const { configs, iceServers, fetchIce } = mockRtcEnvironment(t);
    const sock = openSessionSocket(gatewayUrl, 'id', false, {
      directWssUrl: direct ? directWssUrl : undefined, gatewayWebRtcEnabled: true,
    });
    t.after(() => sock.close());
    await flush();
    sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test', token: 'test-token' }));
    await flush();
    assert.equal(fetchIce.mock.callCount(), 1);
    const [url, options] = fetchIce.mock.calls[0].arguments;
    assert.equal(url, 'https://gateway.example.test/api/webrtc/ice');
    assert.equal(options?.method, 'POST');
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.cache, 'no-store');
    assert.deepEqual(JSON.parse(String(options?.body)), { token: 'test-token' });
    assert.deepEqual(configs[0].iceServers, iceServers);
    assert.notEqual(configs[0].iceTransportPolicy, 'relay');
    assert.equal(String(MockWebSocket.instances[0].url), direct ? 'wss://rd.example.test/ws/id' : gatewayUrl + '/webrtc');
  });

  test(`${direct ? 'Direct WSS' : 'Gateway'} direct-only file sessions never allocate TURN or fall back`, async t => {
    const { configs, iceServers } = mockRtcEnvironment(t);
    installGatewayWindow(t);
    iceServers.push({ urls: 'turn:relay.example.test', username: 'user', credential: 'test' });
    const { socket, request } = openFileSocket({
      mode: 'id', peerId, idServer: 'rd.example.test', directWssUrl: direct ? directWssUrl : undefined,
    }, { webRtcMode: 'direct', gatewayWebRtcEnabled: true });
    t.after(() => socket.close());
    const replies: string[] = [];
    socket.onmessage = event => replies.push(JSON.parse(event.data).type);
    await flush();
    socket.send(JSON.stringify(request));
    await flush();
    assert.deepEqual(configs[0].iceServers, [iceServers[0]]);
    assert.equal(String(MockWebSocket.instances[0].url), direct ? 'wss://rd.example.test/ws/id' : gatewayUrl + '/webrtc');
    MockWebSocket.instances[0].fail();
    await flush();
    assert.deepEqual(replies, ['status']);
    assert.equal(socket.readyState, WebSocket.CLOSED);
    assert.equal(MockWebSocket.instances.length, 1);
  });

  test(`${direct ? 'Direct WSS' : 'Gateway'} TURN-only file sessions require a relay and stop on signaling failure`, async t => {
    const { configs, iceServers, fetchIce } = mockRtcEnvironment(t);
    installGatewayWindow(t);
    const turn = { urls: 'turn:gateway.example.test:3478', username: 'temporary', credential: 'test' };
    iceServers.push(turn);
    const { socket, request } = openFileSocket({
      mode: 'id', peerId, idServer: 'rd.example.test', directWssUrl: direct ? directWssUrl : undefined,
    }, { webRtcMode: 'turn', gatewayWebRtcEnabled: false }); // The health check has not finished yet.
    t.after(() => socket.close());
    const replies: Array<Record<string, unknown>> = [];
    socket.onmessage = event => replies.push(JSON.parse(event.data));
    await flush();
    socket.send(JSON.stringify(request));
    await flush();
    assert.equal(String(fetchIce.mock.calls[0].arguments[0]), 'https://gateway.example.test/api/webrtc/ice');
    assert.equal(configs[0].iceTransportPolicy, 'relay');
    assert.deepEqual(configs[0].iceServers, [turn]);
    const signal = MockWebSocket.instances[0];
    assert.equal(String(signal.url), direct ? 'wss://rd.example.test/ws/id' : gatewayUrl + '/webrtc');
    signal.fail();
    await flush();
    assert.deepEqual(replies.map(e => [e.type, e.state]), [['status', 'error']]);
    assert.equal(socket.readyState, WebSocket.CLOSED);
    assert.equal(MockWebSocket.instances.length, 1, 'TURN-only mode must not open a fallback socket');
  });
}

test('the offer overlaps ICE retrieval but signaling waits for the configuration', async t => {
  const { configs, offers, fetchIce, iceServers } = mockRtcEnvironment(t);
  let respond!: (response: Response) => void;
  fetchIce.mock.mockImplementationOnce(() => new Promise<Response>(resolve => { respond = resolve; }));
  const socket = openSessionSocket(gatewayUrl, 'id', false, { gatewayWebRtcEnabled: true });
  t.after(() => socket.close());
  await flush();
  socket.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test' }));
  await flush();
  assert.equal(offers.mock.callCount(), 1);
  const signal = MockWebSocket.instances[0];
  signal.open();
  await flush();
  assert.equal(signal.sent.length, 0);
  respond(Response.json({ iceServers }));
  await flush();
  assert.deepEqual(configs[0].iceServers, iceServers);
  assert.equal(signal.sent.length, 1);
});

test('only credential-free STUN settings are reused within one gateway authentication revision', async t => {
  const { iceServers, fetchIce } = mockRtcEnvironment(t);
  const gatewayAuthRevision = { current: 1 };
  async function dial() {
    const socket = openSessionSocket(gatewayUrl, 'id', false, { gatewayWebRtcEnabled: true, gatewayAuthRevision });
    await flush();
    socket.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test' }));
    await flush();
    socket.close();
  }
  await dial();
  await dial();
  assert.equal(fetchIce.mock.callCount(), 1);
  gatewayAuthRevision.current++;
  iceServers.push({ urls: 'turn:relay.example', username: 'user', credential: 'test' });
  await dial();
  await dial();
  assert.equal(fetchIce.mock.callCount(), 3);
});

test('TURN-only ICE requests distinguish retryable failures from configuration and admission errors', async t => {
  const { configs, fetchIce } = mockRtcEnvironment(t);
  for (const [response, expected, stage] of [
    [new Response(null, { status: 408 }), 'TIMEOUT', 'signaling'],
    [new Response(null, { status: 503 }), 'GATEWAY_UNAVAILABLE', 'signaling'],
    [new TypeError('fetch failed'), 'GATEWAY_UNAVAILABLE', 'signaling'],
    [new Response(null, { status: 401 }), 'GATEWAY_TOKEN_INVALID', 'admission'],
    [new Response(null, { status: 429 }), 'RATE_LIMITED', 'admission'],
    [new Response(null, { status: 403 }), 'TURN_UNAVAILABLE', 'signaling'],
    [new Response('Invalid JSON'), 'TURN_UNAVAILABLE', 'signaling'],
    [Response.json(null), 'TURN_UNAVAILABLE', 'signaling'],
    [Response.json({ iceServers: [{ urls: 'stun:stun.example.test' }] }), 'TURN_UNAVAILABLE', 'signaling'],
    [Response.json({ iceServers: [{ urls: 'turn:turn.example.test' }] }), 'TURN_UNAVAILABLE', 'signaling'],
  ] as const) {
    fetchIce.mock.mockImplementationOnce(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    const sock = openSessionSocket(gatewayUrl, 'id', false, { directWssUrl, webRtcMode: 'turn' });
    t.after(() => sock.close());
    const replies: Array<Record<string, unknown>> = [];
    sock.onmessage = event => replies.push(JSON.parse(event.data));
    const closed = new Promise<void>(resolve => { sock.onclose = () => resolve(); });
    sock.onopen = () => sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test' }));
    await closed;
    assert.deepEqual(replies.map(e => [e.type, e.state, e.code, e.stage]), [['status', 'error', expected, stage]]);
    assert.equal(sock.readyState, WebSocket.CLOSED);
  }
  assert.equal(configs.length, 0);
  assert.equal(MockWebSocket.instances.length, 0);
});

test('a TURN-only ICE deadline reports one timeout, but closing during the fetch stays silent', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { configs, fetchIce } = mockRtcEnvironment(t);
  for (const cancel of [false, true]) {
    const sock = openSessionSocket(gatewayUrl, 'id', false, { webRtcMode: 'turn' });
    t.after(() => sock.close());
    const replies: Array<Record<string, unknown>> = [];
    sock.onmessage = event => replies.push(JSON.parse(event.data));
    const signal = await new Promise<AbortSignal>(started => {
      fetchIce.mock.mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
        const request = init!.signal!;
        request.addEventListener('abort', () => reject(request.reason), { once: true });
        started(request);
      }));
      sock.onopen = () => sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test' }));
    });
    t.mock.timers.tick(4999);
    assert.equal(signal.aborted, false);
    if (cancel) sock.close();
    t.mock.timers.tick(1);
    await flush();
    assert.equal(signal.aborted, true);
    assert.equal(sock.readyState, WebSocket.CLOSED);
    assert.deepEqual(replies.map(e => [e.code, e.stage]), cancel ? [] : [['TIMEOUT', 'signaling']]);
  }
  assert.equal(fetchIce.mock.callCount(), 2);
  assert.equal(configs.length, 0);
  assert.equal(MockWebSocket.instances.length, 0);
});

test('automatic mode still tries WebRTC with default STUN when ICE retrieval fails', async t => {
  const { configs, fetchIce } = mockRtcEnvironment(t);
  fetchIce.mock.mockImplementationOnce(async () => { throw new TypeError('fetch failed'); });
  const sock = openSessionSocket(gatewayUrl, 'id', false, { webRtcMode: 'auto', gatewayWebRtcEnabled: true });
  t.after(() => sock.close());
  await flush();
  sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test' }));
  await flush();
  assert.deepEqual(configs, [{ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] }]);
  assert.equal(String(MockWebSocket.instances[0].url), gatewayUrl + '/webrtc');
});

test('automatic mode falls back to the gateway after 12 seconds without an answer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { fetchIce } = mockRtcEnvironment(t);
  fetchIce.mock.mockImplementationOnce(async () => Response.json({ iceServers: [{ urls: 'stun:stun.example.test' }] }));
  const sock = openSessionSocket(gatewayUrl, 'id', false, { webRtcMode: 'auto', gatewayWebRtcEnabled: true });
  t.after(() => sock.close());
  const events: Array<Record<string, unknown>> = [];
  sock.onmessage = event => { if (typeof event.data === 'string') events.push(JSON.parse(event.data)); };
  await flush();
  sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test' }));
  await flush();
  assert.equal(MockWebSocket.instances.length, 1);
  assert.equal(String(MockWebSocket.instances[0].url), gatewayUrl + '/webrtc');

  t.mock.timers.tick(11_999);
  await flush();
  assert.equal(MockWebSocket.instances.length, 1);

  t.mock.timers.tick(1);
  await flush();
  assert.equal(MockWebSocket.instances.length, 2);
  assert.equal(String(MockWebSocket.instances[1].url), gatewayUrl);
  assert.equal(events.some(e => e.type === 'webrtcFallback'), true);

  const errors = t.mock.fn();
  sock.onerror = errors;
  const gateway = MockWebSocket.instances[1];
  gateway.send = () => { throw new Error('Connection lost before sending login'); };
  gateway.open();
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(sock.readyState, WebSocket.CLOSED);
  assert.equal(gateway.readyState, WebSocket.CLOSED);
});

test('automatic mode accepts a 5-second answer and keeps the original 12-second dial deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  mockRtcEnvironment(t);
  const sock = openSessionSocket(gatewayUrl, 'id', false, { webRtcMode: 'auto', gatewayWebRtcEnabled: true });
  t.after(() => sock.close());
  const events: string[] = [];
  sock.onmessage = event => events.push(JSON.parse(event.data).type);
  await flush();
  sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, idServer: 'rd.example.test', key: serverKeyB64 }));
  await flush();
  const signal = MockWebSocket.instances[0];
  assert.equal(String(signal.url), gatewayUrl + '/webrtc');
  signal.open();
  await flush();
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(signal.readyState, MockWebSocket.OPEN);
  assert.deepEqual(events, []);
  signal.onmessage?.({ data: JSON.stringify({
    type: 'answer', answer: encodeEndpoint({ type: 'answer', sdp }), signedPk: Buffer.from(signedPeerPk).toString('base64'),
  }) });
  await flush();
  t.mock.timers.tick(2_000);
  await flush();
  assert.deepEqual(events, [], 'Local gathering does not determine when the remote peer is ready');
  t.mock.timers.tick(4_999);
  await flush();
  assert.deepEqual(events, []);
  assert.equal(MockWebSocket.instances.length, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(events, ['webrtcFallback']);
  assert.deepEqual(MockWebSocket.instances.map(ws => String(ws.url)), [gatewayUrl + '/webrtc', gatewayUrl]);
});

test('explicit WebRTC modes reject a non-numeric ID without switching to the gateway or WSS relay', async t => {
  const { fetchIce } = mockRtcEnvironment(t);
  for (const webRtcMode of ['turn', 'direct'] as const) for (const wss of ['', directWssUrl]) {
    const sock = openSessionSocket(gatewayUrl, 'id', false, { directWssUrl: wss, webRtcMode });
    t.after(() => sock.close());
    const replies: string[] = [];
    sock.onmessage = event => replies.push(JSON.parse(event.data).code);
    await flush();
    sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId: 'office-pc', idServer: 'rd.example.test' }));
    await flush();
    assert.deepEqual(replies, ['WEBRTC_UNAVAILABLE']);
  }
  assert.equal(fetchIce.mock.callCount(), 0);
  assert.equal(MockWebSocket.instances.length, 0);
});

test('Direct WSS respects forced relay and WebRTC opt-out even when the gateway supports WebRTC', async t => {
  const { configs, fetchIce } = mockRtcEnvironment(t);
  for (const forceRelay of [true, false]) {
    const sock = openSessionSocket(gatewayUrl, 'id', forceRelay, {
      directWssUrl, webRtcMode: forceRelay ? 'turn' : 'off', gatewayWebRtcEnabled: true,
    });
    await flush();
    sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, forceRelay, fileTransfer: true }));
    await flush();
    sock.close();
  }
  assert.equal(fetchIce.mock.callCount(), 0);
  assert.equal(configs.length, 0);
  assert.deepEqual(MockWebSocket.instances.map(ws => ws.url), Array(2).fill('wss://rd.example.test/ws/id'));
});

test('Direct IP and ordinary gateway connections keep their original gateway route', t => {
  installMockWebSocket(t);
  const rtc = { gatewayWebRtcEnabled: true };
  const sockets = [
    openSessionSocket(gatewayUrl, 'direct', false, { ...rtc, directWssUrl, webRtcMode: 'turn' }),
    openSessionSocket(gatewayUrl, 'id', false, { ...rtc, gatewayWebRtcEnabled: false }),
    openSessionSocket(gatewayUrl, 'id', false, { ...rtc, webRtcMode: 'off' }),
    openSessionSocket(gatewayUrl, 'id', true, { ...rtc, webRtcMode: 'turn' }),
  ];
  for (const sock of sockets) {
    assert.ok(sock instanceof MockWebSocket);
    assert.equal(sock.url, gatewayUrl);
    sock.close();
  }
});

test('direct WebRTC skips protected ICE when the gateway token is missing or rejected', async t => {
  const { configs, fetchIce } = mockRtcEnvironment(t);
  const sock = openSessionSocket(gatewayUrl, 'id', false, {
    directWssUrl, webRtcMode: 'auto', gatewayWebRtcEnabled: true, gatewayTokenNeedsInput: true,
  });
  t.after(() => sock.close());
  await flush();
  sock.send(JSON.stringify({ type: 'connect', mode: 'id', peerId, token: 'rejected-token' }));
  await flush();
  assert.equal(fetchIce.mock.callCount(), 0);
  assert.deepEqual(configs[0].iceServers, [{ urls: 'stun:stun.cloudflare.com:3478' }]);
  assert.equal(MockWebSocket.instances[0].url, 'wss://rd.example.test/ws/id');
});

test('file fallback login steers desktop, file and resume dials without requiring an active desktop', async t => {
  const { configs } = mockRtcEnvironment(t);
  installGatewayWindow(t);
  const target = { mode: 'id' as const, peerId, idServer: 'rd.example.test' };
  const routeQuality = new RouteQuality();
  const options = { routeQuality, gatewayWebRtcEnabled: true };
  const session = new FileTransferSession('en', () => {});
  t.after(() => session.dispose());
  session.start(() => openFileSocket(target, options));
  await t.waitFor(() => assert.ok(MockWebSocket.instances[0]), { interval: 1 });
  assert.equal(String(MockWebSocket.instances[0].url), gatewayUrl + '/webrtc');
  MockWebSocket.instances[0].fail();
  await t.waitFor(() => assert.ok(MockWebSocket.instances[1]), { interval: 1 });
  const gateway = MockWebSocket.instances[1];
  gateway.open();
  const plan = () => routeQuality.plan(target, 'auto', false, Date.now());
  assert.equal(plan().webRtcMode, 'auto');
  gateway.onmessage?.({ data: JSON.stringify({ type: 'peer', fileTransferSession: true, route: 'relay' }) });
  gateway.onmessage?.({ data: JSON.stringify({ type: 'status', state: 'live' }) });
  assert.equal(plan().webRtcMode, 'off');
  for (const retry of [false, true]) {
    const { socket } = openFileSocket(target, { ...options, retry });
    assert.ok(socket instanceof MockWebSocket);
    assert.equal(socket.url, gatewayUrl);
    socket.close();
  }
  assert.equal(configs.length, 1);
});

function poorRoute() {
  return computeDiagnosticsSummary({
    ...createDiagnosticsState(),
    probes: Array.from({ length: 8 }, (_, seq) => ({ seq: seq + 1, sentAt: 0, rttMs: 240, lost: false })),
  }, 0);
}

for (const wss of ['', directWssUrl]) {
  test(`a poor desktop route steers new file sessions only within the chosen ${wss ? 'WSS' : 'gateway'} profile`, async t => {
    const { configs, iceServers } = mockRtcEnvironment(t);
    installGatewayWindow(t);
    const target = { mode: 'id' as const, peerId, idServer: 'rd.example.test', directWssUrl: wss };
    const routeQuality = new RouteQuality();
    routeQuality.begin(target);
    routeQuality.observe('webrtc-direct', poorRoute(), 240, Date.now());
    const connectFile = async () => {
      const index = MockWebSocket.instances.length;
      const { socket, request } = openFileSocket(target, { gatewayWebRtcEnabled: true, routeQuality });
      t.after(() => socket.close());
      await flush();
      socket.send(JSON.stringify(request));
      await t.waitFor(() => assert.ok(MockWebSocket.instances[index]), { interval: 1 });
      return socket;
    };
    // No TURN servers. The configured non-RTC route is the alternative.
    const fallback = await connectFile();
    assert.equal(configs.length, 0);
    assert.equal(String(MockWebSocket.instances[0].url), wss ? 'wss://rd.example.test/ws/id' : gatewayUrl);
    fallback.close();

    const turn = { urls: 'turn:relay.example.test', username: 'temp', credential: 'test' };
    iceServers.push(turn);
    await connectFile();
    assert.deepEqual(configs[0], { iceServers: [turn], iceTransportPolicy: 'relay' });
    assert.equal(String(MockWebSocket.instances[1].url), wss ? 'wss://rd.example.test/ws/id' : gatewayUrl + '/webrtc');
    MockWebSocket.instances[1].fail();
    await t.waitFor(() => assert.ok(MockWebSocket.instances[2]), { interval: 1 });
    assert.equal(MockWebSocket.instances.length, 3, 'a TURN transport failure in auto mode retains normal fallback');
    assert.equal(String(MockWebSocket.instances[2].url), wss ? 'wss://rd.example.test/ws/id' : gatewayUrl);
  });
}

test('only a compatible gateway receives a file relay preference and the user can still force relay', t => {
  installMockWebSocket(t);
  installGatewayWindow(t);
  const target = { mode: 'id' as const, peerId, idServer: 'rd.example.test' };
  const routeQuality = new RouteQuality();
  routeQuality.begin(target);
  routeQuality.observe('direct', poorRoute(), 240, Date.now());
  for (const supportsRelayPreference of [true, false]) {
    for (const forceRelay of [true, false]) {
      const { socket, request } = openFileSocket({ ...target, forceRelay }, {
        routeQuality, supportsRelayPreference, webRtcMode: 'off',
      });
      assert.equal(request.forceRelay, forceRelay);
      assert.equal(request.preferRelay, supportsRelayPreference && !forceRelay ? true : undefined);
      socket.close();
    }
  }
});
