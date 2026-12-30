import { zstdCompressSync } from 'node:zlib';
import { CursorShapes } from '../../shared/cursor.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import {
  FragmentReader, FRAGMENT_PAYLOAD, MAX_ENDPOINT_LENGTH, decodeEndpoint, encodeEndpoint, sdpFingerprint, validateCandidate,
} from '../../shared/webrtc.ts';
import { IdPkProto, decodeRendezvous, encodeRendezvous } from '../../shared/protos.ts';
import { monitorWebRtcTransport, readWebRtcRoute, readWebRtcTransportRtt } from './webrtc/connect.ts';
import { verifiedPeerKey, verifyFingerprint } from './webrtc/handshake.ts';
import { DataChannelStream, SEND_HIGH_WATER_BYTES, SEND_LOW_WATER_BYTES } from './webrtc/stream.ts';

const fingerprint = 'sha-256 ' + Array(32).fill('A1').join(':');
const sdp = `v=0\r\na=fingerprint:${fingerprint}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:private-address\r\n`;

test('native WebRTC endpoints and field numbers survive signaling without leaking candidates into the offer', () => {
  const offer = encodeEndpoint({ type: 'offer', sdp });
  const decoded = decodeEndpoint(offer, 'offer');
  assert.equal(sdpFingerprint(decoded.sdp), fingerprint);
  assert.ok(!decoded.sdp.includes('candidate:'));
  assert.throws(() => decodeEndpoint(offer, 'answer'));
  const wire = encodeRendezvous({ punch_hole_request: { webrtc_sdp_offer: 'x' } });
  // RendezvousMessage.punch_hole_request = 8; PunchHoleRequest.webrtc_sdp_offer = 12.
  assert.deepEqual([...wire], [0x42, 3, 0x62, 1, 0x78]);
  assert.equal(decodeRendezvous(Uint8Array.from([0xea, 1, 3, 0x22, 1, 0x78])).ice_candidate?.candidate, 'x');
});

test('WebRTC endpoints validate encoded and normalized descriptions without exposing parse errors', () => {
  const endpoint = (value: unknown) => 'webrtc://' + Buffer.from(JSON.stringify(value)).toString('base64');
  for (const invalid of [
    null, [], { type: 'offer', sdp: [sdp] }, { type: 'offer', sdp, ice_policy: {} },
    { type: 'offer', sdp: sdp + '\u0000' }, { type: 'offer', sdp: sdp.replace('m=application', 'a=m=application') },
  ]) {
    assert.throws(() => decodeEndpoint(endpoint(invalid), 'offer'), /Invalid WebRTC session description/);
  }
  const valid = endpoint({ type: 'offer', sdp });
  assert.throws(() => decodeEndpoint(valid + '!', 'offer'), /Invalid WebRTC endpoint/);
  assert.throws(() => decodeEndpoint('webrtc://' + Buffer.from('private-value').toString('base64'), 'offer'),
    { message: 'Invalid WebRTC session description' });
  const oversized = sdp + 'a=info:' + 'x'.repeat(MAX_ENDPOINT_LENGTH * 3 / 4);
  assert.throws(() => encodeEndpoint({ type: 'offer', sdp: oversized }), /Invalid WebRTC endpoint/);
});

test('ICE candidates allow nullable browser fields and reject invalid types, lengths and line breaks', () => {
  for (const value of [
    { candidate: '', sdpMid: null, sdpMLineIndex: null, usernameFragment: null },
    { candidate: 'candidate:local', sdpMid: '0', sdpMLineIndex: 65535, usernameFragment: 'a'.repeat(256) },
  ]) {
    assert.deepEqual(JSON.parse(validateCandidate(JSON.stringify(value))), value);
  }
  for (const fields of [
    { candidate: 0 }, { candidate: 'x'.repeat(4097) }, { candidate: 'candidate:local\r\n' },
    { sdpMid: 'x'.repeat(257) }, { sdpMid: '\u0000' }, { usernameFragment: [] },
    { usernameFragment: 'x'.repeat(257) }, { usernameFragment: 'abc\u2028def' },
    { sdpMLineIndex: -1 }, { sdpMLineIndex: 0.5 }, { sdpMLineIndex: '1' }, { sdpMLineIndex: 65536 },
  ]) {
    assert.throws(() => validateCandidate(JSON.stringify({ candidate: 'candidate:local', ...fields })), /Invalid ICE candidate/);
  }
  assert.throws(() => validateCandidate('private-value'), { message: 'Invalid ICE candidate' });
});

test('large native video messages reassemble, while malformed or oversized fragments are rejected', () => {
  const reader = new FragmentReader();
  const fragment = new Uint8Array(FRAGMENT_PAYLOAD + 1).fill(7);
  fragment[0] = 1;
  assert.equal(reader.push(fragment), null);
  const result = reader.push(Uint8Array.from([0, 8, 9]));
  assert.equal(result?.length, FRAGMENT_PAYLOAD + 2);
  assert.deepEqual([...result!.slice(-2)], [8, 9]);
  assert.deepEqual([...reader.push(Uint8Array.from([0, 3]))!], [3]);
  assert.throws(() => reader.push(Uint8Array.from([2, 3])));
  const bounded = new FragmentReader();
  bounded.limit = 2;
  assert.throws(() => bounded.push(Uint8Array.from([0, 1, 2, 3])));
});

test('a signed identity must bind both the requested device and the DTLS certificate before login', () => {
  const root = nacl.sign.keyPair();
  const peer = nacl.sign.keyPair();
  const encryption = nacl.box.keyPair();
  const encode = (id: string, pk: Uint8Array, dtls_fingerprint = '') =>
    IdPkProto.encode(IdPkProto.create({ id, pk, dtls_fingerprint })).finish();
  const signed = nacl.sign(encode('123456789', peer.publicKey), root.secretKey);
  const trusted = verifiedPeerKey(Buffer.from(signed).toString('base64'), Buffer.from(root.publicKey).toString('base64'), '123456789');
  const identity = nacl.sign(encode('123456789', encryption.publicKey, fingerprint), peer.secretKey);
  assert.deepEqual(verifyFingerprint(identity, trusted, '123456789', fingerprint), encryption.publicKey);
  assert.throws(() => verifyFingerprint(identity, trusted, '987654321', fingerprint));
  assert.throws(() => verifyFingerprint(identity, trusted, '123456789', fingerprint.replace(/A1/g, 'B2')));
  identity[0] ^= 1;
  assert.throws(() => verifyFingerprint(identity, trusted, '123456789', fingerprint));
});

test('browser cursor decoding preserves native Zstandard RGBA pixels', () => {
  const pixels = Buffer.from([255, 0, 0, 255, 0, 255, 0, 255]);
  const shape = new CursorShapes().decode({ id: '1', width: 2, height: 1, hotx: 1, colors: zstdCompressSync(pixels) });
  assert.equal(shape?.rgba, pixels.toString('base64'));
  assert.equal(shape?.hotX, 1);
});

test('WebRTC prefers the selected candidate pair and recognizes TURN on either side', async () => {
  for (const [local, remote, expected] of [
    ['host', 'srflx', 'webrtc-direct'],
    ['relay', 'host', 'webrtc-relay'],
    ['host', 'relay', 'webrtc-relay'],
    ['host', undefined, 'webrtc'],
  ]) {
    const reports = new Map<string, unknown>([
      ['transport', { type: 'transport', selectedCandidatePairId: 'selected' }],
      ['selected', { type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote' }],
      ['other', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'turn' }],
      ['local', { candidateType: local }],
      ['remote', { candidateType: remote }],
      ['turn', { candidateType: 'relay' }],
    ]);
    assert.equal(await readWebRtcRoute({ getStats: async () => reports as unknown as RTCStatsReport }), expected);
  }
});

test('WebRTC accepts a nominated pair when transport selection is absent', async () => {
  const reports = new Map<string, unknown>([
    ['pair', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'local', remoteCandidateId: 'remote' }],
    ['local', { candidateType: 'host' }],
    ['remote', { candidateType: 'prflx' }],
  ]);
  assert.equal(await readWebRtcRoute({ getStats: async () => reports as unknown as RTCStatsReport }), 'webrtc-direct');
});

test('WebRTC leaves a stale or ambiguous ICE pair unconfirmed', async () => {
  const pair = { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'a', remoteCandidateId: 'b' };
  const reports = new Map<string, unknown>([
    ['transport', { type: 'transport', selectedCandidatePairId: 'missing' }],
    ['previous', pair], ['a', { candidateType: 'host' }], ['b', { candidateType: 'host' }],
  ]);
  const pc = { getStats: async () => reports as unknown as RTCStatsReport };
  assert.equal(await readWebRtcRoute(pc), 'webrtc');
  reports.delete('transport');
  reports.set('next', { ...pair, remoteCandidateId: 'turn' });
  reports.set('turn', { candidateType: 'relay' });
  assert.equal(await readWebRtcRoute(pc), 'webrtc');
});

test('unavailable WebRTC statistics leave the authenticated route unknown', async () => {
  assert.equal(await readWebRtcRoute({ getStats: async () => { throw new Error('unavailable'); } }), 'webrtc');
  assert.equal(await readWebRtcRoute({ getStats: () => new Promise(() => {}) }, 5), 'webrtc');
});

test('WebRTC transport RTT reads currentRoundTripTime from the active candidate pair', async () => {
  const reports = new Map<string, unknown>([
    ['transport', { type: 'transport', selectedCandidatePairId: 'selected' }],
    ['selected', { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: 0.1426 }],
    ['other', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: 0.02 }],
  ]);
  assert.equal(await readWebRtcTransportRtt({ getStats: async () => reports as unknown as RTCStatsReport }), 143);
  assert.equal(await readWebRtcTransportRtt({ getStats: async () => new Map() as unknown as RTCStatsReport }), null);
  assert.equal(await readWebRtcTransportRtt({ getStats: async () => { throw new Error('nope'); } }), null);
  assert.equal(await readWebRtcTransportRtt({ getStats: () => new Promise(() => {}) }, 5), null);
});

test('direct-only file sessions can detect a relay switch without enabling stats polling', t => {
  const iceTransport = Object.assign(new EventTarget(), {
    getSelectedCandidatePair: t.mock.fn(() => ({ local: { type: 'relay' }, remote: { type: 'host' } })),
  });
  const fail = t.mock.fn();
  const pc = { sctp: { transport: { iceTransport } } } as unknown as RTCPeerConnection;
  const monitor = monitorWebRtcTransport(pc, true, fail);
  iceTransport.dispatchEvent(new Event('selectedcandidatepairchange'));
  assert.equal(fail.mock.callCount(), 1);
  monitor.close();
  iceTransport.dispatchEvent(new Event('selectedcandidatepairchange'));
  assert.equal(iceTransport.getSelectedCandidatePair.mock.callCount(), 1);
});

test('DataChannelStream resumes immediately on bufferedamountlow and aborts drain on close', async () => {
  const sent: Uint8Array[] = [];
  const channel = {
    readyState: 'open' as RTCDataChannelState,
    binaryType: 'blob',
    bufferedAmount: SEND_HIGH_WATER_BYTES + 1,
    bufferedAmountLowThreshold: 0,
    onbufferedamountlow: null as (() => void) | null,
    onmessage: null as ((event: { data: ArrayBuffer }) => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    send(bytes: Uint8Array) { sent.push(bytes); },
    close() { this.readyState = 'closed'; this.onclose?.(); },
  };
  const stream = new DataChannelStream(channel as unknown as RTCDataChannel);
  assert.equal(channel.bufferedAmountLowThreshold, SEND_LOW_WATER_BYTES);

  const pendingSend = stream.sendRaw(Uint8Array.from([1, 2, 3]));
  await Promise.resolve();
  assert.equal(sent.length, 0, 'send must pause above high-water mark');

  channel.bufferedAmount = 0;
  channel.onbufferedamountlow?.();
  await pendingSend;
  assert.equal(sent.length, 1, 'send must resume immediately upon bufferedamountlow');

  channel.bufferedAmount = SEND_HIGH_WATER_BYTES + 1;
  const abortedSend = stream.sendRaw(Uint8Array.from([4, 5, 6]));
  await Promise.resolve();
  stream.close();
  await assert.rejects(abortedSend, /closed/);
});

test('DataChannelStream rechecks buffer at the 5s deadline so recovery at 4.8s to 900KB does not false-timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const makeStream = () => {
    const sent: Uint8Array[] = [];
    const channel = {
      readyState: 'open' as RTCDataChannelState,
      binaryType: 'arraybuffer',
      bufferedAmount: SEND_HIGH_WATER_BYTES + 200 * 1024,
      bufferedAmountLowThreshold: 0,
      onbufferedamountlow: null as (() => void) | null,
      onmessage: null as ((event: { data: ArrayBuffer }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      send(bytes: Uint8Array) { sent.push(bytes); },
      close() { this.readyState = 'closed'; this.onclose?.(); },
    };
    return { channel, sent, stream: new DataChannelStream(channel as unknown as RTCDataChannel) };
  };

  // Recovery at 4.8s to 900KB (between 256KB low threshold and 1MB high watermark) must succeed at 5s deadline.
  const recovered = makeStream();
  const sendOk = recovered.stream.sendRaw(Uint8Array.from([1, 2, 3]));
  await Promise.resolve();
  t.mock.timers.tick(4800);
  recovered.channel.bufferedAmount = 900 * 1024;
  t.mock.timers.tick(200);
  await sendOk;
  assert.equal(recovered.sent.length, 1);
  assert.equal(recovered.channel.readyState, 'open');

  const file = makeStream();
  file.stream.trackFileProgress = true;
  const blocked = file.stream.sendRaw(new Uint8Array(1));
  await Promise.resolve();
  file.channel.bufferedAmount -= 1024;
  t.mock.timers.tick(4000);
  t.mock.timers.tick(4999);
  await Promise.resolve();
  assert.equal(file.channel.readyState, 'open');
  t.mock.timers.tick(1);
  await assert.rejects(blocked, /timed out/i);
  assert.equal(file.channel.readyState, 'closed');

  // Persistent backlog >1MB through 5s must still time out and close cleanly.
  const stuck = makeStream();
  const sendTimeout = stuck.stream.sendRaw(Uint8Array.from([4, 5, 6]));
  await Promise.resolve();
  t.mock.timers.tick(5000);
  await assert.rejects(sendTimeout, /timed out/i);
  assert.equal(stuck.channel.readyState, 'closed');
});

test('DataChannelStream allows larger inbound bursts for file sessions while keeping desktop sessions capped at 256 frames', async () => {
  const make = (fileSession: boolean) => {
    const channel = {
      readyState: 'open' as RTCDataChannelState,
      binaryType: 'arraybuffer',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      onbufferedamountlow: null as (() => void) | null,
      onmessage: null as ((event: { data: ArrayBuffer }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      send() {},
      close() { this.readyState = 'closed'; this.onclose?.(); },
    };
    const stream = new DataChannelStream(channel as unknown as RTCDataChannel);
    stream.trackFileProgress = fileSession;
    return { channel, stream };
  };

  const frame = () => Uint8Array.from([0, 42]).buffer;

  const desktop = make(false);
  for (let i = 0; i < 256; i++) desktop.channel.onmessage?.({ data: frame() });
  assert.equal(desktop.channel.readyState, 'open');
  desktop.channel.onmessage?.({ data: frame() });
  assert.equal(desktop.channel.readyState, 'closed');
  await assert.rejects(desktop.stream.next(), /receive queue is full/i);

  const file = make(true);
  for (let i = 0; i < 512; i++) file.channel.onmessage?.({ data: frame() });
  assert.equal(file.channel.readyState, 'open');
  assert.equal(file.stream.receivePeak.frames, 512);
  for (let i = 0; i < 512; i++) file.channel.onmessage?.({ data: frame() });
  assert.equal(file.channel.readyState, 'open');
  file.channel.onmessage?.({ data: frame() });
  assert.equal(file.channel.readyState, 'closed');
  await assert.rejects(file.stream.next(), /receive queue is full/i);
});

test('DataChannelStream preserves queued messages on remote close until drained', async () => {
  const channel = {
    readyState: 'open' as RTCDataChannelState,
    binaryType: 'arraybuffer',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    onbufferedamountlow: null as (() => void) | null,
    onmessage: null as ((event: { data: ArrayBuffer }) => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    send() {},
    close() { this.readyState = 'closed'; this.onclose?.(); },
  };
  const stream = new DataChannelStream(channel as unknown as RTCDataChannel);
  channel.onmessage?.({ data: Uint8Array.of(0, 10, 20).buffer });
  channel.onmessage?.({ data: Uint8Array.of(0, 30, 40).buffer });
  channel.readyState = 'closed';
  channel.onclose?.();
  assert.deepEqual(await stream.next(), Uint8Array.of(10, 20));
  assert.deepEqual(await stream.next(), Uint8Array.of(30, 40));
  assert.equal(await stream.next(), null);
});

test('DataChannelStream preserves queued messages when remote closes with an in-flight sendRaw or subsequent fail()', async () => {
  const channel = {
    readyState: 'open' as RTCDataChannelState,
    binaryType: 'arraybuffer',
    bufferedAmount: 2 * 1024 * 1024,
    bufferedAmountLowThreshold: 0,
    onbufferedamountlow: null as (() => void) | null,
    onmessage: null as ((event: { data: ArrayBuffer }) => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    send() {},
    close() { this.readyState = 'closed'; this.onclose?.(); },
  };
  const stream = new DataChannelStream(channel as unknown as RTCDataChannel);
  // Start a sendRaw that waits on backpressure drain.
  const sendPromise = stream.sendRaw(Uint8Array.of(1, 2, 3));
  // Remote sends its final messages and immediately closes the channel.
  channel.onmessage?.({ data: Uint8Array.of(0, 55, 66).buffer });
  channel.readyState = 'closed';
  channel.onclose?.();
  await assert.rejects(sendPromise, /closed/i);
  // A follow-up fail() after remote close must not clear queued messages or overwrite state.
  stream.fail(new Error('peer connection closed'));
  assert.deepEqual(await stream.next(), Uint8Array.of(55, 66));
  assert.equal(await stream.next(), null);
});

test('DataChannelStream preserves queued messages when closing during sendRaw or onerror', async () => {
  const closingChannel = {
    readyState: 'open' as RTCDataChannelState,
    binaryType: 'arraybuffer',
    bufferedAmount: 2 * 1024 * 1024,
    bufferedAmountLowThreshold: 0,
    onbufferedamountlow: null as (() => void) | null,
    onmessage: null as ((event: { data: ArrayBuffer }) => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    send() {},
    close() { this.readyState = 'closed'; this.onclose?.(); },
  };
  const closingStream = new DataChannelStream(closingChannel as unknown as RTCDataChannel);
  const inFlight = closingStream.sendRaw(Uint8Array.of(1, 2));
  await Promise.resolve();
  closingChannel.onmessage?.({ data: Uint8Array.of(0, 77, 88).buffer });
  closingChannel.readyState = 'closing';
  closingChannel.onbufferedamountlow?.();
  await assert.rejects(inFlight, /closed/i);
  assert.deepEqual(await closingStream.next(), Uint8Array.of(77, 88));
  closingChannel.readyState = 'closed';
  closingChannel.onclose?.();
  assert.equal(await closingStream.next(), null);

  const errChannel = {
    readyState: 'open' as RTCDataChannelState,
    binaryType: 'arraybuffer',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    onbufferedamountlow: null as (() => void) | null,
    onmessage: null as ((event: { data: ArrayBuffer }) => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    send() {},
    close() { this.readyState = 'closed'; this.onclose?.(); },
  };
  const errStream = new DataChannelStream(errChannel as unknown as RTCDataChannel);
  errChannel.onmessage?.({ data: Uint8Array.of(0, 91, 92).buffer });
  errChannel.onerror?.();
  assert.deepEqual(await errStream.next(), Uint8Array.of(91, 92));
  await assert.rejects(errStream.next(), /failed/i);
});
