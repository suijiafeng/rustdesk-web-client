import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_DECODE_QUEUE_SIZE, RemoteDecoder } from './decoder.ts';
import { computeFrameRates, createDeliveryClock, createFrameStats, createSourceClock, recordRxFrame } from './stats.ts';
import { advanceVideoPacing, createVideoPacing, hasMobileDeliveryPressure, mobileUpstreamFps } from './videoPacing.ts';

test('mobile feedback drains a FIFO before encoding even at minimum quality on direct and gateway routes', () => {
  // Once the encoder slows, a new task every 66.7ms needs 69ms of work.
  // No frames are skipped. Only a request from the pacer can change the rate.
  for (const direct of [true, false]) {
    const source = createSourceClock();
    const stats = createFrameStats();
    let state = createVideoPacing(15, 'custom', 20);
    const changes: number[] = [];
    let nextFrame = 0, encoderFree = 0, nextPoll = 0;
    const arrivals: { pts: number; encoded: number; receive: number }[] = [];
    const delays: number[] = [];
    for (let nowMs = 0; nowMs < 40_000; nowMs++) {
      if (nowMs >= nextFrame) {
        encoderFree = Math.max(nowMs, encoderFree) + (nowMs < 6000 ? 30 : 69);
        arrivals.push({ pts: 100 + nowMs, encoded: encoderFree, receive: encoderFree + 3 });
        nextFrame += 1000 / state.effectiveFps;
      }
      const arrival = arrivals[0];
      const packet = arrival?.receive === nowMs;
      if (packet) {
        arrivals.shift();
        const gatewayUnixMs = 1e12 + (direct ? nowMs : arrival.encoded);
        const timing = source({ gatewayUnixMs, pts: arrival.pts, display: 0, codec: 4 }, nowMs);
        recordRxFrame(stats, nowMs, 2000, undefined, gatewayUnixMs - timing.lagMs, timing.lagMs, timing.continuousLagMs);
        delays.push(nowMs - (arrival.pts - 100) + 10);
      }
      const poll = nowMs >= nextPoll;
      if (poll) nextPoll += 250;
      const upstreamFps = packet ? mobileUpstreamFps(state, stats.rxSamples) : undefined;
      const confirmedFrameLag = packet && hasMobileDeliveryPressure(state, stats.rxSamples);
      if (!poll && upstreamFps === undefined && !confirmedFrameLag) continue;
      const rates = computeFrameRates(stats, nowMs);
      const result = advanceVideoPacing(state, {
        nowMs, mobile: true, visible: true, upstreamFps, confirmedFrameLag,
        receivedCount: stats.totalRx, decodedCount: stats.totalRx,
        inFlightFrames: 0, oldestFrameAgeMs: 0, decodeLatencyMs: 10, backlogRecoveryCount: 0,
        networkQueuedBytes: 0, networkRttMs: 12, delivery: rates.delivery, deliveryLagMs: rates.deliveryLagMs,
      });
      if (poll || result.fps !== undefined) state = result.state;
      if (result.fps !== undefined) changes.push(result.fps);
    }
    assert.equal(changes[0], 11);
    assert.equal(state.effectiveCustomQuality, 20);
    assert.ok(delays.length >= 480);
    assert.ok(delays.filter(ms => ms >= 100).length < delays.length * 0.05);
    assert.ok(Math.max(...delays) < 150);
  }
});

test('only sustained sender load coinciding with growing video delay accelerates congestion feedback', () => {
  function replayDelivery(bytes: number, arrivalStep: number, burst = false) {
    const stats = createFrameStats();
    let state = createVideoPacing(60, 'balanced');
    const changes = [];
    let frames = 0;
    for (let nowMs = 0; nowMs <= 1250; nowMs += 250) {
      while (frames * arrivalStep <= nowMs) {
        const sent = frames * 40;
        const arrival = frames * arrivalStep;
        const size = !frames || (burst && frames === 10) ? 700_000 : bytes;
        recordRxFrame(stats, arrival, size, undefined, 1e12 + sent, arrival - sent);
        frames++;
      }
      const rates = computeFrameRates(stats, nowMs);
      const result = advanceVideoPacing(state, {
        nowMs, visible: true, decodedCount: frames, receivedCount: frames,
        inFlightFrames: 0, oldestFrameAgeMs: 0, decodeLatencyMs: 4, backlogRecoveryCount: 0,
        networkRttMs: 30, networkQueuedBytes: 0,
        delivery: rates.delivery, deliveryLagMs: rates.deliveryLagMs,
      });
      state = result.state;
      if (result.fps !== undefined) changes.push([nowMs, result.fps, result.customQuality]);
    }
    return changes;
  }
  assert.deepEqual(replayDelivery(32_000, 40), [], 'a fast sender on a healthy link');
  assert.deepEqual(replayDelivery(1000, 44), [], 'modest delay growth alone');
  assert.deepEqual(replayDelivery(1000, 44, true), [], 'one large frame');
  assert.deepEqual(replayDelivery(32_000, 44), [[1000, 60, 50]]);
});

test('full-rate video distinguishes a stable route change from a second delay step', () => {
  function replayLag(route: string, secondStep: boolean, firstStepMs = 600) {
    const sourceLag = createSourceClock();
    const deliveryLag = createDeliveryClock();
    const stats = createFrameStats();
    let state = createVideoPacing(30, 'balanced');
    let frames = 0;
    const changes = [];
    // Normal cadence resumes after each interruption, with no queue telemetry.
    // Native sessions stamp frames on receipt, gateways stamp them before transit.
    for (let nowMs = 0; nowMs <= (secondStep ? 16_000 : 23_000); nowMs += 250) {
      while (true) {
        const sent = Math.round(frames * 1000 / 30);
        const arrival = sent < 2000 ? sent : sent + (secondStep && sent >= 9000 ? 900 : firstStepMs);
        if (arrival > nowMs) break;
        const gatewayUnixMs = 1e12 + (route === 'gateway' ? sent : arrival);
        const upstream = sourceLag({ display: 0, codec: 1, pts: 100 + sent, gatewayUnixMs }, arrival).lagMs;
        const lag = upstream + deliveryLag(gatewayUnixMs, arrival);
        recordRxFrame(stats, arrival, 10000, undefined, gatewayUnixMs - upstream, lag);
        frames++;
      }
      const rates = computeFrameRates(stats, nowMs);
      const result = advanceVideoPacing(state, {
        nowMs, visible: true, decodedCount: frames, receivedCount: frames, inFlightFrames: 0,
        oldestFrameAgeMs: 0, decodeLatencyMs: 5, backlogRecoveryCount: 0,
        networkRttMs: 30, delivery: rates.delivery, deliveryLagMs: rates.deliveryLagMs,
      });
      state = result.state;
      if (result.fps !== undefined) changes.push([nowMs, result.fps, result.quality]);
    }
    return changes;
  }
  for (const route of ['native', 'gateway']) {
    assert.deepEqual(replayLag(route, false), [[3250, 30, 'custom'], [22500, 30, 'balanced']], route);
    assert.deepEqual(replayLag(route, true), [[3250, 30, 'custom'], [10500, 30, 'custom']], route);
    assert.deepEqual(replayLag(route, false, 1400)[0], [4000, 30, 'custom'],
      `${route} must respond to sustained delay after a 1.4s pause without reducing FPS`);
  }
});

/** Exercise the real bounded decoder and pacer together, with a controllably slow native codec. */
function replay({ includeRecoveries = true, decodeMs = 300, paintEveryMs = 1, targetFps = 30, mobile = false } = {}) {
  let nowMs = 10_000;
  let nextFrameAt = nowMs;
  let nextKeyAt = nowMs;
  let requestedKeyAt = Infinity;
  let nextSampleAt = nowMs + 100;
  let nextPaintAt = nowMs;
  let frameRequest = 0;
  let maxInFlight = 0;
  let pacing = createVideoPacing(targetFps);
  const ages: number[] = [];
  const changes: number[] = [];
  const errors: string[] = [];
  const paints = new Map<number, FrameRequestCallback>();
  const instances: NativeDecoder[] = [];

  class NativeDecoder {
    state: CodecState = 'unconfigured';
    // Native admission is fast; the browser queue alone does not show the work below.
    decodeQueueSize = 0;
    private first = true;
    private availableAt = nowMs;
    private chunks: { chunk: EncodedVideoChunk; dueAt: number }[] = [];
    constructor(private callbacks: VideoDecoderInit) { instances.push(this); }
    configure() { this.state = 'configured'; }
    close() { this.state = 'closed'; this.chunks = []; }
    decode(chunk: EncodedVideoChunk) {
      this.availableAt = Math.max(nowMs, this.availableAt) + (this.first ? 20 : decodeMs);
      this.first = false;
      this.chunks.push({ chunk, dueAt: this.availableAt });
    }
    tick() {
      while (this.state === 'configured' && this.chunks[0]?.dueAt <= nowMs) {
        const { chunk } = this.chunks.shift()!;
        this.callbacks.output({ timestamp: chunk.timestamp, displayWidth: 640, displayHeight: 480,
          close() {} } as VideoFrame);
      }
    }
  }

  const globals = {
    performance: { now: () => nowMs }, VideoDecoder: NativeDecoder,
    EncodedVideoChunk: class { constructor(options: EncodedVideoChunkInit) { Object.assign(this, options); } },
    requestAnimationFrame: (callback: FrameRequestCallback) => { paints.set(++frameRequest, callback); return frameRequest; },
    cancelAnimationFrame: (id: number) => { paints.delete(id); },
  };
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  const canvas = { width: 640, height: 480, getContext: () => ({
    drawImage: (frame: VideoFrame) => ages.push(nowMs - frame.timestamp / 1000),
  }) } as unknown as HTMLCanvasElement;
  const remote = new RemoteDecoder({ onOutput() {}, onError: message => errors.push(message),
    onNeedRefresh: () => { requestedKeyAt = nowMs + 5; } }, { lowLatency: mobile });

  try {
    for (; nowMs <= 25_000; nowMs++) {
      instances.at(-1)?.tick();
      if (nowMs >= nextFrameAt || nowMs >= requestedKeyAt) {
        const key = nowMs >= nextKeyAt || nowMs >= requestedKeyAt;
        if (key) { nextKeyAt = nowMs + 350; requestedKeyAt = Infinity; }
        remote.push({ codec: 1, codecName: 'vp8', key, display: 0, width: 640, height: 480,
          pts: nowMs, gatewayUnixMs: 0, data: Uint8Array.of(1) }, canvas);
        nextFrameAt = nowMs + 1000 / pacing.effectiveFps;
        maxInFlight = Math.max(maxInFlight, remote.getMetrics().inFlightFrames);
      }
      if (nowMs >= nextSampleAt) {
        remote.checkStall();
        const metrics = remote.getMetrics();
        const result = advanceVideoPacing(pacing, { ...metrics, nowMs, visible: true, mobile,
          backlogRecoveryCount: includeRecoveries ? metrics.backlogRecoveryCount : 0 });
        pacing = result.state;
        if (result.fps !== undefined) changes.push(result.fps);
        nextSampleAt += 250;
      }
      if (nowMs >= nextPaintAt) {
        const ready = [...paints.values()]; paints.clear();
        for (const paint of ready) paint(nowMs);
        nextPaintAt = nowMs + paintEveryMs;
      }
    }
    const p95 = ages.sort((a, b) => a - b)[Math.ceil(ages.length * 0.95) - 1];
    return { changes, errors, maxInFlight, metrics: remote.getMetrics(), effectiveFps: pacing.effectiveFps, p95 };
  } finally {
    remote.close();
    assert.equal(remote.getMetrics().backlogRecoveryCount, 0, 'closing starts a fresh recovery history');
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test('repeated fast keyframe recovery cannot hide decode overload from the 250ms FPS sampler', t => {
  const withoutRecoverySignal = replay({ includeRecoveries: false });
  assert.ok(withoutRecoverySignal.metrics.backlogRecoveryCount >= 20);
  assert.deepEqual(withoutRecoverySignal.changes, [], 'cleared pending age repeatedly interrupts the old continuous-pressure rule');
  const corrected = replay();
  assert.ok(corrected.changes.length >= 2);
  assert.equal(corrected.changes[0], 22);
  assert.ok(corrected.effectiveFps <= 12);
  assert.ok(corrected.metrics.backlogRecoveryCount < withoutRecoverySignal.metrics.backlogRecoveryCount);
  assert.ok(corrected.maxInFlight <= MAX_DECODE_QUEUE_SIZE + 1);
  assert.ok(corrected.metrics.renderedCount > 0);
  assert.deepEqual(corrected.errors, []);
  t.diagnostic(`15s replay: recoveries ${withoutRecoverySignal.metrics.backlogRecoveryCount} → ${corrected.metrics.backlogRecoveryCount}; FPS feedback ${corrected.changes.join(' → ')}`);
});

test('ordinary latest-frame presentation drops do not count as backlog recoveries or reduce FPS', () => {
  const healthy = replay({ decodeMs: 5, paintEveryMs: 100 });
  assert.ok(healthy.metrics.droppedCount > 100, 'the slower display coalesces decoded frames');
  assert.equal(healthy.metrics.backlogRecoveryCount, 0);
  assert.deepEqual(healthy.changes, []);
  assert.equal(healthy.effectiveFps, 30);
});

test('mobile pacing preserves fast playback and drains queued work on slower decoders', t => {
  for (const targetFps of [30, 60]) {
    const options = { mobile: true, targetFps, paintEveryMs: 16 };
    const fast = replay({ ...options, decodeMs: 8 });
    assert.equal(fast.effectiveFps, targetFps);
    assert.deepEqual(fast.changes, []);
    for (const decodeMs of [40, 50, 70]) {
      const result = replay({ ...options, decodeMs });
      assert.deepEqual(result.errors, []);
      assert.ok(result.metrics.renderedCount > 100, 'keep displaying frames during the 15s replay');
      assert.ok(result.effectiveFps <= 1000 / decodeMs);
      assert.ok(result.p95 < 100, '95% of submitted and drawn frames should take less than 100ms');
      t.diagnostic(`${targetFps} FPS, ${decodeMs}ms decode: ${result.effectiveFps} FPS, p95 ${result.p95}ms`);
    }
  }
});
