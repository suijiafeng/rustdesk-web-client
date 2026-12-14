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

function fixture(t: TestContext, direct: boolean) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const abort = new AbortController();
  const channel = {
    readyState: 'connecting', bufferedAmount: 0, onopen() {}, onmessage(_event: { data: ArrayBuffer }) {},
    send() {}, close() { this.readyState = 'closed'; },
  };
  let offerError: Error | undefined;
  class Peer {
    createDataChannel() { return channel; }
    async createOffer() {
      if (offerError) throw offerError;
      return { type: 'offer', sdp };
    }
    async setLocalDescription() {}
    async setRemoteDescription() {
      channel.readyState = 'open';
      channel.onopen();
    }
    close() {}
  }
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
  const outcome = connect('wss://example.test/ws', request, abort.signal).then(
    () => assert.fail('Unexpected login'), (reason: Error) => reason,
  );
  t.after(() => abort.abort());
  return {
    abort,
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
    await f.check('UNKNOWN', 'signaling', false);
  });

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

  test(`${route} signaling cannot fall back when the total deadline expires inside identity verification`, async t => {
    const f = fixture(t, direct);
    await f.open();
    t.mock.timers.tick(8_000);
    await f.answer();
    t.mock.timers.tick(4_000);
    await f.check('TIMEOUT', 'identity', false);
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
}
