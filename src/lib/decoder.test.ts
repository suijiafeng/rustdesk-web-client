import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HARDWARE_FALLBACK_BACKOFF_MS,
  KEYFRAME_WAIT_REFRESH_MS,
  MAX_DECODE_QUEUE_SIZE,
  REFRESH_COOLDOWN_MS,
  RemoteDecoder,
  applyHardwareFallbackEntry,
  applyHardwareFallbackSnapshot,
  applyResolvedHardwarePrefs,
  createHardwareFallbackState,
  detectAv1SeqProfile,
  detectVp9Profile,
  getHardwareFallbackSnapshot,
  getProbedHardwarePrefs,
  getResolvedHardwarePrefs,
  hardwareFallbackKey,
  nextMonotonicTimestampUs,
  probeCodecs,
  recordHardwareFailure,
  recordHardwareSuccess,
  resetHardwareFallback,
  resolveHardwarePreference,
  shouldRequestKeyframeRefresh,
} from './decoder';
import { OffscreenRemoteDecoder } from './workerDecoder';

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

test('probeCodecs is safe without VideoDecoder and caches concurrent/repeated calls', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'VideoDecoder');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'VideoDecoder', original);
    else Reflect.deleteProperty(globalThis, 'VideoDecoder');
  });

  Reflect.deleteProperty(globalThis, 'VideoDecoder');
  const unavailable = await probeCodecs();
  assert.equal(unavailable.h264, false);
  assert.equal(unavailable.vp8, false);
  assert.equal(unavailable.reported, true);

  let calls = 0;
  Object.defineProperty(globalThis, 'VideoDecoder', {
    configurable: true,
    value: {
      async isConfigSupported(config: VideoDecoderConfig) {
        calls++;
        return { supported: config.codec === 'vp8', config };
      },
    },
  });
  const [first, second] = await Promise.all([probeCodecs(), probeCodecs()]);
  const third = await probeCodecs();
  const countAfterFirstWave = calls;
  assert.ok(countAfterFirstWave > 0);
  assert.equal(first.vp8, true);
  assert.equal(second.vp8, true);
  assert.equal(third.vp8, true);
  // Mutating a returned copy must not corrupt cached probe results.
  first.vp8 = false;
  assert.equal((await probeCodecs()).vp8, true);
  assert.equal(calls, countAfterFirstWave);
});

test('hardware fallback helper escalates bounded cooldowns and resets on success', () => {
  const state = createHardwareFallbackState();
  const vp8Key = hardwareFallbackKey('vp8', false);
  const vp9I444Key = hardwareFallbackKey('vp9', true);

  assert.equal(resolveHardwarePreference('no-preference', state, vp8Key, 0), 'no-preference');
  assert.equal(resolveHardwarePreference(undefined, state, vp8Key, 0), 'no-preference');
  assert.equal(resolveHardwarePreference('prefer-hardware', state, vp8Key, 0), 'prefer-hardware');

  const retry1 = recordHardwareFailure(state, vp8Key, 1000);
  assert.equal(retry1, 1000 + HARDWARE_FALLBACK_BACKOFF_MS[0]);
  assert.equal(resolveHardwarePreference('prefer-hardware', state, vp8Key, retry1 - 1), 'no-preference');
  assert.equal(resolveHardwarePreference('prefer-hardware', state, vp8Key, retry1), 'prefer-hardware');
  // Separate keys (including i444) remain unaffected.
  assert.equal(resolveHardwarePreference('prefer-hardware', state, vp9I444Key, 1000), 'prefer-hardware');

  const retry2 = recordHardwareFailure(state, vp8Key, retry1);
  assert.equal(retry2, retry1 + HARDWARE_FALLBACK_BACKOFF_MS[1]);
  const retry3 = recordHardwareFailure(state, vp8Key, retry2);
  assert.equal(retry3, retry2 + HARDWARE_FALLBACK_BACKOFF_MS[2]);
  const retry4 = recordHardwareFailure(state, vp8Key, retry3);
  assert.equal(retry4, retry3 + HARDWARE_FALLBACK_BACKOFF_MS[2]);

  assert.equal(recordHardwareSuccess(state, vp8Key), true);
  assert.equal(recordHardwareSuccess(state, vp8Key), false);
  assert.equal(resolveHardwarePreference('prefer-hardware', state, vp8Key, 1000), 'prefer-hardware');
  assert.equal(
    recordHardwareFailure(state, vp8Key, 2000),
    2000 + HARDWARE_FALLBACK_BACKOFF_MS[0],
    'failure count resets after success',
  );
});

test('RemoteDecoder keeps probed hardware baseline, retries after cooldown, and resets on hardware output', (t) => {
  let nowMs = 5_000;
  const hwPrefsUsed: Array<HardwareAcceleration | undefined> = [];
  const decoders: FakeHwDecoder[] = [];

  class FakeHwDecoder {
    state = 'unconfigured';
    decodeQueueSize = 0;
    constructor(public init: VideoDecoderInit) {
      decoders.push(this);
    }
    configure(cfg: VideoDecoderConfig) {
      this.state = 'configured';
      hwPrefsUsed.push(cfg.hardwareAcceleration);
    }
    decode() {}
    close() {
      this.state = 'closed';
    }
    emitOutput(ts = 1) {
      this.init.output({
        timestamp: ts,
        displayWidth: 640,
        displayHeight: 480,
        close() {},
      } as unknown as VideoFrame);
    }
  }

  const origPerf = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  const origDecoder = Object.getOwnPropertyDescriptor(globalThis, 'VideoDecoder');
  const origChunk = Object.getOwnPropertyDescriptor(globalThis, 'EncodedVideoChunk');
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => nowMs } });
  Object.defineProperty(globalThis, 'VideoDecoder', { configurable: true, value: FakeHwDecoder });
  Object.defineProperty(globalThis, 'EncodedVideoChunk', {
    configurable: true,
    value: class { constructor(public init: unknown) {} },
  });
  applyResolvedHardwarePrefs({ vp8: 'prefer-hardware' });
  t.after(() => {
    resetHardwareFallback();
    applyResolvedHardwarePrefs({ vp8: 'no-preference' });
    if (origPerf) Object.defineProperty(globalThis, 'performance', origPerf);
    else Reflect.deleteProperty(globalThis, 'performance');
    if (origDecoder) Object.defineProperty(globalThis, 'VideoDecoder', origDecoder);
    else Reflect.deleteProperty(globalThis, 'VideoDecoder');
    if (origChunk) Object.defineProperty(globalThis, 'EncodedVideoChunk', origChunk);
    else Reflect.deleteProperty(globalThis, 'EncodedVideoChunk');
  });

  const dec = new RemoteDecoder({ onOutput() {}, onError() {}, onNeedRefresh() {} });
  const canvas = {} as HTMLCanvasElement;
  const keyPacket = (pts: number) => ({
    codec: 1, codecName: 'vp8', key: true, display: 0, width: 640, height: 480,
    pts, gatewayUnixMs: pts, data: Uint8Array.of(1),
  }) as const;

  // First hardware decoder fails before emitting output.
  dec.push(keyPacket(1), canvas);
  assert.equal(hwPrefsUsed.at(-1), 'prefer-hardware');
  decoders.at(-1)!.init.error(new DOMException('GPU reset'));

  // Baseline stays prefer-hardware, while effective preference backs off temporarily.
  assert.equal(getProbedHardwarePrefs().vp8, 'prefer-hardware');
  assert.equal(getResolvedHardwarePrefs(nowMs).vp8, 'no-preference');

  // Snapshot round-trip preserves remaining cooldown without dropping the baseline.
  const snapshot = getHardwareFallbackSnapshot(nowMs + 10_000);
  assert.equal(snapshot.vp8?.failures, 1);
  assert.equal(snapshot.vp8?.remainingMs, HARDWARE_FALLBACK_BACKOFF_MS[0] - 10_000);
  applyResolvedHardwarePrefs({ vp8: 'prefer-hardware' });
  applyHardwareFallbackSnapshot(snapshot, nowMs + 10_000);
  assert.equal(getResolvedHardwarePrefs(nowMs + 10_000).vp8, 'no-preference');
  assert.equal(getResolvedHardwarePrefs(nowMs + HARDWARE_FALLBACK_BACKOFF_MS[0]).vp8, 'prefer-hardware');

  // Output from a no-preference fallback generation must NOT clear the active hardware cooldown.
  dec.push(keyPacket(2), canvas);
  assert.equal(hwPrefsUsed.at(-1), 'no-preference');
  decoders.at(-1)!.emitOutput(10);
  assert.equal(getResolvedHardwarePrefs(nowMs + 20_000).vp8, 'no-preference');

  // After cooldown elapses, a new configure retries prefer-hardware and output clears backoff.
  nowMs += HARDWARE_FALLBACK_BACKOFF_MS[0];
  dec.close();
  dec.push(keyPacket(3), canvas);
  assert.equal(hwPrefsUsed.at(-1), 'prefer-hardware');
  decoders.at(-1)!.emitOutput(20);
  assert.deepEqual(getHardwareFallbackSnapshot(nowMs), {});
  dec.close();
});

test('probeCodecs does not permanently cache all-false or rejected probe results', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'VideoDecoder');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'VideoDecoder', original);
    else Reflect.deleteProperty(globalThis, 'VideoDecoder');
  });

  let available = false;
  let throwAll = true;
  let calls = 0;
  Object.defineProperty(globalThis, 'VideoDecoder', {
    configurable: true,
    value: {
      async isConfigSupported(config: VideoDecoderConfig) {
        calls++;
        if (throwAll) throw new Error('GPU process not ready');
        return { supported: available && config.codec === 'vp8', config };
      },
    },
  });

  const failedWarmup = await probeCodecs();
  assert.equal(failedWarmup.vp8, false);
  assert.equal(failedWarmup.h264, false);
  const callsAfterFailure = calls;
  assert.ok(callsAfterFailure > 0);

  throwAll = false;
  available = true;
  const recovered = await probeCodecs();
  assert.equal(recovered.vp8, true);
  assert.ok(calls > callsAfterFailure, 'all-false transient probe must not poison cache');
  const callsAfterRecovery = calls;
  assert.equal((await probeCodecs()).vp8, true);
  assert.equal(calls, callsAfterRecovery, 'supported probe must stay cached');
});

test('RemoteDecoder records cooldown on synchronous configure throw and emits transitions only', (t) => {
  let nowMs = 1_000;
  let throwOnHardware = true;
  const hwPrefsUsed: Array<HardwareAcceleration | undefined> = [];
  const transitions: Array<{ key: string; entry: { failures: number; remainingMs: number } | null }> = [];
  const decoders: FakeSyncDecoder[] = [];

  class FakeSyncDecoder {
    state = 'unconfigured';
    decodeQueueSize = 0;
    constructor(public init: VideoDecoderInit) {
      decoders.push(this);
    }
    configure(cfg: VideoDecoderConfig) {
      hwPrefsUsed.push(cfg.hardwareAcceleration);
      if (throwOnHardware && cfg.hardwareAcceleration === 'prefer-hardware') {
        throw new Error('Hardware configure rejected');
      }
      this.state = 'configured';
    }
    decode() {}
    close() {
      this.state = 'closed';
    }
    emitOutput(ts: number) {
      this.init.output({
        timestamp: ts,
        displayWidth: 320,
        displayHeight: 240,
        close() {},
      } as unknown as VideoFrame);
    }
  }

  const origPerf = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  const origDecoder = Object.getOwnPropertyDescriptor(globalThis, 'VideoDecoder');
  const origChunk = Object.getOwnPropertyDescriptor(globalThis, 'EncodedVideoChunk');
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => nowMs } });
  Object.defineProperty(globalThis, 'VideoDecoder', { configurable: true, value: FakeSyncDecoder });
  Object.defineProperty(globalThis, 'EncodedVideoChunk', {
    configurable: true,
    value: class { constructor(public init: unknown) {} },
  });
  applyResolvedHardwarePrefs({ vp8: 'prefer-hardware' });
  t.after(() => {
    resetHardwareFallback();
    applyResolvedHardwarePrefs({ vp8: 'no-preference' });
    if (origPerf) Object.defineProperty(globalThis, 'performance', origPerf);
    else Reflect.deleteProperty(globalThis, 'performance');
    if (origDecoder) Object.defineProperty(globalThis, 'VideoDecoder', origDecoder);
    else Reflect.deleteProperty(globalThis, 'VideoDecoder');
    if (origChunk) Object.defineProperty(globalThis, 'EncodedVideoChunk', origChunk);
    else Reflect.deleteProperty(globalThis, 'EncodedVideoChunk');
  });

  const dec = new RemoteDecoder({
    onOutput() {},
    onError() {},
    onNeedRefresh() {},
    onHardwareFallbackChange(key, entry) {
      transitions.push({ key, entry });
    },
  });
  const canvas = {} as HTMLCanvasElement;
  const keyPacket = (pts: number) => ({
    codec: 1, codecName: 'vp8', key: true, display: 0, width: 320, height: 240,
    pts, gatewayUnixMs: pts, data: Uint8Array.of(1),
  }) as const;

  dec.push(keyPacket(1), canvas);
  assert.equal(hwPrefsUsed.at(-1), 'prefer-hardware');
  assert.deepEqual(transitions, [{ key: 'vp8', entry: { failures: 1, remainingMs: HARDWARE_FALLBACK_BACKOFF_MS[0] } }]);
  assert.equal(getResolvedHardwarePrefs(nowMs).vp8, 'no-preference');

  // Retries with no-preference and its output does not emit a clear event.
  dec.push(keyPacket(2), canvas);
  assert.equal(hwPrefsUsed.at(-1), 'no-preference');
  decoders.at(-1)!.emitOutput(1);
  assert.equal(transitions.length, 1);

  // After cooldown, hardware configure succeeds and clears once; subsequent frames stay quiet.
  throwOnHardware = false;
  nowMs += HARDWARE_FALLBACK_BACKOFF_MS[0];
  dec.close();
  dec.push(keyPacket(3), canvas);
  assert.equal(hwPrefsUsed.at(-1), 'prefer-hardware');
  decoders.at(-1)!.emitOutput(2);
  decoders.at(-1)!.emitOutput(3);
  assert.deepEqual(transitions, [
    { key: 'vp8', entry: { failures: 1, remainingMs: HARDWARE_FALLBACK_BACKOFF_MS[0] } },
    { key: 'vp8', entry: null },
  ]);
  dec.close();
});

test('applyHardwareFallbackEntry rejects invalid keys and OffscreenRemoteDecoder syncs Worker fallback', (t) => {
  const workers: FakeWorker[] = [];
  const initMessages: Array<Record<string, unknown>> = [];

  class FakeWorker {
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    terminated = false;
    constructor() {
      workers.push(this);
    }
    postMessage(msg: Record<string, unknown>) {
      if (msg.type === 'init') initMessages.push(msg);
    }
    terminate() {
      this.terminated = true;
    }
  }

  const origWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const origOffscreen = Object.getOwnPropertyDescriptor(globalThis, 'OffscreenCanvas');
  const origPerf = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  let nowMs = 2_000;
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: FakeWorker });
  Object.defineProperty(globalThis, 'OffscreenCanvas', { configurable: true, value: class {} });
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { now: () => nowMs, timeOrigin: 1_000 },
  });
  applyResolvedHardwarePrefs({ vp8: 'prefer-hardware' });
  t.after(() => {
    resetHardwareFallback();
    applyResolvedHardwarePrefs({ vp8: 'no-preference' });
    if (origWorker) Object.defineProperty(globalThis, 'Worker', origWorker);
    else Reflect.deleteProperty(globalThis, 'Worker');
    if (origOffscreen) Object.defineProperty(globalThis, 'OffscreenCanvas', origOffscreen);
    else Reflect.deleteProperty(globalThis, 'OffscreenCanvas');
    if (origPerf) Object.defineProperty(globalThis, 'performance', origPerf);
    else Reflect.deleteProperty(globalThis, 'performance');
  });

  applyHardwareFallbackEntry('__proto__', { failures: 1, remainingMs: 5_000 }, nowMs);
  applyHardwareFallbackEntry('unknown-codec', { failures: 1, remainingMs: 5_000 }, nowMs);
  assert.deepEqual(getHardwareFallbackSnapshot(nowMs), {});

  const makeCanvas = () => ({ dataset: {}, transferControlToOffscreen: () => ({}) }) as unknown as HTMLCanvasElement;
  const packet = {
    codec: 1, codecName: 'vp8', key: true, display: 0, width: 320, height: 240,
    pts: 1, gatewayUnixMs: 1, data: Uint8Array.of(1),
  } as const;

  const first = new OffscreenRemoteDecoder({ onOutput() {}, onError() {}, onNeedRefresh() {} });
  first.push(packet, makeCanvas());
  // Advance generation so a stale-generation hardwareFallback message is still applied.
  first.close();
  workers[0].onmessage?.({
    data: { type: 'hardwareFallback', key: 'vp8', entry: { failures: 1, remainingMs: 30_000 }, generation: 0, received: 1 },
  } as MessageEvent<unknown>);
  assert.equal(getResolvedHardwarePrefs(nowMs).vp8, 'no-preference');

  // Reconnecting with a fresh Worker carries the synced cooldown in init.
  nowMs += 5_000;
  const second = new OffscreenRemoteDecoder({ onOutput() {}, onError() {}, onNeedRefresh() {} });
  second.push(packet, makeCanvas());
  assert.deepEqual(initMessages[1].hardwareBackoff, { vp8: { failures: 1, remainingMs: 25_000 } });

  // Clearing entry from Worker restores prefer-hardware immediately.
  workers[1].onmessage?.({
    data: { type: 'hardwareFallback', key: 'vp8', entry: null, generation: 0, received: 1 },
  } as MessageEvent<unknown>);
  assert.equal(getResolvedHardwarePrefs(nowMs).vp8, 'prefer-hardware');

  first.dispose();
  second.dispose();
});

test('OffscreenRemoteDecoder.warmUp starts the worker before the first video packet and reuses it', (t) => {
  const posted: Array<Array<{ type: string }>> = [];
  class FakeWorker {
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    readonly sent: Array<{ type: string }> = [];
    constructor() {
      posted.push(this.sent);
    }
    postMessage(msg: { type: string }) {
      this.sent.push(msg);
    }
    terminate() {}
  }

  const origWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const origOffscreen = Object.getOwnPropertyDescriptor(globalThis, 'OffscreenCanvas');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: FakeWorker });
  Object.defineProperty(globalThis, 'OffscreenCanvas', { configurable: true, value: class {} });
  t.after(() => {
    if (origWorker) Object.defineProperty(globalThis, 'Worker', origWorker);
    else Reflect.deleteProperty(globalThis, 'Worker');
    if (origOffscreen) Object.defineProperty(globalThis, 'OffscreenCanvas', origOffscreen);
    else Reflect.deleteProperty(globalThis, 'OffscreenCanvas');
  });

  const canvas = { dataset: {}, transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
  const decoder = new OffscreenRemoteDecoder({ onOutput() {}, onError() {}, onNeedRefresh() {} });

  decoder.warmUp(canvas);
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].map(m => m.type), ['init']);

  // Second warmUp on the same canvas re-primes the renderer without creating another Worker.
  decoder.warmUp(canvas);
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].map(m => m.type), ['init', 'warmUp']);

  // First packet goes straight to the already-started Worker.
  decoder.push({
    codec: 1, codecName: 'vp8', key: true, display: 0, width: 320, height: 240,
    pts: 1, gatewayUnixMs: 1, data: Uint8Array.of(1),
  }, canvas);
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].map(m => m.type), ['init', 'warmUp', 'push']);

  decoder.dispose();
});

test('RemoteDecoder clears in-flight state and marks waitingForKey before invoking onError', (t) => {
  const origDecoder = Object.getOwnPropertyDescriptor(globalThis, 'VideoDecoder');
  const origChunk = Object.getOwnPropertyDescriptor(globalThis, 'EncodedVideoChunk');
  let latest!: { callbacks: { error: (err: Error) => void }; decodeQueueSize: number; state: string; close: () => void };
  class FakeVideoDecoder {
    state = 'unconfigured';
    decodeQueueSize = 2;
    constructor(readonly callbacks: { error: (err: Error) => void }) { latest = this; }
    configure() { this.state = 'configured'; }
    decode() {}
    close() { this.state = 'closed'; this.decodeQueueSize = 0; }
  }
  class FakeChunk { constructor(init: object) { Object.assign(this, init); } }
  Object.defineProperty(globalThis, 'VideoDecoder', { configurable: true, value: FakeVideoDecoder });
  Object.defineProperty(globalThis, 'EncodedVideoChunk', { configurable: true, value: FakeChunk });
  t.after(() => {
    if (origDecoder) Object.defineProperty(globalThis, 'VideoDecoder', origDecoder);
    else Reflect.deleteProperty(globalThis, 'VideoDecoder');
    if (origChunk) Object.defineProperty(globalThis, 'EncodedVideoChunk', origChunk);
    else Reflect.deleteProperty(globalThis, 'EncodedVideoChunk');
  });

  const seen: Array<ReturnType<RemoteDecoder['getMetrics']>> = [];
  const dec = new RemoteDecoder({
    onOutput() {},
    onNeedRefresh() {},
    onError() {
      seen.push(dec.getMetrics());
    },
  });
  dec.push({
    codec: 1, codecName: 'vp8', key: true, display: 0, width: 320, height: 240,
    pts: 1, gatewayUnixMs: 1, data: Uint8Array.of(1),
  }, {} as HTMLCanvasElement);
  latest.callbacks.error(new Error('decode boom'));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].waitingForKey, true);
  assert.equal(seen[0].inFlightFrames, 0);
  assert.equal(seen[0].decodeQueueSize, 0);
  assert.equal(seen[0].oldestFrameAgeMs, 0);
  dec.close();
});
