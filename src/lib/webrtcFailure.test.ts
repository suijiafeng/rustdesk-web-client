import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import nacl from 'tweetnacl';
import { mayFallbackFromWebRtc, readErrorPayload } from '../../shared/errors.ts';
import { IdPkProto, encodeMessage, encodeRendezvous } from '../../shared/protos.ts';
import { encodeEndpoint } from '../../shared/webrtc.ts';
import { connectWebRtcDirectWss } from './directWss/signaling.ts';
import { connectWebRtc } from './webrtc/connect.ts';

const peerId = '123456789';
const server = nacl.sign.keyPair();
const peer = nacl.sign.keyPair();
const fingerprint = 'sha-256 ' + Array(32).fill('B4').join(':');
const sdp = `v=0\r\na=fingerprint:${fingerprint}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`;
const signedPk = nacl.sign(IdPkProto.encode({ id: peerId, pk: peer.publicKey }).finish(), server.secretKey);
const request = { type: 'connect' as const, mode: 'id', peerId, key: Buffer.from(server.publicKey).toString('base64') };

async function flush() {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

function fixture(t: TestContext, direct: boolean, directOnly = false, openChannel = true) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const abort = new AbortController();
  const channel = {
    readyState: 'connecting', bufferedAmount: 0, onopen() {}, onmessage(_event: { data: ArrayBuffer }) {},
    send: t.mock.fn(), close() { this.readyState = 'closed'; },
  };
  let offerError: Error | undefined;
  let configuration: RTCConfiguration | undefined;
  let remoteSdp = '';
  const applied: RTCIceCandidateInit[] = [];
  const stats = new Map<string, unknown>();
  const iceTransport = Object.assign(new EventTarget(), {
    getSelectedCandidatePair: () => ({ local: { type: 'host' }, remote: { type: 'relay' } }),
  });
  class Peer {
    sctp = { transport: { iceTransport } };
    connectionState: RTCPeerConnectionState = 'new';
    iceConnectionState: RTCIceConnectionState = 'new';
    onconnectionstatechange: (() => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    constructor(config?: RTCConfiguration) { configuration = config; peerInstance = this; }
    createDataChannel() { return channel; }
    async getStats() { return stats; }
    async addIceCandidate(candidate: RTCIceCandidateInit) {
      if (candidate.candidate?.startsWith('candidate:stale')) throw new Error('Stale ICE candidate');
      applied.push(candidate);
    }
    async createOffer() {
      if (offerError) throw offerError;
      return { type: 'offer', sdp };
    }
    async setLocalDescription() {}
    async setRemoteDescription(answer: RTCSessionDescriptionInit) {
      remoteSdp = answer.sdp ?? '';
      if (openChannel) {
        channel.readyState = 'open';
        channel.onopen();
      }
    }
    close() {}
  }
  let peerInstance!: Peer;
  let signal!: Signal;
  class Signal {
    static OPEN = 1;
    readyState = 1;
    constructor() { signal = this; }
    onopen() {}
    onmessage(_event: { data: string | ArrayBuffer }) {}
    send() {}
    close() { this.readyState = 3; }
  }
  for (const [name, value] of Object.entries({ WebSocket: Signal, RTCPeerConnection: Peer })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const connect = direct ? connectWebRtcDirectWss : connectWebRtc;
  const ice = { iceServers: [
    { urls: ['turn:relay.example', 'stun:stun.example'], username: 'user', credential: 'secret' },
    { urls: 'turns:relay.example' },
  ] };
  const outcome = connect('wss://example.test/ws', request, abort.signal, ice, undefined, { directOnly }).then(
    () => assert.fail('Unexpected login'), (reason: Error) => reason,
  );
  t.after(() => abort.abort());
  return {
    abort, configuration, stats, applied, channel, remoteSdp: () => remoteSdp, sent: channel.send.mock, peer: () => peerInstance,
    async candidate(value: string) {
      const candidate = JSON.stringify({ candidate: value, sdpMid: '0' });
      signal.onmessage({ data: direct
        ? new Uint8Array(encodeRendezvous({ ice_candidate: { id: peerId, session_key: fingerprint, candidate } })).buffer
        : JSON.stringify({ type: 'candidate', candidate }) });
      await flush();
    },
    async open(error?: Error) {
      offerError = error;
      signal.onopen();
      await flush();
    },
    async answer(answer = encodeEndpoint({ type: 'answer', sdp })) {
      signal.onmessage({ data: direct
        ? new Uint8Array(encodeRendezvous({ punch_hole_response: { webrtc_sdp_answer: answer, pk: signedPk } })).buffer
        : JSON.stringify({ type: 'answer', answer, signedPk: Buffer.from(signedPk).toString('base64') }) });
      await flush();
    },
    refuse(message: string) {
      signal.onmessage({ data: direct
        ? new Uint8Array(encodeRendezvous({ relay_response: { refuse_reason: message } })).buffer
        : JSON.stringify({ type: 'error', message }) });
    },
    punchHole(response: { relay_server?: string; pk?: Uint8Array }) {
      signal.onmessage({ data: new Uint8Array(encodeRendezvous({ punch_hole_response: response })).buffer });
    },
    receive(bytes: Uint8Array) {
      const frame = new Uint8Array(bytes.length + 1);
      frame.set(bytes, 1);
      channel.onmessage({ data: frame.buffer });
    },
    async check(code: string, stage: string, fallback: boolean) {
      const error = await outcome;
      const payload = readErrorPayload(error);
      assert.equal(payload?.code, code);
      assert.equal(payload?.stage, stage);
      assert.equal(mayFallbackFromWebRtc(error), fallback);
      assert.equal(channel.readyState, 'closed');
      assert.equal(signal.readyState, 3);
    },
    outcome,
  };
}

for (const direct of [true, false]) {
  const route = direct ? 'WSS' : 'gateway';
  test(`${route} WebRTC preserves pre-identity host refusal without retrying or submitting a login`, async t => {
    const f = fixture(t, direct);
    await f.open();
    await f.answer();
    f.receive(encodeMessage({ misc: { permission_info: {} } }));
    f.receive(encodeMessage({ message_box: { text: ' Not whitelisted ' } }));
    await f.check('HOST_REFUSED', 'identity', false);
    assert.equal(readErrorPayload(await f.outcome)?.detail, 'Not whitelisted');
    assert.equal(f.sent.callCount(), 0);
  });

  test(`${route} direct-only signaling excludes TURN servers and both forms of remote relay candidates`, async t => {
    const f = fixture(t, direct, true);
    assert.deepEqual(f.configuration?.iceServers, [{ urls: 'stun:stun.example' }]);
    const relay = 'candidate:1 1 UDP 10 203.0.113.13 5000 typ relay raddr 192.0.2.1 rport 5000';
    const host = 'candidate:2 1 UDP 20 192.0.2.2 5001 typ host';
    const reflexive = 'candidate:3 1 UDP 30 192.0.2.3 5002 typ srflx raddr 192.0.2.2 rport 5001';
    f.stats.set('pair', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'a', remoteCandidateId: 'b' });
    f.stats.set('a', { candidateType: 'host' });
    f.stats.set('b', { candidateType: 'srflx' });
    await f.open();
    await f.candidate('invalid\nline');
    await f.candidate(host.replace('candidate:2', 'candidate:stale'));
    await f.candidate(relay);
    await f.candidate(host);
    const answer = { type: 'answer', sdp: sdp + `a=${relay}\r\na=${host}\r\n` };
    await f.answer('webrtc://' + Buffer.from(JSON.stringify(answer)).toString('base64'));
    await f.candidate('invalid\nline');
    await f.candidate(host.replace('candidate:2', 'candidate:stale'));
    await f.candidate(relay);
    await f.candidate(reflexive);
    assert.equal(f.remoteSdp(), sdp + `a=${host}\r\n`);
    assert.deepEqual(f.applied.map(ice => ice.candidate), [host, reflexive]);
    f.receive(encodeMessage({ hash: { challenge: 'no identity' } }));
    await f.check('IDENTITY_INVALID', 'identity', false);
  });

  for (const type of ['relay', undefined]) {
    test(`${route} direct-only signaling stops before login when the selected pair is ${type ?? 'unknown'}`, async t => {
      const f = fixture(t, direct, true);
      f.stats.set('pair', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'a', remoteCandidateId: 'b' });
      f.stats.set('a', { candidateType: 'host' });
      f.stats.set('b', { candidateType: type });
      await f.open();
      await f.answer();
      await f.check('WEBRTC_DIRECT_UNAVAILABLE', 'transport', false);
      assert.equal(f.sent.callCount(), 0);
    });
  }

  test(`${route} direct-only stops on a switch to TURN even with queued handshake frames`, async t => {
    const f = fixture(t, direct, true);
    f.stats.set('pair', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'a', remoteCandidateId: 'b' });
    f.stats.set('a', { candidateType: 'host' });
    f.stats.set('b', { candidateType: 'srflx' });
    await f.open();
    await f.answer();
    f.receive(encodeMessage({ misc: { permission_info: {} } }));
    f.receive(encodeMessage({ hash: { challenge: 'pending' } }));
    f.peer().sctp.transport.iceTransport.dispatchEvent(new Event('selectedcandidatepairchange'));
    await f.check('WEBRTC_DIRECT_UNAVAILABLE', 'identity', false);
    assert.equal(f.sent.callCount(), 0);
  });

  test(`${route} signaling can fall back on a local createOffer failure`, async t => {
    const f = fixture(t, direct);
    await f.open(new DOMException('Failed to generate SDP', 'OperationError'));
    await f.check('WEBRTC_FAILED', 'transport', true);
  });

  test(`${route} signaling identifies CSP errors without exposing or misclassifying quoted SDP`, async t => {
    const f = fixture(t, direct);
    await f.open(new EvalError(`Content Security Policy blocked unsafe-eval: ${sdp}`));
    await f.check('WEBRTC_CSP', 'transport', true);
    assert.ok(!(await f.outcome).message.includes(fingerprint));
  });

  test(`${route} signaling keeps unknown server refusals terminal`, async t => {
    const f = fixture(t, direct);
    await f.open();
    f.refuse('Access denied by administrator');
    await f.check('HOST_REFUSED', 'signaling', false);
  });

  for (const reason of ['Wrong Password', 'Invalid token']) {
    test(`${route} signaling does not turn "${reason}" into password or gateway token rejections`, async t => {
      const f = fixture(t, direct);
      await f.open();
      f.refuse(reason);
      await f.check('HOST_REFUSED', 'signaling', false);
    });
  }

  for (const [reason, code] of [
    ['Connection rejected', 'HOST_REFUSED'],
    ['Too many failed attempts', 'RATE_LIMITED'],
  ] as const) {
    test(`${route} pre-Hash login_response error "${reason}" classifies as ${code} without login`, async t => {
      const f = fixture(t, direct);
      await f.open();
      await f.answer();
      f.receive(encodeMessage({ login_response: { error: reason } }));
      await f.check(code, 'identity', false);
      assert.equal(f.sent.callCount(), 0);
    });
  }

  test(`${route} signaling never falls back on malformed answer identity`, async t => {
    const f = fixture(t, direct);
    await f.open();
    await f.answer('bad-answer');
    await f.check('WEBRTC_FAILED', 'identity', false);
  });

  test(`${route} signaling can fall back before receiving an answer`, async t => {
    const f = fixture(t, direct);
    await f.open();
    t.mock.timers.tick(12_000);
    await f.check('TIMEOUT', 'transport', true);
  });

  test(`${route} signaling waits for the full identity deadline and never falls back on identity timeout`, async t => {
    const f = fixture(t, direct);
    await f.open();
    t.mock.timers.tick(8_000);
    await f.answer();
    t.mock.timers.tick(4_999);
    await flush();
    assert.equal(f.channel.readyState, 'open');
    t.mock.timers.tick(1);
    await f.check('TIMEOUT', 'identity', false);
  });

  test(`${route} refusal before Hash cannot invalidate a password that was never sent`, async t => {
    const f = fixture(t, direct);
    await f.open();
    await f.answer();
    const identity = IdPkProto.encode({ id: peerId, pk: nacl.box.keyPair().publicKey, dtls_fingerprint: fingerprint }).finish();
    f.receive(encodeMessage({ signed_id: { id: nacl.sign(identity, peer.secretKey) } }));
    f.receive(encodeMessage({ misc: { close_reason: 'Wrong Password' } }));
    await f.check('HOST_REFUSED', 'identity', false);
    assert.equal(readErrorPayload(await f.outcome)?.detail, 'Wrong Password');
    assert.equal(f.sent.callCount(), 1, 'only the key exchange was sent');
  });

  test(`${route} pc failure after queued LoginResponse error preserves the login rejection`, async t => {
    const f = fixture(t, direct);
    await f.open();
    await f.answer();
    const identity = IdPkProto.encode({ id: peerId, pk: nacl.box.keyPair().publicKey, dtls_fingerprint: fingerprint }).finish();
    f.receive(encodeMessage({ signed_id: { id: nacl.sign(identity, peer.secretKey) } }));
    f.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
    f.receive(encodeMessage({ login_response: { error: 'Wrong Password' } }));
    const pc = f.peer();
    pc.connectionState = 'failed';
    pc.onconnectionstatechange?.();
    await f.check('PASSWORD_INVALID', 'login', false);
    assert.equal((await f.outcome).name, 'WebRtcLoginError');
  });

  test(`${route} signaling never repeats a rejected login`, async t => {
    const f = fixture(t, direct);
    await f.open();
    await f.answer();
    const identity = IdPkProto.encode({ id: peerId, pk: nacl.box.keyPair().publicKey, dtls_fingerprint: fingerprint }).finish();
    f.receive(encodeMessage({ signed_id: { id: nacl.sign(identity, peer.secretKey) } }));
    f.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
    f.receive(encodeMessage({ login_response: { error: 'Wrong Password' } }));
    await f.check('PASSWORD_INVALID', 'login', false);
    assert.equal((await f.outcome).name, 'WebRtcLoginError');
  });

  test(`${route} signaling cancellation preserves AbortError`, async t => {
    const f = fixture(t, direct);
    await f.open();
    f.abort.abort();
    const error = await f.outcome;
    assert.equal(error.name, 'AbortError');
    assert.equal(mayFallbackFromWebRtc(error), false);
  });

  test(`${route} cancellation takes priority over queued handshake frames`, async t => {
    const f = fixture(t, direct);
    await f.open();
    await f.answer();
    f.receive(encodeMessage({ misc: { permission_info: {} } }));
    f.receive(encodeMessage({ hash: { challenge: 'pending' } }));
    f.abort.abort();
    assert.equal((await f.outcome).name, 'AbortError');
    assert.equal(f.channel.readyState, 'closed');
  });

  test(`${route} signaling fails when disconnected past the grace period`, async t => {
    const f = fixture(t, direct, false, false);
    await f.open();
    await f.answer();
    const pc = f.peer();
    pc.connectionState = 'disconnected';
    pc.onconnectionstatechange?.();
    t.mock.timers.tick(2499);
    await flush();
    assert.equal(f.channel.readyState, 'connecting');
    t.mock.timers.tick(1);
    await f.check('WEBRTC_FAILED', 'transport', true);
  });

  test(`${route} signaling survives transient disconnected state that recovers before grace expires`, async t => {
    const f = fixture(t, direct, false, false);
    await f.open();
    await f.answer();
    const pc = f.peer();
    pc.iceConnectionState = 'disconnected';
    pc.oniceconnectionstatechange?.();
    t.mock.timers.tick(2000);
    pc.iceConnectionState = 'connected';
    pc.oniceconnectionstatechange?.();
    t.mock.timers.tick(2500);
    await flush();
    assert.equal(f.channel.readyState, 'connecting');
    f.abort.abort();
    const error = await f.outcome;
    assert.equal(error.name, 'AbortError');
  });

  test(`${route} signaling cancels disconnected grace timer on abort`, async t => {
    const f = fixture(t, direct, false, false);
    await f.open();
    await f.answer();
    const pc = f.peer();
    pc.connectionState = 'disconnected';
    pc.onconnectionstatechange?.();
    t.mock.timers.tick(500);
    f.abort.abort();
    t.mock.timers.tick(3000);
    const error = await f.outcome;
    assert.equal(error.name, 'AbortError');
  });
}

for (const [label, response] of [
  ['relay_server', { relay_server: 'relay.example.test' }],
  ['pk', { pk: signedPk }],
] as const) {
  test(`WSS signaling falls back when punch_hole_response carries ${label} without WebRTC answer`, async t => {
    const f = fixture(t, true);
    await f.open();
    f.punchHole(response);
    await f.check('WEBRTC_UNAVAILABLE', 'transport', true);
  });
}

test('WSS signaling reports PEER_NOT_FOUND when punch_hole_response has no target or failure code', async t => {
  const f = fixture(t, true);
  await f.open();
  f.punchHole({});
  await f.check('PEER_NOT_FOUND', 'signaling', false);
});

for (const direct of [true, false]) {
  test(`${direct ? 'WSS' : 'gateway'} signaling does not leak RTCPeerConnection when WebSocket constructor throws`, async t => {
    let closed = false;
    let created = false;
    class ThrowingSocket {
      constructor() {
        throw new DOMException('Insecure WebSocket', 'SecurityError');
      }
    }
    class TrackingPeer {
      constructor() { created = true; }
      createDataChannel() { return {}; }
      close() { closed = true; }
    }
    const prevWs = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const prevPc = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
    Object.defineProperty(globalThis, 'WebSocket', { value: ThrowingSocket, configurable: true });
    Object.defineProperty(globalThis, 'RTCPeerConnection', { value: TrackingPeer, configurable: true });
    t.after(() => {
      if (prevWs) Object.defineProperty(globalThis, 'WebSocket', prevWs);
      if (prevPc) Object.defineProperty(globalThis, 'RTCPeerConnection', prevPc);
    });
    const connect = direct ? connectWebRtcDirectWss : connectWebRtc;
    await assert.rejects(connect('wss://example.test/ws', request, new AbortController().signal), { name: 'SecurityError' });
    assert.ok(!created || closed);
  });
}
