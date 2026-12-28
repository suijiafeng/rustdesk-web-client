import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeFrameRates,
  createDeliveryClock,
  createFrameStats,
  createSourceClock,
  recordRenderedFrame,
  recordRxFrame,
} from './stats';

test('source lag detects slow arrivals before the gateway and clears when the host catches up', () => {
  for (const unit of [1, 1000]) {
    const lag = createSourceClock();
    const frame = (t: number, at: number) => {
      const reading = lag({ display: 0, codec: 1, pts: unit * (1000 + t), gatewayUnixMs: 1e12 + at }, at);
      assert.equal(reading.lagMs, reading.continuousLagMs);
      return reading.lagMs;
    };
    for (let i = 0; i < 16; i++) frame(i * 35, i * 190);
    assert.ok(frame(560, 3040) >= 2479);
    for (let i = 1; i <= 6; i++) frame(560 + 450 * i, 3040 + i);
    assert.equal(frame(3300, 3086), 0);
  }
});

test('a delivery pause keeps the established source timeline until queued frames catch up', () => {
  for (const unit of [1, 1000]) {
    for (const pause of [970, 1400, 2000, 2200]) {
      const lag = createSourceClock();
      const frame = (i: number, at: number) => lag({
        display: 0, codec: 4, pts: unit * (100 + i * 33), gatewayUnixMs: 1e12 + at,
      }, at);
      for (let i = 0; i < 36; i++) frame(i, i * 33);
      for (let i = 36; i < 96; i++) {
        const { lagMs: value, continuousLagMs } = frame(i, i * 33 + pause);
        assert.equal(continuousLagMs, 0, 'a gap alone cannot permanently expire new recovery keys');
        assert.ok(value <= pause && value >= pause - 3, `pause ${pause}ms, frame ${i}: ${value}ms`);
      }
      for (let i = 96; i < 176; i++) frame(i, Math.max(i * 33, 95 * 33 + pause + i - 95));
      assert.equal(frame(176, 176 * 33).lagMs, 0, 'the burst must retire the extra lag');
    }
  }
});

test('consecutive pauses only contribute to feedback while new backlog still shortens paint deadlines', () => {
  const lag = createSourceClock();
  let pts = 100;
  let at = 0;
  const next = (delay = 0) => {
    pts += 33;
    at += 33 + delay;
    return lag({ display: 0, codec: 4, pts, gatewayUnixMs: 1e12 + at }, at);
  };
  for (let i = 0; i < 10; i++) next();
  next(1100);
  assert.deepEqual(next(1100), { lagMs: 2199, continuousLagMs: 0 });
  next(200);
  next(200);
  assert.deepEqual(next(200), { lagMs: 2799, continuousLagMs: 599 });
});

test('source lag rejects a wall clock jump, a real idle period and an uncalibrated gap', () => {
  for (const mode of ['clock', 'idle', 'startup']) {
    const lag = createSourceClock();
    const count = mode === 'startup' ? 2 : 16;
    for (let i = 0; i < count; i++) {
      lag({ display: 0, codec: 4, pts: 100 + i * 33, gatewayUnixMs: 1e12 + i * 33 }, i * 33);
    }
    const t = count * 33;
    assert.equal(lag({
      display: 0, codec: 4, pts: 100 + t + (mode === 'idle' ? 1400 : 0), gatewayUnixMs: 1e12 + t + 1400,
    }, t + (mode === 'clock' ? 0 : 1400)).lagMs, 0, mode);
  }
});

test('source lag ignores unknown clocks, resets, static desktops and capture changes', () => {
  for (const reset of [{ pts: 0 }, { pts: 50 }, { pts: 200 }, { pts: 2500 },
    { gatewayUnixMs: 10000 }, { codec: 3 }, { display: 1 }]) {
    const lag = createSourceClock();
    for (let i = 0; i <= 5; i++) {
      lag({ pts: 100 + i * 20, gatewayUnixMs: 1000 + i * 250, display: 0, codec: 1 }, i * 250);
    }
    assert.deepEqual(lag({ pts: 220, gatewayUnixMs: 2500, display: 0, codec: 1, ...reset }, 1500),
      { lagMs: 0, continuousLagMs: 0 });
  }
});

test('delivery lag ignores clock skew and desktop silence but tracks an old recovery key', () => {
  const lag = createDeliveryClock();
  const epoch = 1_750_000_000_000;
  assert.equal(lag(epoch, 100), 0);
  assert.equal(lag(epoch + 30_000, 30_100), 0);
  assert.equal(lag(epoch + 30_100, 31_100), 900);
  assert.equal(lag(epoch + 30_200, 35_100), 4800);
  assert.equal(lag(0, 35_105), 0);
  assert.equal(lag(epoch + 35_100, 35_120), 0);
  assert.equal(lag(epoch + 35_150, 35_200), 30);
  assert.equal(lag(epoch + 32_150, 35_210), 3040);
  lag(epoch + 32_200, 35_250, 35_230);
  assert.equal(lag(epoch + 32_300, 35_350), 20);
});

test('reports waiting state before any frame arrives', () => {
  const s = createFrameStats();
  const r = computeFrameRates(s, 1000);
  assert.equal(r.streamState, 'waiting');
  assert.equal(r.fps, 0);
  assert.equal(r.bitrate, 0);
});

test('delivery estimates exclude the first keyframe and compare clock intervals across both halves', () => {
  const sample = (sent: number[]) => {
    const state = createFrameStats();
    sent.forEach((ts, i) => recordRxFrame(state, 200 * i, i === 0 ? 2_000_000 : 25_000, undefined, 1_000_000 + ts));
    return computeFrameRates(state, 800).delivery;
  };
  assert.deepEqual(sample([0, 200, 400, 600, 800]), { bitsPerSecond: 1_000_000, delayGrowthMs: 0 });
  assert.deepEqual(sample([0, 150, 300, 450, 600]), {
    bitsPerSecond: 1_000_000, delayGrowthMs: 200, sustainedSendBps: 8000 * (50_000 / 300),
  });
  assert.equal(sample([0, 100, 200, 400, 600])?.delayGrowthMs, 0, 'only one half showed rising lag');
  assert.equal(sample([0, 200, 400, 100, 300])?.delayGrowthMs, 0, 'gateway clock moved backwards');
});

test('sender load follows both halves of rising delay and excludes isolated bursts and broken clocks', () => {
  const estimate = (times: number[], sizes: number[]) => {
    const state = createFrameStats();
    times.forEach((at, i) => recordRxFrame(state, i * 200, sizes[i], undefined, 1e12 + at));
    return computeFrameRates(state, 800).delivery?.sustainedSendBps;
  };
  const regular = [0, 150, 300, 450, 600];
  assert.equal(estimate(regular, [2e6, 75000, 75000, 75000, 75000]), 4_000_000);
  for (const index of [0, 1, 3]) {
    const sizes = [1500, 1500, 1500, 1500, 1500];
    sizes[index] = 2e6;
    assert.equal(estimate(regular, sizes), 80_000);
  }
  for (const times of [[0, 150, 300, 300, 600], [0, 150, 300, 285, 600], [0, 10, 20, 30, 40]]) {
    assert.equal(estimate(times, [2e6, 75000, 75000, 75000, 75000]), undefined);
  }
});

test('sparse, startup and stale packets cannot provide a delivery rate for pacing', () => {
  const s = createFrameStats();
  for (const at of [0, 50, 100, 150]) recordRxFrame(s, at, 1000);
  assert.equal(computeFrameRates(s, 150).delivery, undefined);
  recordRxFrame(s, 950, 1000);
  assert.equal(computeFrameRates(s, 950).delivery, undefined);
  for (const at of [1150, 1350, 1550, 1750]) recordRxFrame(s, at, 1000);
  assert.deepEqual(computeFrameRates(s, 1750).delivery, { bitsPerSecond: 40000, delayGrowthMs: 0 });
  assert.equal(computeFrameRates(s, 2300).delivery, undefined);
});

test('sampling-rate calculation reports exact 30fps and 60fps without fencepost bias', () => {
  const s30 = createFrameStats();
  for (let i = 0; i < 31; i++) {
    const ts = 1000 + (i * 1000) / 30;
    recordRxFrame(s30, ts, 5000);
    recordRenderedFrame(s30, ts + 2);
  }
  const r30 = computeFrameRates(s30, 2005);
  assert.equal(r30.streamState, 'active');
  assert.equal(r30.fps, 30);
  assert.equal(r30.renderFps, 30);
  assert.equal(r30.rxFps, 30);
  assert.ok(r30.bitrate > 1_000_000, `expected >1Mbps bitrate, got ${r30.bitrate}`);

  const s60 = createFrameStats();
  for (let i = 0; i < 30; i++) {
    const ts = 5000 + (i * 1000) / 60;
    recordRxFrame(s60, ts, 3000);
    recordRenderedFrame(s60, ts + 1);
  }
  const r60 = computeFrameRates(s60, 5500);
  assert.equal(r60.streamState, 'active');
  assert.ok(r60.fps >= 59 && r60.fps <= 61, `expected ~60fps, got ${r60.fps}`);
});

test('waking from idle reports true sampling rate immediately after 4 frames without ramp-up lag', () => {
  const s = createFrameStats();
  // Earlier active frame long ago (now idle)
  recordRxFrame(s, 1000, 4000);
  recordRenderedFrame(s, 1005);
  assert.equal(computeFrameRates(s, 3000).streamState, 'idle');

  // New 30fps burst (4 frames over 100ms)
  for (let i = 0; i < 4; i++) {
    const ts = 4000 + i * 33.33;
    recordRxFrame(s, ts, 4000);
    recordRenderedFrame(s, ts + 1);
  }
  const r = computeFrameRates(s, 4110);
  assert.equal(r.streamState, 'active');
  assert.ok(r.fps >= 28 && r.fps <= 32, `expected ~30fps immediately on burst, got ${r.fps}`);
});

test('single isolated frame on a static screen reports 1 fps (not inflated 4-5 fps) and decays to idle', () => {
  const s = createFrameStats();
  recordRxFrame(s, 2000, 2000);
  recordRenderedFrame(s, 2002);

  // Immediately after 1 frame arrives: must be 1 fps, NOT 4-5 fps!
  const immediate = computeFrameRates(s, 2010);
  assert.equal(immediate.streamState, 'active');
  assert.equal(immediate.fps, 1);

  // 500ms later, still 1 isolated frame
  const mid = computeFrameRates(s, 2500);
  assert.equal(mid.streamState, 'active');
  assert.equal(mid.fps, 1);

  // >= 1000ms silence -> static/idle, 0 fps, 0 bitrate
  const idle = computeFrameRates(s, 3050);
  assert.equal(idle.streamState, 'idle');
  assert.equal(idle.fps, 0);
  assert.equal(idle.bitrate, 0);
});

test('prefers actual decoded/rendered frame sampling rate over raw incoming packet rate', () => {
  const s = createFrameStats();
  // Incoming packets arrive at 30fps, but decoder only paints 15fps
  for (let i = 0; i < 30; i++) {
    const ts = 1000 + (i * 1000) / 30;
    recordRxFrame(s, ts, 4000);
    if (i % 2 === 0) {
      recordRenderedFrame(s, ts + 4);
    }
  }
  const r = computeFrameRates(s, 2000);
  assert.equal(r.rxFps, 30);
  assert.ok(r.renderFps >= 14 && r.renderFps <= 16, `expected ~15 renderFps, got ${r.renderFps}`);
  assert.equal(r.fps, r.renderFps);
});

test('tapering motion smoothly decays FPS during trailing silence before hitting idle', () => {
  const s = createFrameStats();
  // Short 30fps burst lasting 300ms (10 frames)
  for (let i = 0; i < 10; i++) {
    const ts = 1000 + i * 33.33;
    recordRxFrame(s, ts, 4000);
    recordRenderedFrame(s, ts + 2);
  }
  const peak = computeFrameRates(s, 1310).fps;
  assert.ok(peak >= 28 && peak <= 32);

  // 600ms after last frame (screen went still): FPS should smoothly taper down
  const tapering = computeFrameRates(s, 1900).fps;
  assert.ok(tapering < peak && tapering > 0, `expected tapering fps < ${peak}, got ${tapering}`);

  // 1050ms after last frame: idle 0 fps
  const idle = computeFrameRates(s, 2360);
  assert.equal(idle.streamState, 'idle');
  assert.equal(idle.fps, 0);
});
