import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KEYFRAME_WAIT_REFRESH_MS,
  MAX_DECODE_QUEUE_SIZE,
  REFRESH_COOLDOWN_MS,
  RemoteDecoder,
  detectAv1SeqProfile,
  detectVp9Profile,
  nextMonotonicTimestampUs,
  probeCodecs,
  shouldRequestKeyframeRefresh,
} from './decoder';

test('nextMonotonicTimestampUs guarantees strictly increasing microsecond timestamps even on duplicate timer ticks', () => {
  const t1 = nextMonotonicTimestampUs(0, 100.5);
  assert.equal(t1, 100500);
  // Same coarsened performance.now() tick must advance by +1µs
  const t2 = nextMonotonicTimestampUs(t1, 100.5);
  assert.equal(t2, 100501);
  // Earlier timestamp due to jitter still advances monotonically
  const t3 = nextMonotonicTimestampUs(t2, 100.4);
  assert.equal(t3, 100502);
  // Later timestamp jumps forward normally
  const t4 = nextMonotonicTimestampUs(t3, 133.8);
  assert.equal(t4, 133800);
});

test('shouldRequestKeyframeRefresh triggers on keyframe stall or deep decode queue and respects cooldown', () => {
  // Normal healthy state -> no refresh
  assert.equal(
    shouldRequestKeyframeRefresh({
      waitingForKey: false,
      waitingSinceMs: null,
      decodeQueueSize: 2,
      lastRefreshMs: 0,
      nowMs: 5000,
    }),
    false,
  );

  // Waiting for keyframe past threshold -> refresh
  assert.equal(
    shouldRequestKeyframeRefresh({
      waitingForKey: true,
      waitingSinceMs: 3000,
      decodeQueueSize: 0,
      lastRefreshMs: 0,
      nowMs: 3000 + KEYFRAME_WAIT_REFRESH_MS,
    }),
    true,
  );

  // Cooldown suppresses duplicate rapid refreshes
  assert.equal(
    shouldRequestKeyframeRefresh({
      waitingForKey: true,
      waitingSinceMs: 3000,
      decodeQueueSize: 0,
      lastRefreshMs: 4000,
      nowMs: 4000 + REFRESH_COOLDOWN_MS - 100,
    }),
    false,
  );

  // Overloaded decode queue triggers refresh
  assert.equal(
    shouldRequestKeyframeRefresh({
      waitingForKey: false,
      waitingSinceMs: null,
      decodeQueueSize: MAX_DECODE_QUEUE_SIZE + 1,
      lastRefreshMs: 0,
      nowMs: 5000,
    }),
    true,
  );
});

test('probeCodecs prefers hardware acceleration and falls back to no-preference when unavailable', async (t) => {
  const seen: Array<{ codec: string; hardwareAcceleration?: HardwareAcceleration }> = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'VideoDecoder');
  Object.defineProperty(globalThis, 'VideoDecoder', {
    configurable: true,
    value: {
      async isConfigSupported(config: VideoDecoderConfig) {
        seen.push({ codec: config.codec, hardwareAcceleration: config.hardwareAcceleration });
        if (config.codec === 'vp8') {
          return { supported: config.hardwareAcceleration === 'no-preference', config };
        }
        if (config.codec.startsWith('avc1.')) {
          return { supported: config.hardwareAcceleration === 'prefer-hardware', config };
        }
        return { supported: false, config };
      },
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'VideoDecoder', original);
    else Reflect.deleteProperty(globalThis, 'VideoDecoder');
  });

  const support = await probeCodecs();
  assert.equal(support.h264, true);
  assert.equal(support.vp8, true);
  assert.equal(support.vp9, false);
  assert.ok(
    seen.some((c) => c.codec.startsWith('avc1.') && c.hardwareAcceleration === 'prefer-hardware'),
    'H.264 should probe prefer-hardware first',
  );
  assert.ok(
    !seen.some((c) => c.codec.startsWith('avc1.') && c.hardwareAcceleration === 'no-preference'),
    'H.264 should stop once prefer-hardware is supported',
  );
  assert.ok(
    seen.some((c) => c.codec === 'vp8' && c.hardwareAcceleration === 'prefer-hardware') &&
      seen.some((c) => c.codec === 'vp8' && c.hardwareAcceleration === 'no-preference'),
    'VP8 should fall back to no-preference when prefer-hardware is unsupported',
  );
});

test('detectVp9Profile and detectAv1SeqProfile distinguish 4:2:0 and 4:4:4 keyframes accurately', () => {
  // VP9: frame_marker=0b10 (0x80), profile_low_bit=bit5, profile_high_bit=bit4
  assert.equal(detectVp9Profile(Uint8Array.from([0x82, 0x49, 0x83, 0x42])), 0); // Profile 0 (4:2:0)
  assert.equal(detectVp9Profile(Uint8Array.from([0xa2, 0x49, 0x83, 0x42])), 1); // Profile 1 (4:4:4)
  assert.equal(detectVp9Profile(Uint8Array.from([0x92, 0x49, 0x83, 0x42])), 2); // Profile 2 (10-bit 4:2:0)
  assert.equal(detectVp9Profile(Uint8Array.from([0xb0, 0x49, 0x83, 0x42])), 3); // Profile 3 (reserved_zero=0)
  assert.equal(detectVp9Profile(Uint8Array.from([0xb8, 0x49])), null); // Profile 3 with non-zero reserved bit
  assert.equal(detectVp9Profile(Uint8Array.from([0x00])), null); // Invalid frame_marker
  assert.equal(detectVp9Profile(new Uint8Array(0)), null);

  // AV1: Temporal delimiter (type=2, has_size=1 -> 0x12, size=0x00) + Sequence Header (type=1, has_size=1 -> 0x0a)
  const av1Main = Uint8Array.from([0x12, 0x00, 0x0a, 0x04, 0x00, 0x00, 0x00, 0x00]); // seq_profile = 0 (Main 4:2:0)
  const av1High = Uint8Array.from([0x12, 0x00, 0x0a, 0x04, 0x20, 0x00, 0x00, 0x00]); // seq_profile = 1 (High 4:4:4)
  assert.equal(detectAv1SeqProfile(av1Main), 0);
  assert.equal(detectAv1SeqProfile(av1High), 1);
  assert.equal(detectAv1SeqProfile(Uint8Array.from([0x8a, 0x01, 0x20])), null); // Forbidden bit set
});

test('RemoteDecoder dynamically reconfigures WebCodecs profile when mid-session keyframes switch between 4:2:0 and 4:4:4', (t) => {
  const configuredCodecs: string[] = [];
  const origDecoder = Object.getOwnPropertyDescriptor(globalThis, 'VideoDecoder');
  const origChunk = Object.getOwnPropertyDescriptor(globalThis, 'EncodedVideoChunk');

  class FakeVideoDecoder {
    state = 'unconfigured';
    decodeQueueSize = 0;
    configure(cfg: VideoDecoderConfig) {
      this.state = 'configured';
      configuredCodecs.push(cfg.codec);
    }
    decode() {}
    close() {
      this.state = 'closed';
    }
  }
  class FakeChunk {
    constructor(public init: unknown) {}
  }

  Object.defineProperty(globalThis, 'VideoDecoder', { configurable: true, value: FakeVideoDecoder });
  Object.defineProperty(globalThis, 'EncodedVideoChunk', { configurable: true, value: FakeChunk });
  t.after(() => {
    if (origDecoder) Object.defineProperty(globalThis, 'VideoDecoder', origDecoder);
    else Reflect.deleteProperty(globalThis, 'VideoDecoder');
    if (origChunk) Object.defineProperty(globalThis, 'EncodedVideoChunk', origChunk);
    else Reflect.deleteProperty(globalThis, 'EncodedVideoChunk');
  });

  const dec = new RemoteDecoder({ onOutput() {}, onError() {}, onNeedRefresh() {} });
  const fakeCanvas = {} as HTMLCanvasElement;

  // 1. Initial VP9 4:2:0 keyframe (Profile 0)
  dec.push({
    codec: 2, codecName: 'vp9', key: true, display: 0, width: 1920, height: 1080, pts: 0, gatewayUnixMs: 0,
    data: Uint8Array.from([0x82, 0x49, 0x83, 0x42]),
  }, fakeCanvas);
  assert.equal(configuredCodecs.at(-1), 'vp09.00.41.08');

  // 2. Mid-session toggle to True Color -> VP9 4:4:4 keyframe (Profile 1) at same resolution
  dec.push({
    codec: 2, codecName: 'vp9', key: true, display: 0, width: 1920, height: 1080, pts: 33, gatewayUnixMs: 33,
    data: Uint8Array.from([0xa2, 0x49, 0x83, 0x42]),
  }, fakeCanvas);
  assert.equal(configuredCodecs.at(-1), 'vp09.01.41.08');

  // 3. Toggle back to 4:2:0 -> reconfigures back to Profile 0
  dec.push({
    codec: 2, codecName: 'vp9', key: true, display: 0, width: 1920, height: 1080, pts: 66, gatewayUnixMs: 66,
    data: Uint8Array.from([0x82, 0x49, 0x83, 0x42]),
  }, fakeCanvas);
  assert.equal(configuredCodecs.at(-1), 'vp09.00.41.08');
  assert.equal(configuredCodecs.length, 3);
  dec.close();
});
