// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeFrame, HEADER_LEN } from './protocol.ts';
import { GatewayMediaFramer, MEDIA_CHUNK_HEADER_LEN, MEDIA_CHUNK_PAYLOAD_BYTES } from '../../shared/gatewayMedia.ts';
import { canUpgradeGatewayMedia, GatewayMediaUpgrade, GatewayVideoSwitch } from './gatewayMediaRtc.ts';

test('only automatic sessions without forced relay allow a gateway media offer', () => {
  assert.equal(canUpgradeGatewayMedia('auto', false), true);
  assert.equal(canUpgradeGatewayMedia('auto', true), false);
  for (const mode of ['off', 'turn', 'direct'] as const) {
    assert.equal(canUpgradeGatewayMedia(mode, false), false);
  }
});

test('video switches once at the RTC marker or an earlier key and requires a fresh WS key on fallback', () => {
  for (const earlyKey of [false, true]) {
    const changes: string[] = [];
    const video = new GatewayVideoSwitch(source => changes.push(source));
    assert.ok(video.accept('ws', true));
    assert.ok(!video.accept('webrtc', false));
    if (earlyKey) assert.ok(video.accept('webrtc', true));
    else video.select('webrtc');
    assert.ok(!video.accept('ws', true));
    assert.ok(!video.accept('ws', false));
    if (earlyKey) video.select('webrtc');
    else {
      assert.ok(!video.accept('webrtc', false));
      assert.ok(video.accept('webrtc', true));
    }
    assert.ok(video.accept('webrtc', false));
    video.select('ws');
    assert.ok(!video.accept('ws', false));
    assert.ok(!video.accept('webrtc', true));
    assert.ok(video.accept('ws', true));
    assert.ok(video.accept('ws', false));
    assert.deepEqual(changes, ['webrtc', 'ws']);
  }
});

class FakeDataChannel {
  binaryType: BinaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly label: string, readonly init?: RTCDataChannelInit) {}
  open() { this.onopen?.(); }
  deliver(bytes: Uint8Array) {
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    this.onmessage?.({ data: copy } as MessageEvent);
  }
  close() { this.onclose?.(); }
}

class FakePeerConnection {
  connectionState: RTCPeerConnectionState = 'new';
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  readonly channels = new Map<string, FakeDataChannel>();
  readonly addedCandidates: RTCIceCandidateInit[] = [];
  remoteSdp = '';
  closed = false;

  createDataChannel(label: string, init?: RTCDataChannelInit) {
    const dc = new FakeDataChannel(label, init);
    this.channels.set(label, dc);
    return dc as unknown as RTCDataChannel;
  }
  async createOffer() { return { type: 'offer' as const, sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n' }; }
  async setLocalDescription() {}
  async setRemoteDescription(desc: RTCSessionDescriptionInit) { this.remoteSdp = desc.sdp ?? ''; }
  async addIceCandidate(cand: RTCIceCandidateInit) { this.addedCandidates.push(cand); }
  close() { this.closed = true; this.connectionState = 'closed'; }
}

test('GatewayMediaUpgrade negotiates 3 channels, reassembles video, requests refresh on gap, and falls back quietly', async () => {
  let pc!: FakePeerConnection;
  const signals: unknown[] = [];
  const mediaFrames: Uint8Array[] = [];
  let gaps = 0;

  const upgrade = new GatewayMediaUpgrade({
    sendSignal: payload => signals.push(payload),
    onMediaFrame: buf => mediaFrames.push(new Uint8Array(buf)),
    onGapDetected: () => { gaps++; },
    createPeerConnection: () => {
      pc = new FakePeerConnection();
      return pc as unknown as RTCPeerConnection;
    },
  });

  await upgrade.start();
  assert.equal(signals.length, 1);
  assert.equal((signals[0] as { type: string }).type, 'mediaOffer');
  assert.equal(pc.channels.get('video-key')?.init?.ordered, true);
  assert.equal(pc.channels.get('video-delta')?.init?.maxPacketLifeTime, 200);
  assert.equal(pc.channels.get('audio')?.init?.maxRetransmits, 0);
  assert.equal(pc.channels.get('audio')?.init?.ordered, true);

  // Queue ICE candidate before answer arrives, then apply answer.
  await upgrade.handleIce('candidate:1 1 UDP 1 127.0.0.1 9999 typ host', '0');
  assert.equal(pc.addedCandidates.length, 0);
  await upgrade.handleAnswer('v=0\r\nanswer');
  assert.equal(pc.remoteSdp, 'v=0\r\nanswer');
  assert.equal(pc.addedCandidates.length, 1);

  pc.channels.get('video-key')!.open();
  pc.channels.get('video-delta')!.open();
  assert.equal(upgrade.isActive, true);

  const framer = new GatewayMediaFramer();
  const keyFrame = new Uint8Array(MEDIA_CHUNK_PAYLOAD_BYTES + 64).fill(0xab);
  const deltaLost = new Uint8Array(100).fill(0xcd);
  const deltaAfterGap = new Uint8Array(100).fill(0xef);
  const audioFrame = Uint8Array.from([1, 2, 3, 4]);

  for (const chunk of framer.fragmentVideo(keyFrame, true)) {
    pc.channels.get('video-key')!.deliver(chunk);
  }
  // Skip deltaLost to simulate UDP expiration, then deliver deltaAfterGap.
  framer.fragmentVideo(deltaLost, false);
  for (const chunk of framer.fragmentVideo(deltaAfterGap, false)) {
    pc.channels.get('video-delta')!.deliver(chunk);
  }
  pc.channels.get('audio')!.deliver(audioFrame);

  assert.equal(mediaFrames.length, 2); // keyFrame + audioFrame (broken-GOP deltaAfterGap dropped)
  assert.deepEqual(mediaFrames[0], keyFrame);
  assert.deepEqual(mediaFrames[1], audioFrame);
  assert.equal(gaps, 1);

  // Mid-session channel drop closes peer silently and notifies gateway for instant WS fallback.
  pc.channels.get('video-delta')!.close();
  assert.equal(upgrade.isActive, false);
  assert.equal(pc.closed, true);
  assert.deepEqual(signals.at(-1), { type: 'mediaFallback', reason: 'channel-closed' });
});

test('an RTC packet retains its framing offset and transfers its own backing store to the decoder', async t => {
  const pc = new FakePeerConnection();
  const frames: Uint8Array[] = [];
  const upgrade = new GatewayMediaUpgrade({
    sendSignal() {}, onMediaFrame: frame => frames.push(frame), onGapDetected() {},
    createPeerConnection: () => pc as unknown as RTCPeerConnection,
  });
  t.after(() => upgrade.close());
  await upgrade.start();
  const key = pc.channels.get('video-key')!;
  key.open();
  pc.channels.get('video-delta')!.open();
  const frame = new Uint8Array(HEADER_LEN + 3);
  frame.set([0x52, 0x44, 0x56, 0x31, 1, 1]);
  frame.set([17, 23, 42], HEADER_LEN);
  const chunk = new GatewayMediaFramer().fragmentVideo(frame, true)[0];
  key.onmessage?.(new MessageEvent('message', { data: chunk.buffer }));
  const packet = decodeFrame(frames[0]);
  assert.ok(packet?.key);
  assert.equal(packet.data.buffer, chunk.buffer);
  assert.equal(packet.data.byteOffset, MEDIA_CHUNK_HEADER_LEN + HEADER_LEN);
  const received = structuredClone(packet, { transfer: [chunk.buffer] });
  assert.equal(chunk.byteLength, 0);
  assert.deepEqual(received.data, Uint8Array.of(17, 23, 42));
});

test('a reliable key can finish after a gap, but idle fragments expire and cannot revive an old key', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pc = new FakePeerConnection();
  const frames: Uint8Array[] = [];
  let gaps = 0;
  const upgrade = new GatewayMediaUpgrade({
    sendSignal() {}, onMediaFrame: frame => frames.push(frame), onGapDetected: () => { gaps++; },
    createPeerConnection: () => pc as unknown as RTCPeerConnection,
  });
  t.after(() => upgrade.close());
  await upgrade.start();
  const key = pc.channels.get('video-key')!;
  const delta = pc.channels.get('video-delta')!;
  key.open();
  delta.open();
  const framer = new GatewayMediaFramer();
  const payload = new Uint8Array(MEDIA_CHUNK_PAYLOAD_BYTES + 1).fill(47);
  const [first, last] = framer.fragmentVideo(payload, true);
  key.deliver(first);
  delta.deliver(framer.fragmentVideo(Uint8Array.of(8), false)[0]);
  t.mock.timers.tick(2_000);
  assert.equal(gaps, 1);
  key.deliver(last);
  assert.deepEqual(frames, [payload, Uint8Array.of(8)]);
  const abandoned = framer.fragmentVideo(payload, true);
  key.deliver(abandoned[0]);
  t.mock.timers.tick(16_000);
  key.deliver(abandoned[1]);
  assert.equal(frames.length, 2);
  key.deliver(framer.fragmentVideo(Uint8Array.of(9), true)[0]);
  assert.deepEqual(frames.at(-1), Uint8Array.of(9));
  t.mock.timers.tick(16_000);
  assert.equal(gaps, 2);
});

test('static desktop recovers a lost final fragment or whole frame only once and cancels stale timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pc = new FakePeerConnection();
  let gaps = 0;
  let frames = 0;
  const upgrade = new GatewayMediaUpgrade({
    sendSignal() {},
    onMediaFrame() { frames++; },
    onGapDetected() { gaps++; },
    createPeerConnection: () => pc as unknown as RTCPeerConnection,
  });
  await upgrade.start();
  const key = pc.channels.get('video-key')!;
  const delta = pc.channels.get('video-delta')!;
  key.open();
  delta.open();
  const framer = new GatewayMediaFramer();
  const sendKey = () => key.deliver(framer.fragmentVideo(Uint8Array.of(1), true)[0]);
  sendKey();
  const chunks = framer.fragmentVideo(new Uint8Array(MEDIA_CHUNK_PAYLOAD_BYTES + 1), false);
  delta.deliver(chunks[0]);
  t.mock.timers.tick(2000);
  assert.equal(gaps, 1);
  delta.deliver(chunks[1]);
  upgrade.observeSentSequence(2);
  t.mock.timers.tick(2000);
  assert.equal(frames, 1);
  assert.equal(gaps, 1);
  sendKey();
  framer.fragmentVideo(Uint8Array.of(4), false);
  upgrade.observeSentSequence(framer.lastSequence!);
  t.mock.timers.tick(1000);
  assert.equal(gaps, 1);
  upgrade.observeSentSequence(framer.lastSequence!);
  t.mock.timers.tick(1000);
  assert.equal(gaps, 2);
  sendKey();
  const late = framer.fragmentVideo(Uint8Array.of(6), false);
  upgrade.observeSentSequence(6);
  t.mock.timers.tick(500);
  delta.deliver(late[0]);
  upgrade.observeSentSequence(4);
  t.mock.timers.tick(2000);
  assert.equal(frames, 4);
  assert.equal(gaps, 2);
  const largeKey = framer.fragmentVideo(new Uint8Array(MEDIA_CHUNK_PAYLOAD_BYTES * 2 + 1), true);
  for (const chunk of largeKey) {
    key.deliver(chunk);
    t.mock.timers.tick(1000);
  }
  assert.equal(frames, 5, 'a reliable key making progress should finish even on a slow link');
  assert.equal(gaps, 2);
  upgrade.observeSentSequence(8);
  upgrade.close();
  t.mock.timers.tick(2000);
  assert.equal(gaps, 2);
});

test('negotiation timeout reports a fixed diagnostic and cancels the pending gateway offer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pc = new FakePeerConnection();
  const signals: unknown[] = [];
  const failures: string[] = [];
  const upgrade = new GatewayMediaUpgrade({
    sendSignal: signal => signals.push(signal),
    onFailure: event => failures.push(event),
    onMediaFrame() {}, onGapDetected() {},
    createPeerConnection: () => pc as unknown as RTCPeerConnection,
  });
  await upgrade.start();
  t.mock.timers.tick(5100);
  pc.channels.get('video-key')!.close();
  assert.equal(pc.closed, true);
  assert.deepEqual(failures, ['logMediaTimeout']);
  assert.deepEqual(signals.at(-1), { type: 'mediaFallback', reason: 'upgrade-timeout' });
});

test('gateway video needs four fresh slow windows and a better anchor before requesting WS once', async t => {
  const signals: unknown[] = [];
  const paths: unknown[] = [];
  const pc = new FakePeerConnection();
  let rtt = 0.025;
  const upgrade = new GatewayMediaUpgrade({
    sendSignal: payload => signals.push(payload),
    onMediaFrame() {},
    onGapDetected() {},
    onPath: path => paths.push(path),
    createPeerConnection: () => Object.assign(pc, {
      getStats: async () => new Map<string, unknown>([
        ['transport', { type: 'transport', selectedCandidatePairId: 'selected' }],
        ['selected', { type: 'candidate-pair', localCandidateId: 'a', remoteCandidateId: 'b', currentRoundTripTime: rtt }],
        ['a', { candidateType: 'host', address: '2001:db8::1', protocol: 'udp' }],
        ['b', { candidateType: 'srflx', address: '2001:db8::2', protocol: 'udp' }],
      ]),
    }) as unknown as RTCPeerConnection,
  });
  t.after(() => upgrade.close());
  await upgrade.start();
  pc.channels.get('video-key')!.open();
  pc.channels.get('video-delta')!.open();
  let now = 0;
  const sample = async (lag: number, ws = 25) => {
    now += 1000;
    for (const offset of [90, 60, 30]) upgrade.observeVideo(lag, now - offset);
    await upgrade.observeAnchor(ws, now);
  };
  for (let i = 0; i < 4; i++) await sample(180);
  assert.deepEqual(paths[0], { family: 'IPv6', protocol: 'UDP', lan: false });
  for (let i = 0; i < 4; i++) await sample(600, 250);
  for (let i = 0; i < 3; i++) await sample(600);
  await sample(5);
  for (let i = 0; i < 3; i++) await sample(600);
  await upgrade.observeAnchor(25, now += 1000);
  rtt = 0.130;
  for (let i = 0; i < 3; i++) await sample(180);
  assert.equal(signals.length, 1);
  await sample(180);
  await sample(600);
  assert.equal(signals.length, 2);
  assert.deepEqual(signals[1], { type: 'mediaFallback', reason: 'video-delay' });
  assert.ok(upgrade.isActive, 'wait for WS switch marker before closing media');
});

test('early local ICE candidates wait until mediaOffer is sent', async t => {
  const signals: Array<{ type: string; candidate?: string; mid?: string }> = [];
  const pc = new FakePeerConnection();
  pc.setLocalDescription = async () => {
    pc.onicecandidate?.({
      candidate: { candidate: 'candidate:1 1 UDP 1 127.0.0.1 9999 typ host', sdpMid: '0' },
    } as RTCPeerConnectionIceEvent);
  };
  const upgrade = new GatewayMediaUpgrade({
    sendSignal: payload => signals.push(payload as { type: string; candidate?: string; mid?: string }),
    onMediaFrame() {},
    onGapDetected() {},
    createPeerConnection: () => pc as unknown as RTCPeerConnection,
  });
  t.after(() => upgrade.close());
  await upgrade.start();
  assert.deepEqual(signals.map(s => s.type), ['mediaOffer', 'mediaIce']);
  assert.equal(signals[1].candidate, 'candidate:1 1 UDP 1 127.0.0.1 9999 typ host');
  assert.equal(signals[1].mid, '0');
});
