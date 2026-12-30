import { decodeAudioFrame } from '../../shared/audio.ts';
import { zstdCompressSync } from 'node:zlib';
import { mayFallbackFromWebRtc } from '../../shared/errors';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import nacl from 'tweetnacl';
import { IdPkProto, decodeMessage, encodeMessage } from '../../shared/protos.ts';
import { packMouseMask, selectCodecs } from '../../shared/control.ts';
import { encodeEndpoint, FRAGMENT_PAYLOAD } from '../../shared/webrtc.ts';
import { FILE_BLOCK_BYTES } from '../../shared/fileTransfer.ts';
import { connectWebRtc, createDisconnectGraceMonitor, WEBRTC_DISCONNECTED_GRACE_MS } from './webrtc/connect.ts';
import { createNativeSession } from './webrtc/session.ts';

const peerId = '123456789';
const rootKey = nacl.sign.keyPair();
const peerKey = nacl.sign.keyPair();
const boxKey = nacl.box.keyPair();
const fingerprint = 'sha-256 ' + Array(32).fill('A1').join(':');
const sdp = `v=0\r\na=fingerprint:${fingerprint}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`;
const signedPk = Buffer.from(nacl.sign(IdPkProto.encode(IdPkProto.create({ id: peerId, pk: peerKey.publicKey })).finish(), rootKey.secretKey)).toString('base64');
const request = {
  type: 'connect' as const, mode: 'id', peerId, idServer: 'id.example.test',
  key: Buffer.from(rootKey.publicKey).toString('base64'), token: 'test-secret-token', password: 'test-secret-password',
};
const candidate = (address: string) => JSON.stringify({ candidate: `candidate:1 1 UDP 2122260223 ${address} 12345 typ host`, sdpMid: '0' });

class FakeChannel {
  readyState: RTCDataChannelState = 'connecting';
  binaryType = 'arraybuffer';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  closeCalls = 0;
  sent: Uint8Array[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onbufferedamountlow: (() => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  open() { this.readyState = 'open'; this.onopen?.(); }
  send(bytes: Uint8Array) { this.sent.push(bytes); }
  drain(bufferedAmount = 0) {
    this.bufferedAmount = bufferedAmount;
    if (this.bufferedAmount <= this.bufferedAmountLowThreshold) this.onbufferedamountlow?.();
  }
  receive(bytes: Uint8Array) {
    const frame = new Uint8Array(bytes.length + 1);
    frame.set(bytes, 1);
    this.onmessage?.({ data: frame.buffer });
  }
  close() {
    if (this.readyState === 'closed') return;
    this.closeCalls++;
    this.readyState = 'closed';
    this.onclose?.();
  }
}

class FakePeer {
  static latest: FakePeer;
  channel = new FakeChannel();
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  iceGatheringState: RTCIceGatheringState = 'new';
  closeCalls = 0;
  remoteDescriptions = 0;
  applied: RTCIceCandidateInit[] = [];
  offerError: Error | null = null;
  addCandidateError: Error | DOMException | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onicecandidate: ((event: { candidate: { toJSON: () => RTCIceCandidateInit } | null }) => void) | null = null;
  constructor() { FakePeer.latest = this; }
  createDataChannel() { return this.channel; }
  async createOffer() {
    if (this.offerError) throw this.offerError;
    return { type: 'offer', sdp };
  }
  async setLocalDescription() { this.iceGatheringState = 'gathering'; }
  async setRemoteDescription() { this.remoteDescriptions++; }
  async addIceCandidate(value: RTCIceCandidateInit) {
    if (this.addCandidateError) throw this.addCandidateError;
    this.applied.push(value);
  }
  async getStats() { return new Map(); }
  gather(address: string) { this.onicecandidate?.({ candidate: { toJSON: () => JSON.parse(candidate(address)) } }); }
  close() { this.closeCalls++; this.connectionState = 'closed'; }
}

class FakeSignal {
  static OPEN = 1;
  static latest: FakeSignal;
  readyState = 0;
  closeCalls = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() { FakeSignal.latest = this; }
  open() { this.readyState = 1; this.onopen?.(); }
  send(value: string) { this.sent.push(value); }
  message(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.closeCalls++;
    this.readyState = 3;
    this.onclose?.({ code, reason: 'test-secret-token 192.0.2.5' });
  }
}

async function flush() { for (let index = 0; index < 16; index++) await Promise.resolve(); }

function fixture(
  t: TestContext,
  quality: Partial<typeof request> & { quality?: string; customQuality?: number; fps?: number; lockAfterSessionEnd?: boolean; fileTransfer?: boolean } = {},
  directOnly = false,
) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const descriptors = new Map(['RTCPeerConnection', 'WebSocket'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  Object.defineProperty(globalThis, 'RTCPeerConnection', { value: FakePeer, configurable: true });
  Object.defineProperty(globalThis, 'WebSocket', { value: FakeSignal, configurable: true });
  const abort = new AbortController();
  const removeAbort = t.mock.method(abort.signal, 'removeEventListener');
  let failure: unknown;
  let connected: Awaited<ReturnType<typeof connectWebRtc>> | undefined;
  const prompted = t.mock.fn();
  const outcome = connectWebRtc('wss://gateway.example.test/ws', { ...request, ...quality }, abort.signal, undefined, prompted, { directOnly }).then(
    value => { connected = value; }, error => { failure = error; },
  );
  const pc = FakePeer.latest;
  const signal = FakeSignal.latest;
  t.after(() => {
    abort.abort();
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  return {
    pc, signal, abort, outcome, removeAbort, prompted,
    failure: () => failure, connected: () => connected,
    async openSignal() { signal.open(); await flush(); },
    async answer() { signal.message({ type: 'answer', answer: encodeEndpoint({ type: 'answer', sdp }), signedPk }); await flush(); },
    identity() {
      const identity = IdPkProto.encode(IdPkProto.create({ id: peerId, pk: boxKey.publicKey, dtls_fingerprint: fingerprint })).finish();
      pc.channel.receive(encodeMessage({ signed_id: { id: nacl.sign(identity, peerKey.secretKey) } }));
    },
  };
}

function errorText(f: ReturnType<typeof fixture>) {
  const error = f.failure();
  assert.ok(error instanceof Error);
  for (const secret of [sdp, fingerprint, signedPk, request.key, request.token, request.password, '192.0.2.5', '203.0.113.9']) {
    assert.ok(!error.message.includes(secret), `diagnostic must not include ${secret.slice(0, 12)}`);
  }
  return error.message;
}

test('timeout distinguishes opening signaling from waiting for an answer', async t => {
  const f = fixture(t);
  t.mock.timers.tick(11_999);
  await flush();
  assert.equal(f.failure(), undefined);
  t.mock.timers.tick(1);
  await f.outcome;
  assert.match(errorText(f), /connection timed out \[stage=opening signaling;/);
  assert.equal(f.pc.closeCalls, 1);
  assert.equal(f.pc.channel.closeCalls, 1);
  assert.equal(f.signal.closeCalls, 1);
});

test('waiting-answer timeout reports gathered versus sent and buffered remote candidates', async t => {
  const f = fixture(t);
  await f.openSignal();
  f.pc.gather('192.0.2.5');
  f.pc.gather('192.0.2.5');
  f.signal.message({ type: 'candidate', candidate: candidate('203.0.113.9') });
  await flush();
  t.mock.timers.tick(12_000);
  await f.outcome;
  const reason = errorText(f);
  assert.match(reason, /stage=waiting answer;/);
  assert.match(reason, /local candidates gathered\/sent=2\/0/);
  assert.match(reason, /remote candidates received\/applied=1\/0/);
});

test('ICE timeout keeps post-answer signaling failures and candidate counts without their raw text', async t => {
  const f = fixture(t);
  await f.openSignal();
  f.pc.gather('192.0.2.5');
  f.signal.message({ type: 'ready' });
  f.signal.message({ type: 'candidate', candidate: candidate('203.0.113.9') });
  await f.answer();
  f.pc.iceConnectionState = 'checking';
  f.pc.connectionState = 'connecting';
  f.pc.iceGatheringState = 'complete';
  f.signal.message({ type: 'error', message: `${request.token} ${request.key} ${sdp}` });
  await flush();
  f.signal.onerror?.();
  f.signal.close(1006);
  assert.equal(f.failure(), undefined);
  assert.equal(f.pc.closeCalls, 0);
  t.mock.timers.tick(12_000);
  await f.outcome;
  const reason = errorText(f);
  assert.match(reason, /stage=ICE;/);
  assert.match(reason, /gathered\/sent=1\/1/);
  assert.match(reason, /received\/applied=1\/1/);
  assert.match(reason, /ICE=checking; gathering=complete; PC=connecting/);
  assert.match(reason, /signaling server error received; signaling transport error; signaling close code=1006/);
});

test('a connected ICE pair with no open channel reports the data channel stage', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.iceConnectionState = 'completed';
  t.mock.timers.tick(12_000);
  await f.outcome;
  assert.match(errorText(f), /stage=data channel;/);
});

test('a rejected candidate leaves ICE open and diagnostics count only accepted candidates', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.addCandidateError = new DOMException(`Cannot apply ${candidate('203.0.113.9')} ${request.token}`, 'OperationError');
  f.signal.message({ type: 'candidate', candidate: candidate('203.0.113.9') });
  await flush();
  assert.equal(f.failure(), undefined);
  assert.equal(f.pc.closeCalls, 0);
  f.pc.addCandidateError = null;
  f.signal.message({ type: 'candidate', candidate: candidate('192.0.2.5') });
  await flush();
  assert.equal(f.pc.applied.length, 1);
  t.mock.timers.tick(12_000);
  await f.outcome;
  const reason = errorText(f);
  assert.match(reason, /stage=ICE;/);
  assert.match(reason, /received\/applied=2\/1/);
});

test('unsafe-eval CSP failures before signaling opens still identify the offer phase', async t => {
  const f = fixture(t);
  f.pc.offerError = new EvalError(`Refused to evaluate a string because unsafe-eval violates Content Security Policy: ${request.token} ${sdp}`);
  await f.outcome;
  const reason = errorText(f);
  assert.match(reason, /^WebRTC blocked by Content Security Policy \(unsafe-eval\) \[stage=creating offer;/);
  assert.match(reason, /error class=EvalError/);
  assert.equal(f.pc.closeCalls, 1);
});

for (const reason of [
  'WebRTC signaling timed out', 'That target address is not allowed.', 'key mismatch: rendezvous server key signature is invalid',
  'ID does not exist', 'remote desktop is offline', 'key mismatch', 'key overuse', 'punch hole failed',
  'The gateway access token is missing or incorrect.', 'Too many failed attempts. Try again shortly.',
  'That target port is not allowed.', 'Invalid identity server key',
  'server public key must be 32 bytes of standard base64', 'WebRTC peer signature verification failed',
  'This peer or ID server did not offer WebRTC', 'Incompatible ID server',
]) {
  test(`signaling retains the fixed reason: ${reason}`, async t => {
    const f = fixture(t);
    await f.openSignal();
    f.signal.message({ type: 'error', message: reason });
    await f.outcome;
    const text = errorText(f);
    assert.ok(text.startsWith(`${reason} [stage=waiting answer;`));
    assert.match(text, /signaling server error received/);
    const shouldFallback = ['WebRTC signaling timed out',
      'This peer or ID server did not offer WebRTC', 'Incompatible ID server'].includes(reason);
    assert.equal(mayFallbackFromWebRtc(f.failure()), shouldFallback);
  });
}

test('an invalid signed answer is terminal before applying SDP or submitting credentials', async t => {
  const f = fixture(t);
  await f.openSignal();
  f.signal.message({ type: 'answer', answer: encodeEndpoint({ type: 'answer', sdp }), signedPk: Buffer.alloc(96).toString('base64') });
  await f.outcome;
  assert.equal((f.failure() as Error).name, 'WebRtcTerminalError');
  assert.match(errorText(f), /signature verification failed/);
  assert.equal(f.pc.remoteDescriptions, 0);
  assert.equal(f.pc.channel.sent.length, 0);
});

test('a mismatched signed peer certificate is terminal without a second transport login', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  const identity = IdPkProto.encode(IdPkProto.create({ id: peerId, pk: boxKey.publicKey,
    dtls_fingerprint: fingerprint.replaceAll('A1', 'B2') })).finish();
  f.pc.channel.receive(encodeMessage({ signed_id: { id: nacl.sign(identity, peerKey.secretKey) } }));
  await f.outcome;
  assert.equal((f.failure() as Error).name, 'WebRtcTerminalError');
  assert.match(errorText(f), /certificate does not match/);
  assert.equal(f.pc.channel.sent.length, 0);
});

test('a signed but malformed peer identity is terminal without leaking its payload', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  const malformedIdentity = new Uint8Array([0x0a, 0xff]);
  f.pc.channel.receive(encodeMessage({ signed_id: { id: nacl.sign(malformedIdentity, peerKey.secretKey) } }));
  await f.outcome;
  assert.equal((f.failure() as Error).name, 'WebRtcTerminalError');
  assert.match(errorText(f), /WebRTC peer identity is malformed/);
  assert.equal(f.pc.channel.sent.length, 0);
});

test('a late WebRTC answer and DataChannel opening still give SignedId its own timeout', async t => {
  const f = fixture(t);
  await f.openSignal();
  t.mock.timers.tick(5_000);
  f.pc.iceGatheringState = 'complete';
  await f.answer();
  t.mock.timers.tick(6_900);
  await flush();
  assert.equal(f.failure(), undefined);
  f.pc.channel.open();
  t.mock.timers.tick(500);
  await flush();
  assert.equal(f.failure(), undefined);
  f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 's', challenge: 'c' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'late-peer' } } }));
  await f.outcome;
  assert.equal(f.connected()?.peerInfo.hostname, 'late-peer');
  f.connected()?.stream.close();
});

test('permissions ahead of the signed identity survive WebRTC login', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  f.pc.channel.receive(encodeMessage({ misc: { permission_info: {} } }));
  f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 's', challenge: 'c' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'peer' } } }));
  await f.outcome;
  assert.equal(f.connected()?.keyboardAllowed, false);
  f.connected()?.stream.close();
});

test('peer identity timeout retains its phase and the original five-second deadline', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  t.mock.timers.tick(4000);
  f.pc.channel.receive(encodeMessage({ misc: { permission_info: {} } }));
  await flush();
  t.mock.timers.tick(1000);
  await f.outcome;
  assert.match(errorText(f), /WebRTC peer response timed out \[stage=peer identity;/);
});

test('cancellation keeps AbortError, closes all resources once and removes its listener', async t => {
  const f = fixture(t);
  await f.openSignal();
  f.abort.abort();
  await f.outcome;
  const error = f.failure();
  assert.ok(error instanceof DOMException);
  assert.equal(error.name, 'AbortError');
  assert.equal(error.message, 'Connection cancelled');
  assert.equal(f.pc.closeCalls, 1);
  assert.equal(f.pc.channel.closeCalls, 1);
  assert.equal(f.signal.closeCalls, 1);
  assert.equal(f.removeAbort.mock.callCount(), 1);
  f.signal.message({ type: 'answer', answer: encodeEndpoint({ type: 'answer', sdp }), signedPk });
  t.mock.timers.tick(12_000);
  await flush();
  assert.equal(f.pc.remoteDescriptions, 0);
  assert.equal(f.pc.closeCalls, 1);
});

test('signaling may close while applying the answer and login still succeeds', async t => {
  const f = fixture(t);
  await f.openSignal();
  f.pc.setRemoteDescription = async () => {
    f.signal.close();
    await flush();
  };
  await f.answer();
  assert.equal(f.pc.closeCalls, 0);
  f.pc.channel.open();
  f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'test-peer' } } }));
  await f.outcome;
  assert.equal(f.failure(), undefined);
  const connected = f.connected();
  assert.ok(connected);
  assert.equal(connected.peerInfo.hostname, 'test-peer');
  t.mock.timers.tick(12_000);
  assert.equal(f.pc.closeCalls, 0);
  connected.stream.close();
  assert.equal(f.pc.closeCalls, 1);
  assert.equal(f.pc.channel.closeCalls, 1);
});

test('direct-only authenticates once and stops if the active pair later uses TURN', async t => {
  const f = fixture(t, {}, true);
  const reports = new Map<string, unknown>([
    ['transport', { type: 'transport', selectedCandidatePairId: 'selected' }],
    ['selected', { type: 'candidate-pair', localCandidateId: 'a', remoteCandidateId: 'b' }],
    ['a', { candidateType: 'host' }], ['b', { candidateType: 'srflx' }],
  ]);
  const stats = t.mock.method(f.pc, 'getStats', async () => reports);
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'test-peer' } } }));
  await f.outcome;
  assert.equal(f.failure(), undefined);
  const connected = f.connected();
  assert.ok(connected);
  assert.equal(connected.route, 'webrtc-direct');
  const replies: Array<{ type: string; code?: string }> = [];
  const closed = t.mock.fn();
  const session = createNativeSession(connected, selectCodecs(), data => {
    if (typeof data === 'string') replies.push(JSON.parse(data));
  }, closed);
  session.start();
  reports.set('b', { candidateType: 'relay' });
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(closed.mock.callCount(), 1);
  assert.equal(replies.at(-1)?.code, 'WEBRTC_DIRECT_UNAVAILABLE');
  assert.equal(f.pc.closeCalls, 1);
  assert.equal(stats.mock.callCount(), 2);
  assert.equal(f.pc.channel.sent.filter(frame => decodeMessage(frame.subarray(1)).login_request).length, 1);
});

test('a rejected password keeps WebRtcLoginError so gateway fallback cannot submit it again', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { error: 'Wrong Password' } }));
  await f.outcome;
  const error = f.failure();
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'WebRtcLoginError');
  assert.equal(error.message, 'Wrong Password');
  assert.equal(f.pc.closeCalls, 1);
});

test('WebRTC forwards custom quality in login and live updates without changing an independent FPS', async t => {
  const f = fixture(t, { quality: 'custom', customQuality: 100, fps: 25, lockAfterSessionEnd: true });
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'test-peer', platform: 'Windows', version: '1.5.3', features: { privacy_mode: true } } } }));
  await f.outcome;
  const connected = f.connected();
  assert.ok(connected);
  const messages = () => f.pc.channel.sent.map(frame => decodeMessage(frame.subarray(1)));
  const login = messages().find(message => message.login_request)?.login_request;
  assert.ok(login?.option);
  assert.equal(login.option.image_quality ?? 0, 0);
  assert.equal(login.option.custom_image_quality, 50 * 256);
  assert.equal(login.option.custom_fps, 25);
  assert.equal(login.option.lock_after_session_end, 2);

  const replies: string[] = [];
  const session = createNativeSession(connected, selectCodecs(), value => {
    if (typeof value === 'string') replies.push(value);
  }, () => {});
  session.start();
  session.send({ type: 'captureDisplay', display: null });
  session.send({ type: 'keepAlive' });
  session.send({ type: 'captureDisplay', display: 1 });
  await flush();
  assert.ok(messages().at(-3)?.misc?.capture_displays);
  assert.equal(messages().at(-2)?.test_delay?.from_client, true);
  assert.deepEqual(messages().at(-1)?.misc?.capture_displays?.set, [1]);
  session.send({ type: 'lockAfterSessionEnd', enabled: false });
  await flush();
  assert.equal(messages().at(-1)?.misc?.option?.lock_after_session_end, 1);
  session.send({ type: 'privacy', enabled: true });
  await flush();
  assert.equal(messages().at(-2)?.misc?.option?.lock_after_session_end, 2);
  assert.equal(messages().at(-1)?.misc?.toggle_privacy_mode?.on, true);
  session.send({ type: 'lockAfterSessionEnd', enabled: false });
  await flush();
  assert.equal(messages().at(-1)?.misc?.option?.lock_after_session_end, 2);
  f.pc.channel.receive(encodeMessage({ misc: { back_notification: { privacy_mode_state: 8 } } }));
  await flush();
  assert.ok(!replies.some(value => value.includes('"lockRelease":"off"')), 'intermediate OFF cannot release privacy lock');
  f.pc.channel.receive(encodeMessage({ misc: { back_notification: { privacy_mode_state: 4 } } }));
  await flush();
  session.send({ type: 'lockAfterSessionEnd', enabled: false });
  await flush();
  assert.equal(messages().at(-1)?.misc?.option?.lock_after_session_end, 2);
  session.send({ type: 'privacy', enabled: false });
  await flush();
  f.pc.channel.receive(encodeMessage({ misc: { back_notification: { privacy_mode_state: 8 } } }));
  await flush();
  assert.match(replies.at(-1) ?? '', /"lockRelease":"off"/);
  session.send({ type: 'lockAfterSessionEnd', enabled: false });
  await flush();
  assert.equal(messages().at(-1)?.misc?.option?.lock_after_session_end, 1);

  session.send({ type: 'quality', quality: 'custom', customQuality: 200, fps: 25 });
  await flush();
  assert.equal(messages().at(-1)?.misc?.option?.custom_image_quality, 100 * 256);
  session.send({ type: 'quality', quality: 'low', fps: 25 });
  await flush();
  assert.equal(messages().at(-1)?.misc?.option?.image_quality, 2);
  assert.equal(messages().at(-1)?.misc?.option?.custom_image_quality, undefined);
  const sentCount = f.pc.channel.sent.length;
  session.send({ type: 'quality', quality: 'custom', customQuality: 99, fps: 25 });
  await flush();
  assert.equal(f.pc.channel.sent.length, sentCount);
  assert.match(replies.at(-1) ?? '', /even percentage/);
  session.close();
});

for (const scenario of [
  { code: 'GATEWAY_TOKEN_INVALID', stage: 'admission', detail: 'localized rejection without English keywords', fallback: false },
  { code: 'RATE_LIMITED', stage: 'admission', detail: 'WebRTC connection timed out', fallback: false },
  { code: 'IDENTITY_INVALID', stage: 'identity', detail: 'WebRTC connection failed', fallback: false },
  { code: 'UNKNOWN', stage: 'signaling', detail: 'WebRTC connection timed out', fallback: false },
  { code: 'TIMEOUT', stage: 'signaling', detail: 'localized transport failure', fallback: true },
]) {
  test(`structured ${scenario.code} uses its code instead of guessing from the description`, async t => {
    const f = fixture(t);
    await f.openSignal();
    f.signal.message({ type: 'error', ...scenario, message: scenario.detail });
    await f.outcome;
    assert.equal((f.failure() as { code: string }).code, scenario.code);
    assert.equal(mayFallbackFromWebRtc(f.failure()), scenario.fallback);
    assert.equal(f.pc.closeCalls, 1);
  });
}


for (const negotiated of [false, true]) {
  test(`WebRTC media preserves ordering and permissions with optimized media=${negotiated}`, async t => {
    const f = fixture(t);
    await f.openSignal(); await f.answer();
    f.pc.channel.open(); f.identity();
    f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
    f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'media-peer' } } }));
    await f.outcome;
    const connected = f.connected(); assert.ok(connected);
    const replies: Array<string | ArrayBuffer> = [];
    const session = createNativeSession(connected, selectCodecs(), data => replies.push(data), () => {}, undefined,
      { cursorIds: negotiated, audioBinary: negotiated });
    session.start(); session.send({ type: 'audio', enabled: true });
    const packet = Uint8Array.from([1, 2, 255]);
    f.pc.channel.receive(encodeMessage({ misc: { audio_format: { sample_rate: 48000, channels: 2 } } }));
    f.pc.channel.receive(encodeMessage({ audio_frame: { data: packet } }));
    f.pc.channel.receive(encodeMessage({ cursor_data: { id: 7, width: 1, height: 1, colors: zstdCompressSync(Buffer.alloc(4)) } }));
    f.pc.channel.receive(encodeMessage({ cursor_id: 7 }));
    await flush();
    const json = replies.filter((value): value is string => typeof value === 'string').map(value => JSON.parse(value));
    const formatIndex = replies.findIndex(value => typeof value === 'string' && JSON.parse(value).type === 'audioFormat');
    const packetIndex = replies.findIndex(value => negotiated ? value instanceof ArrayBuffer : typeof value === 'string' && JSON.parse(value).type === 'audioFrame');
    assert.ok(formatIndex >= 0 && packetIndex > formatIndex);
    if (negotiated) assert.deepEqual(decodeAudioFrame(replies[packetIndex] as ArrayBuffer), packet);
    else assert.equal(json.find(message => message.type === 'audioFrame').packet, Buffer.from(packet).toString('base64'));
    assert.equal(json.filter(message => message.type === 'cursorShape').length, negotiated ? 1 : 2);
    assert.equal(json.some(message => message.type === 'cursorId' && message.id === '7'), negotiated);
    session.send({ type: 'cursorRequest', id: '7' }); await flush();
    if (negotiated) assert.equal(JSON.parse(replies.at(-1) as string).shape.width, 1);
    f.pc.channel.receive(encodeMessage({ misc: { permission_info: { permission: 3, enabled: false } } }));
    await flush(); const count = replies.length;
    f.pc.channel.receive(encodeMessage({ audio_frame: { data: packet } })); await flush();
    assert.equal(replies.length, count, 'revoking audio prevents both binary and legacy audio');
    session.close();
  });
}

test('WebRTC login preserves HostPermission.Audio denial before the session begins', async t => {
  const f = fixture(t);
  await f.openSignal(); await f.answer();
  f.pc.channel.open(); f.identity();
  f.pc.channel.receive(encodeMessage({ misc: { permission_info: { permission: 3, enabled: false } } }));
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'muted-peer' } } }));
  await f.outcome;
  const connected = f.connected(); assert.ok(connected);
  assert.equal(connected.audioAllowed, false);
  const replies: Array<string | ArrayBuffer> = [];
  const session = createNativeSession(connected, selectCodecs(), data => replies.push(data), () => {});
  session.start();
  session.send({ type: 'audio', enabled: true });
  await flush();
  const json = replies.filter((value): value is string => typeof value === 'string').map(value => JSON.parse(value));
  assert.ok(json.some(message => message.type === 'audioDenied'));
  session.close();
});

test('WebRTC session sheds congested video delta frames and droppable mouse moves', async t => {
  const { VIDEO_QUEUE_LIMIT_BYTES } = await import('../../shared/videoBuffer.ts');
  const f = fixture(t);
  await f.openSignal(); await f.answer();
  f.pc.channel.open(); f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'congested-peer' } } }));
  await f.outcome;
  const connected = f.connected(); assert.ok(connected);
  const replies: Array<string | ArrayBuffer> = [];
  const session = createNativeSession(connected, selectCodecs(), data => replies.push(data), () => {});
  session.start();
  await flush();

  // Simulate inbound receive queue above VIDEO_QUEUE_LIMIT_BYTES while a delta video frame is processed.
  Object.defineProperty(connected.stream, 'queuedBytes', { value: VIDEO_QUEUE_LIMIT_BYTES, configurable: true });
  const sentBeforeVideo = f.pc.channel.sent.length;
  f.pc.channel.receive(encodeMessage({ video_frame: { display: 0, h264s: { frames: [{ key: false, data: new Uint8Array(1024) }] } } }));
  await flush();
  assert.equal(replies.filter(v => v instanceof ArrayBuffer).length, 0, 'congested delta frame must be shed');
  assert.equal(f.pc.channel.sent.length, sentBeforeVideo, 'video_received ACK must be suppressed while shedding');

  // Once queue drains, keyframe resumes forwarding cleanly.
  Object.defineProperty(connected.stream, 'queuedBytes', { value: 0, configurable: true });
  f.pc.channel.receive(encodeMessage({ video_frame: { display: 0, h264s: { frames: [{ key: true, data: new Uint8Array(1024) }] } } }));
  await flush();
  assert.equal(replies.filter(v => v instanceof ArrayBuffer).length, 1);

  // Under outbound send pressure (>256KB), video_received ACK is suppressed immediately after a prior ACK,
  // while a 1s keepalive ACK is still allowed so host QoS never starves during sustained uploads.
  Object.defineProperty(connected.stream, 'sendQueueBytes', { value: 300 * 1024, configurable: true });
  const sentBeforeSuppressedAck = f.pc.channel.sent.length;
  f.pc.channel.receive(encodeMessage({ video_frame: { display: 0, h264s: { frames: [{ key: false, data: new Uint8Array(1024) }] } } }));
  await flush();
  assert.equal(replies.filter(v => v instanceof ArrayBuffer).length, 2, 'video frame still forwards under send pressure');
  assert.equal(f.pc.channel.sent.length, sentBeforeSuppressedAck, 'video_received ACK must be suppressed under outbound send pressure');
  const sentBeforeMouse = f.pc.channel.sent.length;
  session.send({ type: 'mouse', action: 'move', x: 100, y: 100 });
  await flush();
  assert.equal(f.pc.channel.sent.length, sentBeforeMouse);
  session.send({ type: 'mouse', action: 'down', button: 'left', x: 100, y: 100 });
  await flush();
  assert.ok(f.pc.channel.sent.length > sentBeforeMouse);

  // Periodic WebRTC stats publish video congestion and transport RTT for QoS pacing, and pong includes gatewayVideo.
  connected.readTransportRtt = async () => 280;
  const sentBeforeKeepaliveAck = f.pc.channel.sent.length;
  t.mock.timers.tick(1_000);
  await flush();
  const jsonReplies = () => replies.filter((v): v is string => typeof v === 'string').map(v => JSON.parse(v));
  const videoStatsMsg = jsonReplies().find(m => m.type === 'videoStats');
  assert.deepEqual(videoStatsMsg?.gatewayVideo, { queuedBytes: 300 * 1024, receiveQueuedBytes: 0, droppedFrames: 1, recovering: false });
  const rttMsg = jsonReplies().find(m => m.type === 'rtt');
  assert.equal(rttMsg?.ms, 280);

  // A quiet desktop should not have to send another frame to get the outstanding ACK.
  assert.equal(f.pc.channel.sent.length, sentBeforeKeepaliveAck + 1);
  assert.equal(decodeMessage(f.pc.channel.sent.at(-1)!.subarray(1)).misc?.video_received, true);
  f.pc.channel.receive(encodeMessage({ video_frame: { display: 0, h264s: { frames: [{ key: false, data: new Uint8Array(1024) }] } } }));
  await flush();
  assert.equal(f.pc.channel.sent.length, sentBeforeKeepaliveAck + 1, 'Only one ACK per second under sustained pressure');

  f.pc.channel.receive(encodeMessage({ test_delay: { time: 7, from_client: true } }));
  await flush();
  const pongMsg = jsonReplies().find(m => m.type === 'pong');
  assert.equal(pongMsg?.seq, 7);
  assert.deepEqual(pongMsg?.gatewayVideo, { queuedBytes: 300 * 1024, receiveQueuedBytes: 0, droppedFrames: 1, recovering: false });

  // Once queue clears and transport RTT stops arriving, videoStats clears within 250ms and stale RTT expires after 5s.
  Object.defineProperty(connected.stream, 'sendQueueBytes', { value: 0, configurable: true });
  connected.readTransportRtt = async () => null;
  t.mock.timers.tick(250);
  await flush();
  const clearedStats = jsonReplies().filter(m => m.type === 'videoStats').at(-1);
  assert.deepEqual(clearedStats?.gatewayVideo, { queuedBytes: 0, droppedFrames: 1, recovering: false });

  t.mock.timers.tick(5_000);
  await flush();
  const expiredRtt = jsonReplies().filter(m => m.type === 'rtt').at(-1);
  assert.equal(expiredRtt?.ms, 0, 'stale RTT must expire to 0 instead of permanently throttling FPS');
  session.close();
});

async function desktopSession(t: TestContext) {
  const f = fixture(t);
  await f.openSignal(); await f.answer();
  f.pc.channel.open(); f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'desktop-peer' } } }));
  await f.outcome;
  const connected = f.connected(); assert.ok(connected);
  const replies: Array<string | ArrayBuffer> = [];
  const session = createNativeSession(connected, selectCodecs(), data => replies.push(data), () => {});
  session.start();
  await flush();
  t.after(() => session.close());
  return { ...f, connected, session, replies };
}

test('native sessions validate before sending and discard queued input on a permission change', async t => {
  const { pc, connected, session, replies } = await desktopSession(t);
  const channel = pc.channel;
  const start = channel.sent.length;
  session.send({ type: 'mouse', action: 'unknown', x: 1, y: 2 });
  session.send({ type: 'key', action: 'press', control: 'unknown' });
  session.send({ type: 'quality', fps: 10.5 });
  assert.equal(replies.filter(value => typeof value === 'string' && JSON.parse(value).code === 'INVALID_REQUEST').length, 3);
  channel.bufferedAmount = 300 * 1024;
  session.send({ type: 'mouse', action: 'move', x: 20, y: 40 });
  channel.receive(encodeMessage({ misc: { permission_info: {} } }));
  await flush();
  assert.equal(connected.keyboardAllowed, false);
  const keyboardPermissions = () => replies.filter(value => typeof value === 'string').map(value => JSON.parse(value as string)).filter(value => value.type === 'permissions').map(value => value.keyboardAllowed);
  assert.deepEqual(keyboardPermissions(), [false]);
  session.send({ type: 'text', text: 'private' });
  session.send({ type: 'key', action: 'press', control: 'Enter' });
  session.send({ type: 'key', action: 'up', control: 'Enter' });
  session.send({ type: 'mouse', action: 'up', button: 'left', x: 20, y: 40 });
  channel.receive(encodeMessage({ misc: { permission_info: { enabled: true } } }));
  await flush();
  assert.equal(connected.keyboardAllowed, true);
  assert.deepEqual(keyboardPermissions(), [false, true]);
  channel.drain();
  t.mock.timers.tick(100);
  await flush();
  assert.equal(channel.sent.length, start);
  session.send({ type: 'text', text: '你好' });
  await flush();
  assert.equal(decodeMessage(channel.sent.at(-1)!.subarray(1)).key_event?.seq, '你好');
});

test('a view-only native WebRTC session may request refresh without bypassing its budget', async t => {
  const { pc, connected, session } = await desktopSession(t);
  const channel = pc.channel;
  channel.receive(encodeMessage({ misc: { permission_info: {} } }));
  await flush();
  assert.equal(connected.keyboardAllowed, false);
  const start = channel.sent.length;
  session.send({ type: 'refresh' });
  session.send({ type: 'refresh' });
  await flush();
  const refreshes = channel.sent.slice(start).map(packet => decodeMessage(packet.subarray(1)))
    .filter(message => message.misc?.refresh_video);
  assert.equal(refreshes.length, 1, 'Host keyboard denial does not block refresh, but rapid duplicate requests do not reach the host');
});

test('WebRTC coalesces deferred video ACKs and cancels them on recovery, shedding or close', async t => {
  const { pc, connected, session } = await desktopSession(t);
  const channel = pc.channel;
  const video = encodeMessage({ video_frame: { display: 0, h264s: { frames: [{ key: true, data: new Uint8Array(8) }] } } });
  const start = channel.sent.length;
  const defer = async () => {
    channel.bufferedAmount = 300 * 1024;
    channel.receive(video);
    await flush();
  };
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  await defer();
  await defer();
  assert.equal(channel.sent.length, start);
  channel.drain();
  await tick(250);
  assert.equal(channel.sent.length, start + 1, 'One ACK on drain even if the picture stops changing');
  assert.equal(decodeMessage(channel.sent.at(-1)!.subarray(1)).misc?.video_received, true);
  await defer();
  channel.drain();
  channel.receive(video);
  await flush();
  await tick(1_000);
  assert.equal(channel.sent.length, start + 2, 'A fresh ACK replaces a pending one');

  channel.receive(video);
  await flush();
  await defer();
  Object.defineProperty(connected.stream, 'queuedBytes', { value: 1024 * 1024, configurable: true });
  channel.receive(video);
  await flush();
  channel.drain();
  await tick(250);
  assert.equal(channel.sent.length, start + 3, 'No ACK while waiting for a keyframe');
  Object.defineProperty(connected.stream, 'queuedBytes', { value: 0, configurable: true });
  channel.receive(video);
  await flush();
  await defer();
  session.close();
  await tick(2_000);
  assert.equal(channel.sent.length, start + 4, 'Closing the session cancels pending ACKs');
});

test('one WebRTC poll publishes each known route change, including changes without a new RTT', async t => {
  const { pc, connected, replies } = await desktopSession(t);
  assert.equal(connected.route, 'webrtc');
  const reports = new Map<string, unknown>([
    ['transport', { type: 'transport', selectedCandidatePairId: 'selected' }],
    ['selected', { type: 'candidate-pair', localCandidateId: 'a', remoteCandidateId: 'b' }],
    ['a', { candidateType: 'host' }],
  ]);
  const stats = t.mock.method(pc, 'getStats', async () => reports);
  const sample = async (candidateType?: string) => {
    reports.set('b', { candidateType });
    t.mock.timers.tick(1_000);
    await flush();
  };
  await sample('host');
  assert.equal(connected.route, 'webrtc-direct');
  await sample('host');
  await sample('relay');
  await sample(undefined);
  assert.equal(connected.route, 'webrtc-relay');
  await sample('srflx');
  assert.equal(connected.route, 'webrtc-direct');
  assert.equal(stats.mock.callCount(), 5);
  const json = replies.filter((v): v is string => typeof v === 'string').map(v => JSON.parse(v));
  assert.equal(json.filter(msg => msg.type === 'peer').length, 1);
  assert.deepEqual(json.filter(msg => msg.type === 'rtt').map(msg => msg.route), [
    'webrtc-direct', 'webrtc-relay', 'webrtc-direct',
  ]);
});

test('a direct IP family handoff updates connection details even when RTT stays unchanged', async t => {
  const { pc, connected, replies } = await desktopSession(t);
  const reports = new Map<string, unknown>([
    ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
    ['pair', { type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote' }],
    ['local', { candidateType: 'host', protocol: 'udp' }],
  ]);
  t.mock.method(pc, 'getStats', async () => reports);
  for (const address of ['192.0.2.1', '2001:db8::1', '2001:db8::1']) {
    reports.set('remote', { candidateType: 'srflx', address });
    t.mock.timers.tick(1000);
    await flush();
  }
  assert.equal(connected.route, 'webrtc-direct');
  const updates = replies.filter((v): v is string => typeof v === 'string')
    .map(v => JSON.parse(v)).filter(msg => msg.type === 'rtt');
  assert.deepEqual(updates.map(m => m.path), [
    { family: 'IPv4', protocol: 'UDP', lan: false },
    { family: 'IPv6', protocol: 'UDP', lan: false },
  ]);
});

test('native desktop reports target bitrate independently of RTT and expires missing probes', async t => {
  const { replies, pc } = await desktopSession(t);
  const targets = () => replies.filter((v): v is string => typeof v === 'string')
    .map(v => JSON.parse(v)).filter(m => m.type === 'targetBitrate').map(m => m.bps);
  const probe = async (kbps: number) => {
    pc.channel.receive(encodeMessage({ test_delay: { target_bitrate: kbps } }));
    await flush();
  };
  await probe(0);
  await probe(2200);
  await probe(750);
  t.mock.timers.tick(3000);
  await probe(750);
  t.mock.timers.tick(3000);
  await flush();
  assert.deepEqual(targets(), [2_200_000, 750_000]);
  t.mock.timers.tick(2000);
  await flush();
  assert.deepEqual(targets(), [2_200_000, 750_000, null]);
});

test('WebRTC shows a single RTT spike but only consecutive readings from the same source affect pacing', async t => {
  const { connected, replies, pc } = await desktopSession(t);
  const latest = () => {
    const reading = replies.filter((v): v is string => typeof v === 'string')
      .map(v => JSON.parse(v)).filter(m => m.type === 'rtt').at(-1);
    return [reading.ms, reading.pacingMs ?? reading.ms];
  };
  const poll = async (ms: number | null) => {
    connected.readTransportRtt = async () => ms;
    t.mock.timers.tick(1_000);
    await flush();
  };
  const host = async (ms: number) => {
    pc.channel.receive(encodeMessage({ test_delay: { last_delay: ms } }));
    await flush();
  };

  await poll(300);
  assert.deepEqual(latest(), [300, 0]);
  await poll(null);
  await poll(300);
  assert.deepEqual(latest(), [300, 0], 'A missing sample breaks the sequence');
  await host(300);
  assert.deepEqual(latest(), [300, 0], 'Host and transport spikes cannot confirm one another');
  await poll(300);
  assert.deepEqual(latest(), [300, 300], 'A repeated value is still a fresh measurement');
  await poll(35);
  assert.deepEqual(latest(), [300, 35], 'An isolated host spike cannot keep pacing slow');
  await host(310);
  assert.deepEqual(latest(), [310, 300]);
  await host(40);
  assert.deepEqual(latest(), [40, 40]);
  t.mock.timers.tick(5_000);
  await flush();
  assert.deepEqual(latest(), [35, 0], 'Expired samples cannot confirm a new reading');
});

test('native sessions flush pending moves before both keys and text under pressure', async t => {
  const { pc, session } = await desktopSession(t);
  const start = pc.channel.sent.length;
  pc.channel.bufferedAmount = 300 * 1024;
  session.send({ type: 'mouse', action: 'move', x: 10, y: 1 });
  session.send({ type: 'mouse', action: 'move', x: 20, y: 1 });
  session.send({ type: 'key', action: 'press', control: 'Enter' });
  session.send({ type: 'mouse', action: 'move', x: 30, y: 1 });
  session.send({ type: 'text', text: 'hello' });
  await flush();
  pc.channel.drain();
  t.mock.timers.tick(100);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(pc.channel.sent.slice(start).map(bytes => {
    const m = decodeMessage(bytes.subarray(1));
    return m.mouse_event?.x ?? m.key_event?.seq ?? 'key';
  }), [20, 'key', 30, 'hello']);
});

test('WebRTC orders the latest deferred position before scrolling and clicking under pressure', async t => {
  const { pc, session } = await desktopSession(t);
  const start = pc.channel.sent.length;
  pc.channel.bufferedAmount = 300 * 1024;
  session.send({ type: 'mouse', action: 'move', x: 50, y: 60 });
  session.send({ type: 'mouse', action: 'move', x: 90, y: 100 });
  session.send({ type: 'mouse', action: 'wheel', x: 0, y: -3 });
  for (const button of ['left', 'right']) {
    session.send({ type: 'mouse', action: 'move', x: 15, y: 25 });
    session.send({ type: 'mouse', action: 'down', button, x: 15, y: 25 });
    session.send({ type: 'mouse', action: 'up', button, x: 15, y: 25 });
  }
  await flush();
  pc.channel.drain();
  t.mock.timers.tick(100);
  // Let the whole serialized input queue drain, including the last button release.
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(pc.channel.sent.slice(start).map(bytes => {
    const event = decodeMessage(bytes.subarray(1)).mouse_event!;
    return [event.mask ?? 0, event.x ?? 0, event.y ?? 0];
  }), [
    [packMouseMask('move'), 90, 100], [packMouseMask('wheel'), 0, -3],
    ...['left', 'right'].flatMap(button => [
      [packMouseMask('move'), 15, 25],
      [packMouseMask('down', button), 15, 25],
      [packMouseMask('up', button), 15, 25],
    ]),
  ]);
});

test('WebRTC pong congestion state is cleared by periodic stats after diagnostics stop', async t => {
  const f = await desktopSession(t);
  const { connected, replies, session } = f;

  // Diagnostics pong reports a transient 300KB spike before any periodic videoStats has fired.
  Object.defineProperty(connected.stream, 'sendQueueBytes', { value: 300 * 1024, configurable: true });
  f.pc.channel.receive(encodeMessage({ test_delay: { time: 1, from_client: true } }));
  await flush();

  // Queue immediately drains and diagnostics stops sending pings.
  Object.defineProperty(connected.stream, 'sendQueueBytes', { value: 0, configurable: true });
  t.mock.timers.tick(250);
  await flush();

  const jsonReplies = replies.filter((v): v is string => typeof v === 'string').map(v => JSON.parse(v));
  assert.equal(jsonReplies.find(m => m.type === 'pong')?.gatewayVideo?.queuedBytes, 300 * 1024);
  const latestVideoStats = jsonReplies.filter(m => m.type === 'videoStats').at(-1);
  assert.deepEqual(latestVideoStats?.gatewayVideo, { queuedBytes: 0, droppedFrames: 0, recovering: false });
  session.close();
});

async function blockedFileSession(t: TestContext) {
  const f = fixture(t, { fileTransfer: true });
  await f.openSignal();
  await f.answer();
  const { channel } = f.pc;
  channel.open();
  f.identity();
  channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'file-host' } } }));
  await f.outcome;
  const conn = f.connected();
  assert.ok(conn);
  let finishWrite!: () => void;
  const write = new Promise<void>(resolve => { finishWrite = resolve; });
  const events: string[] = [];
  const session = createNativeSession(conn, selectCodecs(), data => {
    const msg = JSON.parse(String(data));
    if (msg.type === 'fileEvent') events.push(msg.action);
    if (msg.state === 'error') events.push('eof');
  }, () => events.push('closed'), undefined, undefined, false, () => write);
  t.after(() => session.close());
  session.start();
  channel.bufferedAmount = 2 * 1024 * 1024;
  session.send({ type: 'ping', seq: 1, clientTs: 1 });
  channel.receive(encodeMessage({ file_response: { block: { id: 1, data: Uint8Array.of(1) } } }));
  await flush();
  channel.receive(encodeMessage({ file_response: { done: { id: 1 } } }));
  return { f, channel, events, finishWrite };
}

test('native session drains the final file event after remote EOF with a blocked send and local write', async t => {
  const { f, channel, events, finishWrite } = await blockedFileSession(t);
  channel.close();
  f.pc.connectionState = 'failed';
  f.pc.onconnectionstatechange?.();
  await flush();
  assert.deepEqual(events, []);
  finishWrite();
  await flush();
  assert.deepEqual(events, ['done', 'eof', 'closed']);
  assert.equal(f.pc.closeCalls, 1);
});

test('peer failure drains file events and terminates even without a channel close event', async t => {
  const { f, events, finishWrite, channel } = await blockedFileSession(t);
  channel.onclose = null;
  f.pc.connectionState = 'failed';
  f.pc.onconnectionstatechange?.();
  await assert.rejects(f.connected()!.stream.sendRaw(Uint8Array.of(1)));
  assert.deepEqual(events, []);
  finishWrite();
  await flush();
  assert.deepEqual(events, ['done', 'eof', 'closed']);
  assert.equal(f.pc.closeCalls, 1);
});

test('local cancellation closes immediately despite queued file events', async t => {
  const { f, events, finishWrite } = await blockedFileSession(t);
  f.abort.abort();
  assert.equal(f.pc.closeCalls, 1);
  finishWrite();
  await flush();
  assert.equal(events.includes('done'), false);
});

test('WebRTC negotiates a file login and isolates file commands from desktop control', async t => {
  const f = fixture(t, { fileTransfer: true });
  await f.openSignal();
  assert.equal(JSON.parse(f.signal.sent[0]).fileTransfer, true);
  await f.answer();
  f.pc.channel.open();
  f.identity();
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'before-challenge' } } }));
  await flush();
  assert.equal(f.connected(), undefined);
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ peer_info: { hostname: 'metadata-only' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { error: 'No Password Access' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { error: 'No Password Access' } }));
  await flush();
  assert.equal(f.connected(), undefined);
  assert.equal(f.prompted.mock.callCount(), 1);
  t.mock.timers.tick(90_000);
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'file-host' } } }));
  await f.outcome;
  const conn = f.connected();
  assert.ok(conn?.fileTransferSession);
  assert.equal(conn.peerInfo.hostname, 'file-host');
  const handshake = f.pc.channel.sent.map(fragment => decodeMessage(fragment.subarray(1)));
  assert.equal(handshake.at(-1)?.login_request?.union, 'file_transfer');
  const replies: Record<string, unknown>[] = [];
  const session = createNativeSession(conn, selectCodecs(), event => replies.push(JSON.parse(String(event))), () => {});
  session.start();
  assert.equal(replies[0].fileTransferSession, true);
  session.send({ type: 'key', action: 'press', control: 'Return' });
  assert.equal(replies.at(-1)?.type, 'error');
  assert.equal(f.pc.channel.sent.length, handshake.length);
  const payload = Buffer.from(Uint8Array.from({ length: FILE_BLOCK_BYTES }, (_, index) => index % 253));
  const data = payload.toString('base64');
  session.send({ type: 'fileCommand', action: 'upload', id: 1, path: '/share/large.bin', size: payload.length, modified: 100 });
  await flush();
  const setup = f.pc.channel.sent.slice(handshake.length).map(fragment => decodeMessage(fragment.subarray(1)));
  assert.deepEqual(setup.map(message => message.union), ['file_action', 'file_response']);
  assert.ok(setup[0].file_action?.receive && setup[1].file_response?.digest);
  const beforeBlock = f.pc.channel.sent.length;
  f.pc.channel.bufferedAmount = 2 * 1024 * 1024;
  session.send({ type: 'fileCommand', action: 'block', id: 1, offset: 0, data: new Uint8Array(payload) });
  await flush();
  assert.equal(f.pc.channel.sent.length, beforeBlock);
  assert.ok(!replies.some(reply => reply.action === 'ack'));
  for (let i = 0; i < 3; i++) {
    f.pc.channel.bufferedAmount -= 1024;
    t.mock.timers.tick(3000);
    await flush();
    assert.equal(f.pc.channel.readyState, 'open');
    assert.equal(f.pc.channel.sent.length, beforeBlock);
  }
  f.pc.channel.drain(0);
  await flush();
  const fragments = f.pc.channel.sent.slice(beforeBlock);
  assert.deepEqual(fragments.map(fragment => fragment[0]), [1, 1, 0]);
  assert.ok(fragments.every(fragment => fragment.length <= FRAGMENT_PAYLOAD + 1));
  const block = decodeMessage(Buffer.concat(fragments.map(fragment => fragment.subarray(1)))).file_response?.block;
  assert.deepEqual(Buffer.from(block!.data!), payload);
  assert.deepEqual(replies.at(-1), { type: 'fileEvent', action: 'ack', id: 1, offset: payload.length });

  // Feed the same native file response back one real SCTP-sized fragment at a time.
  for (const fragment of fragments) f.pc.channel.onmessage?.({ data: new Uint8Array(fragment).buffer });
  await flush();
  assert.deepEqual(replies.at(-1), { type: 'fileEvent', action: 'block', id: 1, fileNum: 0, data });
  const beforeEnd = f.pc.channel.sent.length;
  session.send({ type: 'fileCommand', action: 'finish', id: 1 });
  await flush();
  const end = f.pc.channel.sent.slice(beforeEnd).map(fragment => decodeMessage(fragment.subarray(1)));
  assert.deepEqual(end.map(message => message.file_response?.union), ['block', 'done']);
  f.pc.channel.receive(encodeMessage({ file_response: { done: { id: 1, file_num: 0 } } }));
  await flush();
  assert.equal(replies.at(-1)?.action, 'done');
  f.pc.channel.receive(encodeMessage({ misc: { permission_info: { permission: 4 } } }));
  await flush();
  assert.equal(replies.at(-1)?.state, 'error');
  assert.equal(f.pc.channel.readyState, 'closed');
});

test('WebRTC file sessions require host approval after a passwordless login request', async t => {
  const f = fixture(t, { fileTransfer: true, password: '' });
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ peer_info: { hostname: 'not-an-approval' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { error: 'No Password Access' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { error: 'Permission denied' } }));
  await f.outcome;
  const login = decodeMessage(f.pc.channel.sent.at(-1)!.subarray(1)).login_request;
  assert.equal(login?.union, 'file_transfer');
  assert.equal(login?.password?.length ?? 0, 0);
  assert.equal(f.connected(), undefined);
  assert.match(errorText(f), /Permission denied/);
  assert.equal(f.prompted.mock.callCount(), 1);
});

test('createDisconnectGraceMonitor fails after grace period, cancels on recovery, and cleans up on close', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pc: { connectionState: RTCPeerConnectionState; iceConnectionState: RTCIceConnectionState } = {
    connectionState: 'connected',
    iceConnectionState: 'connected',
  };
  let fails = 0;
  const monitor = createDisconnectGraceMonitor(pc, () => { fails++; });

  // Stays connected: no timer, no failure.
  monitor.check();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS * 2);
  assert.equal(fails, 0);

  // Brief disconnected -> connected cancels the grace timer cleanly.
  pc.connectionState = 'disconnected';
  monitor.check();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS - 1);
  assert.equal(fails, 0);
  pc.connectionState = 'connected';
  monitor.check();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS);
  assert.equal(fails, 0);

  // ICE disconnected -> completed also cancels the grace timer.
  pc.iceConnectionState = 'disconnected';
  monitor.check();
  t.mock.timers.tick(500);
  pc.iceConnectionState = 'completed';
  monitor.check();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS);
  assert.equal(fails, 0);

  // Remaining stuck in connecting after disconnected must still fail when grace expires.
  pc.connectionState = 'disconnected';
  monitor.check();
  t.mock.timers.tick(1000);
  pc.connectionState = 'connecting';
  monitor.check();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS - 1000);
  assert.equal(fails, 1);

  // Transitioning to failed during disconnected fails immediately without waiting for the timer.
  pc.connectionState = 'disconnected';
  monitor.check();
  pc.iceConnectionState = 'failed';
  monitor.check();
  assert.equal(fails, 2);
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS);
  assert.equal(fails, 2);

  // Closing the monitor cancels any pending timer with zero late callback.
  pc.iceConnectionState = 'disconnected';
  pc.connectionState = 'connected';
  monitor.check();
  monitor.close();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS * 2);
  assert.equal(fails, 2);
});

test('createDisconnectGraceMonitor handles ice-only recovery and ignores closed peers', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pc: { connectionState: RTCPeerConnectionState; iceConnectionState: RTCIceConnectionState } = {
    connectionState: 'new',
    iceConnectionState: 'disconnected',
  };
  let fails = 0;
  const monitor = createDisconnectGraceMonitor(pc, () => { fails++; });

  monitor.check();
  pc.iceConnectionState = 'connected';
  monitor.check();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS);
  assert.equal(fails, 0);

  // Closing externally suppresses late failure.
  pc.iceConnectionState = 'disconnected';
  monitor.check();
  pc.connectionState = 'closed';
  monitor.check();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS);
  assert.equal(fails, 0);

  // Re-arming after keeping one side disconnected waits until both sides recover.
  pc.connectionState = 'disconnected';
  pc.iceConnectionState = 'disconnected';
  monitor.check();
  pc.connectionState = 'connected';
  monitor.check();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS);
  assert.equal(fails, 1);
});

test('peer failure releases a pending reader even when the channel stalls in closing', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  f.pc.channel.readyState = 'closing';
  f.pc.connectionState = 'failed';
  f.pc.onconnectionstatechange?.();
  await flush();
  assert.match(errorText(f), /WebRTC connection failed/);
  assert.equal(f.pc.closeCalls, 1);
});

test('connectWebRtc fails after remaining disconnected past grace period', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  f.pc.iceConnectionState = 'disconnected';
  f.pc.oniceconnectionstatechange?.();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS - 1);
  await flush();
  assert.equal(f.failure(), undefined);
  t.mock.timers.tick(1);
  await f.outcome;
  assert.match(errorText(f), /WebRTC connection failed/);
  assert.equal(f.pc.closeCalls, 1);
});

test('connectWebRtc survives transient disconnected state that recovers before grace expires', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.connectionState = 'disconnected';
  f.pc.onconnectionstatechange?.();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS - 500);
  f.pc.connectionState = 'connected';
  f.pc.onconnectionstatechange?.();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS);
  await flush();
  assert.equal(f.failure(), undefined);
  assert.equal(f.pc.closeCalls, 0);
  f.pc.channel.open();
  f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'recovered-peer' } } }));
  await f.outcome;
  assert.equal(f.connected()?.peerInfo.hostname, 'recovered-peer');
});

test('connectWebRtc fails a settled streaming session after remaining disconnected past grace period', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'live-peer' } } }));
  await f.outcome;
  const connected = f.connected();
  assert.ok(connected);
  let closed = 0;
  const events: Array<{ type: string; state?: string; code?: string; stage?: string }> = [];
  const session = createNativeSession(connected, selectCodecs(), value => {
    if (typeof value === 'string') events.push(JSON.parse(value));
  }, () => { closed++; });
  session.start();
  await flush();
  assert.equal(f.pc.closeCalls, 0);
  assert.equal(events.some(e => e.type === 'status' && e.state === 'live'), true);

  f.pc.connectionState = 'disconnected';
  f.pc.onconnectionstatechange?.();
  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS - 1);
  await flush();
  assert.equal(closed, 0);
  assert.equal(f.pc.closeCalls, 0);

  t.mock.timers.tick(1);
  await flush();
  const failure = events.at(-1);
  assert.equal(failure?.type, 'status');
  assert.equal(failure?.state, 'error');
  assert.equal(failure?.code, 'WEBRTC_FAILED');
  assert.equal(failure?.stage, 'session');
  assert.equal(closed, 1);
  assert.equal(f.pc.closeCalls, 1);
});

test('connectWebRtc cancels pending disconnected grace timer on stream.close', async t => {
  const f = fixture(t);
  await f.openSignal();
  await f.answer();
  f.pc.channel.open();
  f.identity();
  f.pc.channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
  f.pc.channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'closing-peer' } } }));
  await f.outcome;
  const connected = f.connected();
  assert.ok(connected);

  f.pc.iceConnectionState = 'disconnected';
  f.pc.oniceconnectionstatechange?.();
  t.mock.timers.tick(500);
  connected.stream.close();
  assert.equal(f.pc.closeCalls, 1);

  t.mock.timers.tick(WEBRTC_DISCONNECTED_GRACE_MS * 2);
  await flush();
  assert.equal(f.pc.closeCalls, 1);
});

test('signaling readiness and local ICE gathering do not change the 12-second dial deadline', async t => {
  const f = fixture(t);
  await f.openSignal();
  f.signal.message({ type: 'ready' });
  f.pc.iceGatheringState = 'complete';
  await flush();
  t.mock.timers.tick(11_999);
  await flush();
  assert.equal(f.failure(), undefined);
  t.mock.timers.tick(1);
  await f.outcome;
  assert.match(errorText(f), /connection timed out \[stage=waiting answer;/);
  assert.equal(mayFallbackFromWebRtc(f.failure()), true);
});

for (const early of [true, false]) {
  test(`WebRTC answers a host delay probe once ${early ? 'before' : 'after'} LoginResponse`, async t => {
    const f = fixture(t);
    await f.openSignal(); await f.answer();
    f.pc.channel.open(); f.identity();
    const channel = f.pc.channel;
    // A new RustDesk host can send an empty TestDelay on its first timer tick.
    const probe = encodeMessage({ test_delay: {} });
    channel.receive(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
    await flush();
    if (early) {
      channel.receive(encodeMessage({ test_delay: { from_client: true, time: 1 } }));
      channel.receive(probe);
    }
    channel.receive(encodeMessage({ login_response: { peer_info: { hostname: 'desktop' } } }));
    await f.outcome;
    const connected = f.connected(); assert.ok(connected);
    const session = createNativeSession(connected, selectCodecs(), () => {}, () => {});
    t.after(() => session.close());
    session.start();
    if (!early) channel.receive(probe);
    await flush();
    const sent = channel.sent.map(p => decodeMessage(p.subarray(1)));
    assert.equal(sent.filter(m => m.login_request).length, 1);
    assert.equal(sent.filter(m => m.test_delay && !m.test_delay.from_client).length, 1);
    assert.ok(!sent.some(m => m.test_delay?.from_client && Number(m.test_delay.time) === 1));
  });
}
