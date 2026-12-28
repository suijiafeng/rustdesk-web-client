import assert from 'node:assert/strict';
import test from 'node:test';
import type { QualityLevel } from './protocol.ts';
import { createVideoMotion } from './videoMotion.ts';
import {
  advanceVideoPacing, createVideoPacing, hasMobileDeliveryPressure, mobileUpstreamFps,
  type VideoPacingResult, type VideoPacingSample,
} from './videoPacing.ts';

function fixture(targetFps = 30, quality?: QualityLevel, customQuality?: number) {
  let state = createVideoPacing(targetFps, quality, customQuality);
  const refreshes: number[] = [];
  const commands: Array<Omit<VideoPacingResult, 'state'> & { at: number; fps: number }> = [];
  return {
    get state() { return state; },
    get changes() { return commands.map(({ at, fps }) => ({ at, fps })); },
    commands,
    refreshes,
    sample(nowMs: number, overrides: Partial<VideoPacingSample> = {}) {
      const result = advanceVideoPacing(state, {
        nowMs, visible: true, decodedCount: Math.floor(nowMs / 250) + 1,
        inFlightFrames: 0, oldestFrameAgeMs: 0, decodeLatencyMs: 10,
        backlogRecoveryCount: 0,
        ...overrides,
      });
      state = result.state;
      if (result.refresh) refreshes.push(nowMs);
      if (result.fps !== undefined) {
        const { fps, quality, customQuality, reason } = result;
        commands.push({ at: nowMs, fps, quality, customQuality, reason });
      }
      return result.fps;
    },
  };
}

const loaded = { inFlightFrames: 5, oldestFrameAgeMs: 300, decodeLatencyMs: 140 };

test('mobile upstream throughput needs continuous source timing and two increases in delay', () => {
  const state = createVideoPacing(30, 'custom', 20);
  function measure(lag: number[], interval = 33, upstream = lag) {
    return mobileUpstreamFps(state, lag.map((ms, i) => ({
      ts: 500 + i * interval + ms, sentMs: 1000 + i * interval,
      lagMs: ms, upstreamLagMs: upstream[i], bytes: 1000,
    })));
  }
  const late = [0, 30, 60];
  assert.equal(measure(late), 2000 / 126);
  assert.equal(measure(late, 33, [0, 0, 0]), undefined, 'delay after the gateway');
  assert.equal(measure(late, 33, []), undefined, 'unknown PTS');
  assert.equal(measure(late, 170), undefined, 'sparse source');
  assert.equal(measure([0, 0, 350, 350, 350, 350, 350, 350, 350]), undefined, 'one stall');
  assert.equal(measure([20, 45, 20, 45, 20, 45, 20, 45, 20, 45]), undefined, 'jitter');
  assert.equal(measure([110, 90, 70, 50]), undefined, 'catching up');
  assert.equal(measure([0, 0, 19, 85, 65]), undefined, 'declining after an earlier spike');
  assert.equal(measure([0, 40, 90], 33, late), 2000 / 126, 'ignore downstream jitter when sizing the cut');
  state.startedAt = 550;
  assert.equal(measure(late), undefined, 'earlier frames from before a reset');
  state.startedAt = 0;
  state.lastCut = { at: 400, cause: 'source', fps: 30 };
  assert.equal(measure(late), undefined, 'do not act twice on an outstanding queue');
  state.lastCut.at = -3000;
  state.lastReduction = 'source';
  state.lagAtReductionMs = 48;
  assert.equal(measure([0, 25, 53]), undefined, 'a small increase on the residual offset');
});

test('upstream pressure respects transport and decoder feedback, visibility, and the minimum FPS', () => {
  const upstream = { upstreamFps: 14.5, mobile: true, receivedCount: 10, deliveryLagMs: 45 };
  for (const override of [
    { mobile: false }, { visible: false }, { waitingForKey: true }, { networkRecovering: true },
    { networkQueuedBytes: 128_000 }, { networkRttMs: 250 }, { receivedCount: 1 }, loaded,
  ]) {
    const f = fixture(15, 'balanced');
    f.sample(0, { networkRttMs: 10, networkQueuedBytes: 0, receivedCount: 1 });
    f.sample(250, { ...upstream, ...override });
    assert.deepEqual(f.commands, []);
  }
  const f = fixture(15, 'custom', 20);
  f.sample(0);
  f.sample(250, { ...upstream, upstreamFps: 4 });
  f.sample(500, { ...upstream, receivedCount: 15, upstreamFps: 4 });
  assert.deepEqual(f.changes, [{ at: 250, fps: 5 }]);
});

test('source-limited recovery probes cautiously without changing a manual FPS or quality preference', () => {
  const f = fixture(15, 'best');
  f.sample(0);
  f.sample(250, { mobile: true, upstreamFps: 14.5, deliveryLagMs: 55 });
  for (let now = 500; now <= 42_000; now += 250) {
    f.sample(now, { mobile: true, deliveryLagMs: 5 });
  }
  assert.deepEqual(f.commands.map(c => c.fps), [12, 13, 14, 15]);
  assert.ok(f.commands[3].at - f.commands[2].at >= 16_000);
  assert.equal(f.state.effectiveQuality, 'best');
  assert.ok(f.commands.every(c => c.quality === undefined));
});

test('a healthy stream can return to 60 FPS after passing the previous throughput estimate', () => {
  const f = fixture(60, 'balanced');
  f.sample(0);
  f.sample(250, { mobile: true, upstreamFps: 25, deliveryLagMs: 70 });
  for (let now = 500; now <= 100_000; now += 250) f.sample(now, { mobile: true, deliveryLagMs: 0 });
  assert.deepEqual(f.commands.slice(0, 8).map(c => c.fps), [19, 20, 21, 22, 23, 24, 25, 26]);
  assert.equal(f.state.effectiveFps, 60);
});

test('mobile feedback excludes burst delivery, sparse updates, isolated spikes and draining queues', () => {
  const state = createVideoPacing(30, 'balanced');
  const pressure = (interval: number, ...lags: number[]) => hasMobileDeliveryPressure(
    state, lags.map((lagMs, index) => ({ ts: index * interval, lagMs, bytes: 1000 })),
  );
  assert.equal(pressure(33, 52, 65, 73), true);
  assert.equal(pressure(16, 52, 60, 67, 71, 87), true);
  assert.equal(pressure(2, 400, 401, 402), false);
  assert.equal(pressure(500, 100, 100, 100), false);
  assert.equal(pressure(33, 10, 350, 15), false);
  assert.equal(pressure(33, 230, 180, 130), false);
  state.effectiveQuality = 'custom';
  state.effectiveCustomQuality = 20;
  assert.equal(pressure(33, 52, 65, 73), false);
});

test('confirmed mobile lag lowers quality before the next timer tick and keeps the requested FPS', () => {
  for (const [lag, quality] of [[75, 50], [600, 32]]) {
    const f = fixture(30, 'balanced');
    f.sample(0);
    f.sample(250);
    f.sample(318, { deliveryLagMs: lag, mobile: true, confirmedFrameLag: true });
    for (let now = 500; now <= 3500; now += 250) {
      f.sample(now, { deliveryLagMs: lag, mobile: true });
    }
    assert.deepEqual(f.commands.map(c => [c.at, c.fps, c.customQuality]), [[318, 30, quality]]);
  }
});

test('delivery lag ignores isolated and idle frames and rearms after catching up', () => {
  const f = fixture(30, 'balanced');
  f.sample(0);
  f.sample(250, { deliveryLagMs: 900 });
  for (let now = 500; now <= 2000; now += 250) {
    f.sample(now, { decodedCount: 2, deliveryLagMs: 900 });
  }
  assert.equal(f.commands.length, 0);
  for (let now = 2250; now <= 12000; now += 250) {
    f.sample(now, { deliveryLagMs: now === 10000 ? 30 : 600 });
  }
  assert.deepEqual(f.commands.map(c => [c.at, c.quality]), [
    [2750, 'custom'], [10750, 'custom'],
  ]);
});

test('mobile feedback requires a fresh run above the previous lag before cutting again', () => {
  const f = fixture(30, 'balanced');
  f.sample(0);
  f.sample(100, { mobile: true, confirmedFrameLag: true, deliveryLagMs: 85, decodedCount: 3 });
  for (let now = 250; now <= 8000; now += 250) {
    f.sample(now, { mobile: true, deliveryLagMs: 85, decodedCount: now / 10 });
  }
  assert.deepEqual(f.commands.map(c => c.customQuality), [50]);
  const pressure = (...lags: number[]) => hasMobileDeliveryPressure(
    f.state, lags.map((lagMs, i) => ({ ts: 8100 + i * 33, lagMs, bytes: 1000 })),
  );
  assert.equal(pressure(85, 85, 600), false, 'one spike following a stable plateau');
  assert.equal(pressure(85, 90, 95), false);
  assert.equal(pressure(595, 600, 600), true);
  f.sample(8166, { mobile: true, confirmedFrameLag: true, deliveryLagMs: 600, decodedCount: 803 });
  assert.deepEqual(f.commands.map(c => [c.fps, c.customQuality]), [[30, 50], [30, 24]]);
});

test('sustained delivery lag can lower bitrate while the decoder is rejecting stale packets', () => {
  const slow = fixture(60, 'best');
  const burst = fixture(60, 'best');
  const stalled = { decodedCount: 0, waitingForKey: true };
  const delivery = { bitsPerSecond: 1_000_000, delayGrowthMs: 400 };
  for (let now = 0; now <= 2000; now += 250) {
    slow.sample(now, { ...stalled, delivery: now >= 500 ? delivery : undefined });
    burst.sample(now, { ...stalled, delivery: now === 500 ? delivery : undefined });
  }
  assert.equal(slow.commands.length, 1);
  assert.equal(slow.commands[0].reason, 'network');
  assert.equal(slow.commands[0].quality, 'custom');
  assert.deepEqual(burst.commands, []);
});

function probes(...rtts: Array<number | null>) {
  return rtts.map((rttMs, i) => ({ seq: i + 1, rttMs, lost: rttMs === null }));
}

test('probe loss and jitter alone hold quality when video stays on time', () => {
  const f = fixture(60, 'custom', 24);
  const history = probes(40, null, null, 50, 120, 35, 115);
  for (let now = 0; now <= 10000; now += 250) {
    f.sample(now, {
      networkProbes: history.slice(0, Math.floor(now / 1000)),
      delivery: { bitsPerSecond: 4_000_000, delayGrowthMs: 0 }, deliveryLagMs: 15, networkQueuedBytes: 60_000,
    });
    if (now === 3000 || now === 7000) assert.ok(f.state.probeUntil);
  }
  assert.equal(f.state.probeUntil, undefined);
  assert.deepEqual(f.commands, []);
});

test('RTT fluctuations need growing delay to corroborate congestion on an empty queue', () => {
  const steady = fixture(60, 'balanced');
  const growing = fixture(60, 'balanced');
  for (let now = 0; now <= 3000; now += 250) {
    const sample = {
      networkRttMs: now >= 1000 && now < 2000 ? 85 : 30,
      networkQueuedBytes: 0, receivedCount: now / 250 + 1,
    };
    steady.sample(now, { ...sample, deliveryLagMs: 105,
      delivery: { bitsPerSecond: 4_000_000, delayGrowthMs: 0 } });
    growing.sample(now, { ...sample, deliveryLagMs: now / 10,
      delivery: { bitsPerSecond: 4_000_000, delayGrowthMs: 65 } });
  }
  assert.deepEqual(steady.commands, []);
  assert.deepEqual(growing.commands.map(c => [c.at, c.customQuality]), [[1250, 50]]);
});

test('a fresh probe anomaly corroborates a growing queue without reusing the same window', () => {
  const f = fixture(60, 'custom', 24);
  f.sample(0);
  const history = probes(40, null, null, 50, 120, 35, 115);
  for (let now = 250; now <= 10000; now += 250) {
    f.sample(now, {
      networkProbes: history.slice(0, Math.floor(now / 1000)),
      delivery: { bitsPerSecond: 4_000_000, delayGrowthMs: 0 }, networkQueuedBytes: 50_000 + (now % 2000) * 32,
    });
  }
  assert.deepEqual(f.commands.map(c => [c.at, c.fps, c.customQuality, c.reason]), [
    [3250, 60, 20, 'network'], [7250, 45, undefined, 'network'],
  ]);
  assert.deepEqual(f.state.lastCut, { at: 7250, cause: 'combined', fps: 45, quality: undefined });
  for (let now = 10250; now <= 24000; now += 250) f.sample(now, { networkProbes: history });
  assert.deepEqual(f.commands.slice(2).map(c => [c.fps, c.customQuality]), [
    [57, undefined], [60, undefined], [60, 24],
  ]);
  assert.equal(f.state.effectiveFps, 60);
  assert.equal(f.state.effectiveCustomQuality, 24);
});

test('soft queue target follows frame rate and requires fresh, corroborating video', () => {
  const pressure = {
    delivery: { bitsPerSecond: 4_000_000, delayGrowthMs: 65 }, networkQueuedBytes: 60_000,
  };
  const high = fixture(60, 'balanced');
  const low = fixture(10, 'balanced');
  const stale = fixture(60, 'balanced');
  const draining = fixture(60, 'balanced');
  const buffered = fixture(60, 'balanced');
  for (const now of [0, 250, 500, 750]) {
    high.sample(now, pressure);
    low.sample(now, pressure);
    stale.sample(now, { ...pressure, decodedCount: 1 });
    buffered.sample(now, { ...pressure, receivedCount: 10 });
    draining.sample(now, { ...pressure, networkQueuedBytes: 105_000 - 60 * now });
  }
  assert.equal(high.state.queuedMs, 120);
  assert.equal(high.state.queueBudgetMs, 100);
  assert.deepEqual(high.changes, [{ at: 250, fps: 60 }]);
  assert.equal(high.state.lastCut?.quality, 50);
  assert.equal(low.state.queueBudgetMs, 250);
  assert.deepEqual(low.changes, []);
  assert.deepEqual(stale.changes, []);
  assert.deepEqual(buffered.changes, [], 'decoder output alone cannot confirm a stalled delivery window');
  assert.deepEqual(draining.changes, [], 'a recovering queue should drain without an early cut');
  high.sample(1000, { visible: false });
  assert.equal(high.state.queuedMs, undefined);
  assert.equal(high.state.queueBudgetMs, undefined);
});

test('interactive queue budget does not override isolated decoder pressure', () => {
  const f = fixture(60, 'balanced');
  for (const now of [0, 250, 500, 750]) {
    f.sample(now, {
      ...loaded, mobile: true, networkRttMs: now === 0 ? 30 : 280, networkQueuedBytes: 0,
      networkProbes: now ? probes(40, null, null) : [],
    });
  }
  assert.equal(f.state.queueBudgetMs, 75);
  assert.equal(f.state.lastCut?.cause, 'decoder');
  assert.equal(f.state.lastCut?.fps, 45);
  assert.equal(f.state.effectiveQuality, 'balanced');
});

test('unsupported probes, isolated timeouts and a single RTT spike leave video settings alone', () => {
  for (const history of [
    probes(null, null, null, null, null, null),
    probes(40, 40, null, 40, 40, 40),
    probes(20, 20, 250, 20, 20, 20),
    probes(280, 285, 300, 305, 280, 290),
  ]) {
    const f = fixture(60, 'best');
    f.sample(0);
    for (let now = 250; now <= 8000; now += 250) {
      f.sample(now, { networkProbes: history.slice(0, Math.floor(now / 1000)) });
    }
    assert.deepEqual(f.commands, []);
  }
});

test('pacing does not reuse probes collected before a manual change or during idle or hidden periods', () => {
  const f = fixture(60, 'balanced');
  f.sample(0, { networkProbes: probes(20, null, null) });
  f.sample(250, { networkProbes: probes(20, null, null) });
  f.sample(500, { visible: false, networkProbes: probes(20, null, null, 20, null, null) });
  f.sample(750, { networkProbes: probes(20, null, null, 20, null, null) });
  const history = probes(20, null, null, 20, null, null, 20, null, null);
  for (let now = 1000; now <= 3000; now += 250) {
    f.sample(now, { decodedCount: 4, networkProbes: history.slice(0, now < 2000 ? 6 : 9) });
  }
  f.sample(3250, { networkProbes: history });
  assert.deepEqual(f.commands, []);
});

test('the same queued data triggers earlier action on a slow link and stays harmless on a fast link', () => {
  const slow = fixture(30, 'balanced');
  const fast = fixture(30, 'balanced');
  const idle = fixture(30, 'balanced');
  for (let now = 0; now <= 2000; now += 250) {
    const delivery = { bitsPerSecond: 1_000_000, delayGrowthMs: 0 };
    slow.sample(now, { networkQueuedBytes: 96 * 1024, delivery });
    fast.sample(now, { networkQueuedBytes: 96 * 1024, delivery: { ...delivery, bitsPerSecond: 16_000_000 } });
    idle.sample(now, { delivery: { ...delivery, bitsPerSecond: 2000 } });
  }
  assert.deepEqual(slow.commands, [
    { at: 500, fps: 30, quality: 'custom', customQuality: 32, reason: 'network' },
    { at: 1500, fps: 30, quality: 'custom', customQuality: 20, reason: 'network' },
  ]);
  assert.deepEqual(fast.changes, []);
  assert.deepEqual(idle.changes, []);
});

test('slow continuous video reacts to a growing queue on either side of 32 KiB', () => {
  const delivery = { bitsPerSecond: 240_000, delayGrowthMs: 0 };
  for (const limit of [31, 32]) {
    const f = fixture(30, 'balanced');
    for (let i = 0; i <= 36; i++) {
      f.sample(i * 250, {
        mobile: true, delivery, networkQueuedBytes: Math.min(i, limit) * 1024,
        networkRttMs: i ? 200 : 30, receivedCount: i * 7,
      });
    }
    assert.ok(f.commands.length && f.commands[0].at <= 1250, 'act before the queue reaches 200ms');
    assert.equal(f.commands[0].fps, 30);
    assert.equal(f.commands[0].customQuality, 50);
    const changes = f.commands.length;
    for (let i = 37; i <= 72; i++) {
      f.sample(i * 250, {
        mobile: true, delivery, networkQueuedBytes: limit * 1024, networkRttMs: 200, receivedCount: i * 7,
      });
    }
    assert.equal(f.commands.length, changes, 'unchanged telemetry must not drive FPS to the floor');
  }
});

test('small queues need live video to cut quality and must drain before recovery', () => {
  const delivery = { bitsPerSecond: 240_000, delayGrowthMs: 0 };
  const small = { delivery, networkQueuedBytes: 24 * 1024 };
  const f = reducedByLatency();
  const stalled = fixture(30, 'balanced');
  const fast = fixture(30, 'balanced');
  for (let now = 1250; now <= 7250; now += 250) {
    f.sample(now, { ...small, networkRttMs: 30 });
    stalled.sample(now, { ...small, receivedCount: 1 });
    fast.sample(now, { ...small, delivery: { ...delivery, bitsPerSecond: 4_000_000 } });
  }
  assert.equal(f.state.queuedMs, 819);
  assert.deepEqual(f.commands.map(c => [c.reason, c.customQuality, c.fps]), [
    ['network', 50, 60], ['network', 24, 60],
  ], 'the same small queue should neither cut again nor allow recovery');
  assert.deepEqual(stalled.commands, []);
  assert.deepEqual(fast.commands, []);
  for (let now = 7500; now <= 60000; now += 250) {
    f.sample(now, { delivery, networkQueuedBytes: 0, networkRttMs: 30 });
  }
  assert.equal(f.state.effectiveFps, 60);
  assert.equal(f.state.effectiveQuality, 'balanced');
});

test('a large draining queue needs no further cut unless video drops continue', () => {
  const draining = fixture(30, 'balanced');
  const dropping = fixture(30, 'balanced');
  const delivery = { bitsPerSecond: 1_000_000, delayGrowthMs: 0 };
  for (const [i, networkQueuedBytes] of [210_000, 170_000, 130_000, 90_000, 50_000, 0].entries()) {
    draining.sample(i * 250, { networkQueuedBytes, delivery });
    dropping.sample(i * 250, { networkQueuedBytes, delivery, networkDroppedFrames: Math.min(i, 2) });
  }
  assert.deepEqual(draining.commands, []);
  assert.equal(dropping.state.lastCut?.cause, 'drops');
  assert.equal(dropping.state.lastCut?.at, 500);
});

test('growing transit delay exposes hidden congestion, while corroborating backlog accelerates relief', () => {
  const delivery = { bitsPerSecond: 1_000_000, delayGrowthMs: 200 };
  const hidden = fixture(30, 'best');
  const both = fixture(30, 'best');
  for (let now = 0; now <= 1000; now += 250) {
    hidden.sample(now, { delivery });
    both.sample(now, { delivery, networkQueuedBytes: 96 * 1024 });
  }
  assert.deepEqual(hidden.commands.map(c => [c.at, c.customQuality]), [[750, 112]]);
  assert.deepEqual(both.commands.map(c => [c.at, c.customQuality]), [[500, 74]]);
  for (let now = 1250; now <= 7250; now += 250) {
    hidden.sample(now, { delivery: { ...delivery, delayGrowthMs: 100 } });
  }
  assert.equal(hidden.commands.length, 1, 'partial relief must not trigger an upgrade');
});

test('failed network upgrades delay the next probe, but sustained recovery returns to the normal cadence', () => {
  const f = fixture(30, 'balanced');
  const backlog = { networkQueuedBytes: 300 * 1024 };
  for (let now = 0; now <= 1500; now += 250) f.sample(now, backlog);
  for (let now = 1750; now <= 5750; now += 250) f.sample(now);
  for (let now = 6000; now <= 7750; now += 250) f.sample(now, backlog);
  assert.equal(f.state.networkRecoveryMs, 8000);
  for (let now = 8000; now <= 16000; now += 250) f.sample(now);
  for (let now = 16250; now <= 20000; now += 250) f.sample(now, backlog);
  assert.equal(f.state.networkRecoveryMs, 16000);
  for (let now = 20250; now <= 50000; now += 250) f.sample(now);
  assert.deepEqual(f.commands.filter(c => !c.reason).map(c => c.at), [5750, 16000, 36250, 40250, 44250]);
  assert.equal(f.state.networkRecoveryMs, 4000);
  assert.equal(f.state.effectiveQuality, 'balanced');
});

test('only repeated scrolling and actual left drags trigger motion, which expires even with the button held', () => {
  const motion = createVideoMotion();
  const mouse = (at: number, action: 'down' | 'move' | 'up' | 'wheel', x = 0, button?: 'left' | 'right') =>
    motion.record({ type: 'mouse', action, x, y: 0, button }, at);
  mouse(0, 'move', 50);
  mouse(10, 'move', 60);
  mouse(20, 'down', 60, 'left');
  mouse(30, 'move', 60);
  mouse(40, 'up', 60, 'left');
  mouse(50, 'down', 60, 'right');
  mouse(60, 'move', 90);
  mouse(70, 'move', 100);
  mouse(80, 'up', 100, 'right');
  mouse(100, 'wheel', 1);
  mouse(150, 'wheel', 0);
  mouse(500, 'wheel', 1);
  assert.equal(motion.active(500), false);
  mouse(600, 'wheel', 1);
  assert.equal(motion.active(1250), true);
  assert.equal(motion.active(1350), false);
  mouse(1400, 'down', 0, 'left');
  mouse(1450, 'move', 24);
  mouse(1500, 'move', 24);
  assert.equal(motion.active(1500), false);
  mouse(1550, 'move', 52);
  assert.equal(motion.active(1550), true);
  assert.equal(motion.active(2300), false);
  mouse(2350, 'up', 52, 'left');
  mouse(2400, 'move', 60);
  mouse(2450, 'move', 70);
  assert.equal(motion.active(2450), false);
});

test('healthy motion keeps every quality preset and custom setting despite noisy RTT', () => {
  for (const quality of ['best', 'balanced', 'low', 'custom'] as const) {
    const f = fixture(30, quality, 84);
    for (let now = 0; now <= 5000; now += 250) {
      f.sample(now, { motion: true, networkRttMs: now % 2000 === 0 ? 25 : 250 });
    }
    f.sample(5250);
    assert.deepEqual(f.commands, []);
    assert.equal(f.state.effectiveQuality, quality);
  }
});

test('mobile lag feedback reduces the actual drag bitrate once and preserves FPS through release', () => {
  for (const [lag, reduced] of [[95, 50], [600, 32]]) {
    const f = fixture(60, 'balanced');
    const dragging = { mobile: true, motion: true };
    f.sample(0, dragging);
    f.sample(80, { ...dragging, deliveryLagMs: lag, confirmedFrameLag: true, decodedCount: 3 });
    for (let now = 250; now <= 3000; now += 250) {
      f.sample(now, { ...dragging, deliveryLagMs: lag, decodedCount: now / 10 });
    }
    f.sample(3250, { mobile: true, decodedCount: 325 });
    assert.deepEqual(f.commands.map(c => [c.at, c.fps, c.customQuality]), [[80, 60, reduced]]);
    for (let now = 3500; now <= 19250; now += 250) {
      f.sample(now, { mobile: true, decodedCount: now / 10, deliveryLagMs: 0 });
    }
    assert.equal(f.state.effectiveQuality, 'balanced');
  }
});

test('network reductions can take over during motion without duplicate commands or premature restoration', () => {
  const f = fixture(30, 'balanced');
  for (let now = 0; now <= 1500; now += 250) {
    f.sample(now, { motion: true, networkQueuedBytes: 300 * 1024 });
  }
  f.sample(1750);
  assert.deepEqual(f.commands.map(c => c.customQuality), [50]);
  assert.equal(f.state.effectiveCustomQuality, 50);
  f.sample(2000, { motion: true });
  f.sample(2250);
  assert.deepEqual(f.commands.map(c => c.customQuality), [50]);

  const loss = fixture(30, 'balanced');
  loss.sample(0, { motion: true });
  loss.sample(250, { networkDroppedFrames: 1 });
  loss.sample(500, { networkDroppedFrames: 2 });
  loss.sample(750);
  assert.deepEqual(loss.commands.map(c => c.customQuality), [32]);
  assert.equal(loss.commands[0].reason, 'network');
});

test('motion never overrides decoder FPS control or sends a restore to a hidden tab', () => {
  const f = fixture(30, 'balanced');
  for (let now = 0; now <= 750; now += 250) f.sample(now, { ...loaded, motion: true });
  f.sample(1000, { visible: false });
  f.sample(1250);
  assert.deepEqual(f.commands.map(c => [c.at, c.fps, c.quality]), [
    [750, 22, undefined],
  ]);
});

test('a static frame gets one rate-limited refresh after restoration only when safe and necessary', () => {
  const restored = () => {
    const f = fixture(30, 'custom', 24);
    f.sample(0);
    f.sample(250, { networkDroppedFrames: 1 });
    f.sample(500, { networkDroppedFrames: 2 });
    for (let now = 750; now <= 4750; now += 250) f.sample(now);
    assert.deepEqual(f.commands.map(c => c.customQuality), [20, 24]);
    return f;
  };
  const idle = restored();
  for (let now = 5000; now <= 7000; now += 250) idle.sample(now, { decodedCount: 20 });
  assert.deepEqual(idle.refreshes, [5500]);
  for (const override of [
    { decodedCount: 21 }, { networkQueuedBytes: 1024 }, { networkRecovering: true },
    { waitingForKey: true }, { inFlightFrames: 1 }, { visible: false }, { motion: true },
  ]) {
    const f = restored();
    f.sample(5000, { decodedCount: 20, ...override });
    for (let now = 5250; now <= 7000; now += 250) f.sample(now, { decodedCount: override.decodedCount ?? 20 });
    assert.deepEqual(f.refreshes, []);
  }
});

test('persistent native decode work reduces the cap even when the public decoder queue is empty', () => {
  const f = fixture();
  for (let now = 0; now <= 2750; now += 250) f.sample(now, loaded);
  assert.deepEqual(f.changes, [{ at: 750, fps: 22 }, { at: 2750, fps: 16 }]);
  assert.equal(f.state.targetFps, 30, 'automatic feedback never changes the user preference');
});

test('one decode spike and an old latency value cannot keep reducing an idle desktop', () => {
  const f = fixture();
  f.sample(0);
  f.sample(250, loaded);
  for (let now = 500; now <= 15000; now += 250) {
    f.sample(now, { decodedCount: 2, decodeLatencyMs: 600 });
  }
  assert.deepEqual(f.changes, []);
});

test('cold initialization has a grace period but a decoder that never outputs still triggers feedback', () => {
  const f = fixture();
  for (let now = 0; now < 2750; now += 250) f.sample(now, { ...loaded, decodedCount: 0 });
  assert.deepEqual(f.changes, []);
  f.sample(2750, { ...loaded, decodedCount: 0 });
  assert.deepEqual(f.changes, [{ at: 2750, fps: 22 }]);
});

test('background samples and suspended timers do not count toward a congestion or recovery window', () => {
  const f = fixture();
  f.sample(0, loaded);
  f.sample(250, loaded);
  f.sample(500, { ...loaded, visible: false });
  f.sample(6000, loaded);
  f.sample(6250, loaded);
  f.sample(6500, loaded);
  assert.deepEqual(f.changes, []);
  f.sample(6750, loaded);
  f.sample(7000, loaded);
  assert.deepEqual(f.changes, [{ at: 7000, fps: 22 }]);
});

test('sustained healthy low-rate output recovers gradually without requiring an output each sample', () => {
  const f = fixture();
  for (let now = 0; now <= 750; now += 250) f.sample(now, loaded);
  // A new output every 500ms is activity; no single 250ms sample is required to contain a frame.
  for (let now = 1000; now <= 17000; now += 250) {
    f.sample(now, { decodedCount: 4 + Math.floor((now - 1000) / 500) });
  }
  assert.deepEqual(f.changes, [{ at: 750, fps: 22 }, { at: 9000, fps: 24 }, { at: 17000, fps: 26 }]);
});

test('a static desktop does not raise a reduced cap and recovery never exceeds the user limit', () => {
  const f = fixture(10);
  for (let now = 0; now <= 750; now += 250) f.sample(now, loaded);
  for (let now = 1000; now <= 12000; now += 250) f.sample(now, { decodedCount: 4 });
  assert.deepEqual(f.changes, [{ at: 750, fps: 7 }]);
  for (let now = 12250; now <= 40000; now += 250) f.sample(now);
  assert.deepEqual(f.changes.map(change => change.fps), [7, 9, 10]);
});

test('continued overload bottoms out without duplicate commands and manual settings start a fresh cap', () => {
  const f = fixture(10);
  for (let now = 0; now <= 20000; now += 250) f.sample(now, loaded);
  assert.deepEqual(f.changes.map(change => change.fps), [7, 5]);
  assert.equal(createVideoPacing(24).effectiveFps, 24);
  assert.equal(createVideoPacing(15).pressureSince, null);
});

test('a slower decoder recovers from the minimum only when the next FPS step leaves processing headroom', () => {
  const f = fixture(10);
  for (let now = 0; now <= 3000; now += 250) f.sample(now, loaded);
  assert.equal(f.state.effectiveFps, 5);
  for (let now = 3250; now <= 25000; now += 250) f.sample(now, { decodeLatencyMs: 90 });
  assert.deepEqual(f.changes.map(change => change.fps), [7, 5, 7]);
  assert.equal(f.state.effectiveFps, 7, '90ms fits 7FPS with headroom, but not the next 9FPS step');
});

test('two recent recoveries reduce FPS once and consumed events cannot penalize later samples again', () => {
  const f = fixture();
  f.sample(0);
  f.sample(250, { backlogRecoveryCount: 1 });
  assert.deepEqual(f.changes, []);
  f.sample(500, { backlogRecoveryCount: 2 });
  for (let now = 750; now <= 2500; now += 250) f.sample(now, { backlogRecoveryCount: 2 });
  assert.deepEqual(f.changes, [{ at: 500, fps: 22 }]);
  f.sample(2750, { backlogRecoveryCount: 3 });
  f.sample(3000, { backlogRecoveryCount: 4 });
  assert.deepEqual(f.changes, [{ at: 500, fps: 22 }, { at: 3000, fps: 16 }]);
});

test('background and expired recoveries do not combine with a later isolated recovery', () => {
  const f = fixture();
  f.sample(0);
  f.sample(250, { visible: false, backlogRecoveryCount: 3 });
  f.sample(500, { backlogRecoveryCount: 3 });
  f.sample(750, { backlogRecoveryCount: 4 });
  for (let now = 1000; now <= 5000; now += 250) f.sample(now, { backlogRecoveryCount: 4 });
  f.sample(5250, { backlogRecoveryCount: 5 });
  assert.deepEqual(f.changes, []);
  f.sample(5500, { backlogRecoveryCount: 6 });
  assert.deepEqual(f.changes, [{ at: 5500, fps: 22 }]);
});

test('local decoder pressure reduces FPS without changing preset or custom quality', () => {
  for (const quality of ['best', 'custom'] as const) {
    const f = fixture(30, quality, 60);
    for (let now = 0; now <= 2750; now += 250) f.sample(now, loaded);
    assert.deepEqual(f.changes, [{ at: 750, fps: 22 }, { at: 2750, fps: 16 }]);
    assert.ok(f.commands.every(c => c.reason === 'decoder' && c.quality === undefined));
    assert.equal(f.state.effectiveQuality, quality);
    assert.equal(f.state.effectiveCustomQuality, quality === 'custom' ? 60 : undefined);
  }
});

test('sustained RTT rise with queue growth lowers quality and recovery has hysteresis', () => {
  const f = fixture(30, 'best');
  for (let now = 0; now < 5000; now += 250) f.sample(now, { networkRttMs: now === 4750 ? 0 : 280, networkQueuedBytes: 0 });
  assert.equal(f.state.baselineRttMs, 280);
  assert.deepEqual(f.changes, []);
  for (let now = 5000; now < 6000; now += 250) {
    f.sample(now, { networkRttMs: 430 + (now - 5000) / 10, networkQueuedBytes: 40_000 + (now - 5000) * 40 });
  }
  assert.equal(f.state.lastCut?.cause, 'rtt');
  assert.deepEqual(f.commands, [
    { at: 5750, fps: 30, quality: 'custom', customQuality: 112, reason: 'network' },
  ]);
  for (let now = 6000; now < 15000; now += 250) f.sample(now, { networkRttMs: 380 });
  assert.equal(f.commands.length, 1, 'only part of the extra delay has gone away');
  for (let now = 15000; now <= 24000; now += 250) f.sample(now, { networkRttMs: 285 });
  assert.deepEqual(f.commands.map(c => [c.at, c.quality, c.customQuality]), [
    [5750, 'custom', 112], [19000, 'custom', 132], [23000, 'best', undefined],
  ]);
  assert.equal(f.state.effectiveQuality, 'best');
});

test('elevated or rising RTT without queue growth never cuts quality or FPS', () => {
  for (const queued of [0, 60_000]) {
    const f = fixture(60, 'balanced');
    f.sample(0, { networkRttMs: 40, networkQueuedBytes: queued });
    for (let now = 250; now <= 15000; now += 250) {
      f.sample(now, {
        networkRttMs: now <= 5000 ? 280 : 280 + now / 50, networkQueuedBytes: queued,
        delivery: { bitsPerSecond: 4_000_000, delayGrowthMs: 0 }, deliveryLagMs: 10,
      });
    }
    assert.deepEqual(f.commands, []);
  }
});

function reducedByLatency() {
  const f = fixture(60, 'balanced');
  f.sample(0, { networkRttMs: 30, networkQueuedBytes: 0, receivedCount: 1 });
  for (let now = 250; now <= 1000; now += 250) {
    f.sample(now, { networkRttMs: 180, networkQueuedBytes: now * 160, receivedCount: 1 + now / 250 });
  }
  assert.equal(f.state.effectiveCustomQuality, 50);
  return f;
}

test('a healthy connection restores quality while dragging without requesting a static refresh', () => {
  const f = reducedByLatency();
  for (let now = 1250; now <= 6250; now += 250) {
    f.sample(now, { motion: true, networkRttMs: 30, deliveryLagMs: 0, networkQueuedBytes: 0 });
  }
  assert.deepEqual(f.commands.map(c => [c.at, c.quality]), [[1000, 'custom'], [5250, 'balanced']]);
  assert.deepEqual(f.refreshes, []);
});

test('a stable high lag can recover across empty polls, without counting stalled or rising lag', () => {
  const stable = reducedByLatency();
  const stalled = reducedByLatency();
  const rising = reducedByLatency();
  for (let now = 1250; now <= 30000; now += 250) {
    const frames = 5 + Math.floor((now - 1000) / 500);
    const sample = {
      mobile: true, networkRttMs: 30, networkQueuedBytes: 0, deliveryLagMs: 85,
      receivedCount: frames, decodedCount: frames,
    };
    stable.sample(now, sample);
    stalled.sample(now, { ...sample, receivedCount: 5, decodedCount: 5 });
    rising.sample(now, { ...sample, deliveryLagMs: 85 + frames * 2 });
  }
  assert.deepEqual(stable.commands.map(c => [c.at, c.quality]), [[1000, 'custom'], [20500, 'balanced']]);
  assert.equal(stalled.commands.length, 1);
  assert.equal(rising.commands.length, 1);
});

test('sparse output recovers quality without counting silence as proof of recovery', () => {
  const sparse = reducedByLatency();
  const silent = reducedByLatency();
  for (let now = 1250; now <= 15000; now += 250) {
    sparse.sample(now, { decodedCount: 5 + Math.floor((now - 1000) / 2000) });
    silent.sample(now, { decodedCount: 5, networkProbes: probes(30) });
  }
  assert.equal(sparse.state.effectiveQuality, 'balanced');
  assert.equal(silent.commands.length, 1, 'a previously sampled pong cannot confirm recovery');
  silent.sample(15250, { decodedCount: 5, networkProbes: probes(30, 35) });
  assert.equal(silent.state.effectiveQuality, 'balanced');
});

test('a static desktop with healthy RTT refreshes once after restoring its quality', () => {
  const f = reducedByLatency();
  const updated = reducedByLatency();
  for (let now = 1250; now <= 20000; now += 250) {
    f.sample(now, { decodedCount: 5, networkRttMs: 30 });
    updated.sample(now, { decodedCount: now < 5500 ? 5 : 6, networkRttMs: 30 });
  }
  assert.equal(f.state.effectiveQuality, 'balanced');
  assert.deepEqual(f.refreshes, [6000]);
  assert.equal(updated.state.effectiveQuality, 'balanced');
  assert.deepEqual(updated.refreshes, [], 'a new frame after restoration cancels the refresh');
});

test('a higher stable RTT becomes the baseline and a subsequent slowdown still lowers quality', () => {
  const f = reducedByLatency();
  for (let now = 1250; now <= 25000; now += 250) {
    f.sample(now, { networkRttMs: now % 2000 < 1000 ? 180 : 187, networkQueuedBytes: 0 });
  }
  assert.equal(f.state.baselineRttMs, 180);
  assert.equal(f.state.effectiveQuality, 'balanced');
  assert.deepEqual(f.commands.map(command => command.at), [1000, 20250]);
  for (let now = 25250; now <= 26000; now += 250) f.sample(now, { networkRttMs: 310, networkQueuedBytes: (now - 25000) * 160 });
  assert.equal(f.state.effectiveCustomQuality, 50);
});

test('rising delay or interrupted recovery cannot establish a higher RTT baseline', () => {
  const rising = reducedByLatency();
  const interrupted = reducedByLatency();
  for (let now = 1250; now <= 26000; now += 250) {
    rising.sample(now, { networkRttMs: 180 + Math.floor(now / 2000) * 8 });
    interrupted.sample(now, { networkRttMs: 180, waitingForKey: now === 13000 });
  }
  for (const f of [rising, interrupted]) {
    assert.equal(f.state.baselineRttMs, 30);
    assert.ok(f.commands.every(command => command.reason === 'network'));
  }
});

test('quiet recovery waits for a clear transport and a complete picture', () => {
  for (const blocked of [
    { waitingForKey: true }, { networkRecovering: true }, { networkQueuedBytes: 1024 },
    { inFlightFrames: 1 }, { networkProbes: probes(30, null) }, { visible: false },
  ]) {
    const f = reducedByLatency();
    for (let now = 1250; now <= 20000; now += 250) {
      f.sample(now, { decodedCount: 5, networkRttMs: 30, ...blocked });
    }
    // Shedding may lower quality further while the last output is still recent.
    assert.ok(f.commands.every(command => command.reason === 'network'));
    assert.deepEqual(f.refreshes, []);
    for (let now = 20250; now <= 45000; now += 250) {
      f.sample(now, { decodedCount: 5, networkRttMs: 30, networkProbes: probes(30, 30) });
    }
    assert.equal(f.state.effectiveQuality, 'balanced');
  }
});

test('sparse updates can recover both a network-limited frame rate and custom quality', () => {
  const f = fixture(30, 'custom', 40);
  f.sample(0);
  for (let now = 250; now <= 2500; now += 250) f.sample(now, { networkDroppedFrames: now / 250 });
  assert.ok(f.state.effectiveFps < 30);
  assert.equal(f.state.effectiveCustomQuality, 20);
  for (let now = 2750; now <= 40000; now += 250) {
    f.sample(now, { decodedCount: 11 + Math.floor((now - 2500) / 2000), networkRttMs: 30 });
  }
  assert.equal(f.state.effectiveFps, 30);
  assert.equal(f.state.effectiveCustomQuality, 40);
  assert.deepEqual(f.refreshes, [19500], 'only the final quality increase needs a refresh between sparse frames');
});

test('sustained frame shedding lowers quality before FPS and restores FPS before the saved preset', () => {
  const f = fixture(60, 'balanced');
  f.sample(0);
  for (let now = 250; now <= 5500; now += 250) {
    f.sample(now, { networkDroppedFrames: now / 250, networkRecovering: true, networkQueuedBytes: 300 * 1024 });
  }
  assert.deepEqual(f.commands.map(c => [c.at, c.fps, c.customQuality, c.reason]), [
    [500, 60, 32, 'network'], [1500, 60, 20, 'network'], [3500, 45, undefined, 'network'],
    [5500, 33, undefined, 'network'],
  ]);
  assert.equal(f.state.targetQuality, 'balanced');
  assert.equal(f.state.targetFps, 60);
  for (let now = 5750; now <= 40000; now += 250) f.sample(now);
  assert.deepEqual(f.commands.slice(4).map(c => [c.fps, c.quality, c.customQuality]), [
    [42, undefined, undefined], [53, undefined, undefined], [60, undefined, undefined],
    [60, 'custom', 30], [60, 'custom', 40], [60, 'custom', 50], [60, 'balanced', undefined],
  ]);
  assert.equal(f.commands[4].at, 9750);
  assert.equal(f.state.effectiveQuality, 'balanced');
  assert.equal(f.state.effectiveCustomQuality, undefined);
});

test('continued loss preserves more motion at eight seconds but still backs off to the safety floor', () => {
  const f = fixture(30, 'low');
  f.sample(0);
  for (let now = 250; now <= 8000; now += 250) f.sample(now, { networkDroppedFrames: now / 250 });
  assert.deepEqual(f.changes, [
    { at: 500, fps: 30 }, { at: 1500, fps: 30 }, { at: 3500, fps: 22 },
    { at: 5500, fps: 16 }, { at: 7500, fps: 12 },
  ]);
  for (let now = 8250; now <= 20000; now += 250) f.sample(now, { networkDroppedFrames: now / 250 });
  assert.deepEqual(f.changes.slice(5).map(c => c.fps), [9, 6, 5]);
});

test('custom quality uses even percentages and respects both user limits after recovery', () => {
  const f = fixture(30, 'custom', 60);
  for (let now = 0; now <= 9500; now += 250) f.sample(now, { networkQueuedBytes: 300 * 1024 });
  assert.deepEqual(f.commands.map(c => [c.customQuality, c.fps]), [
    [44, 30], [32, 30], [24, 30], [20, 30], [undefined, 22],
  ]);
  for (let now = 9750; now <= 50000; now += 250) f.sample(now);
  assert.ok(f.commands.every(c => c.fps <= 30 && (c.customQuality === undefined ||
    (c.quality === 'custom' && c.customQuality % 2 === 0 && c.customQuality >= 20 && c.customQuality <= 60))));
  assert.equal(f.state.effectiveCustomQuality, 60);
  assert.equal(f.state.effectiveFps, 30);
});

test('isolated queue spikes are harmless while a sustained queue or a near-full buffer lowers quality', () => {
  const f = fixture(30, 'low');
  for (let now = 0; now < 1000; now += 250) f.sample(now, { networkQueuedBytes: 300 * 1024 });
  for (let now = 1000; now <= 3000; now += 250) f.sample(now);
  assert.deepEqual(f.changes, []);
  for (let now = 3250; now <= 5000; now += 250) f.sample(now, { networkQueuedBytes: 300 * 1024 });
  assert.deepEqual(f.commands, [
    { at: 4750, quality: 'custom', customQuality: 36, fps: 30, reason: 'network' },
  ]);

  const urgent = fixture(30, 'low');
  for (let now = 0; now <= 500; now += 250) urgent.sample(now, { networkQueuedBytes: 900 * 1024 });
  assert.equal(urgent.state.effectiveCustomQuality, 24);
  assert.equal(urgent.state.effectiveFps, 30);
});

test('only fresh repeated drops count, and a background gap discards prior pressure', () => {
  const f = fixture(30, 'balanced');
  f.sample(0);
  f.sample(250, { networkDroppedFrames: 1 });
  f.sample(500, { networkDroppedFrames: 1, visible: false });
  f.sample(750, { networkDroppedFrames: 2 });
  f.sample(1000, { networkDroppedFrames: 2 });
  assert.deepEqual(f.commands, []);
  f.sample(1250, { networkDroppedFrames: 3 });
  for (let now = 1500; now <= 4000; now += 250) f.sample(now, { networkDroppedFrames: 3 });
  assert.deepEqual(f.changes, [{ at: 1250, fps: 30 }]);
});
