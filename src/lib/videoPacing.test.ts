import assert from 'node:assert/strict';
import test from 'node:test';
import type { QualityLevel } from './protocol.ts';
import { advanceVideoPacing, createVideoPacing, type VideoPacingResult, type VideoPacingSample } from './videoPacing.ts';

function fixture(targetFps = 30, quality?: QualityLevel, customQuality?: number) {
  let state = createVideoPacing(targetFps, quality, customQuality);
  const commands: Array<Omit<VideoPacingResult, 'state'> & { at: number; fps: number }> = [];
  return {
    get state() { return state; },
    get changes() { return commands.map(({ at, fps }) => ({ at, fps })); },
    commands,
    sample(nowMs: number, overrides: Partial<VideoPacingSample> = {}) {
      const result = advanceVideoPacing(state, {
        nowMs, visible: true, decodedCount: Math.floor(nowMs / 250) + 1,
        inFlightFrames: 0, oldestFrameAgeMs: 0, decodeLatencyMs: 10,
        backlogRecoveryCount: 0,
        ...overrides,
      });
      state = result.state;
      if (result.fps !== undefined) {
        const { fps, quality, customQuality, reason } = result;
        commands.push({ at: nowMs, fps, quality, customQuality, reason });
      }
      return result.fps;
    },
  };
}

const loaded = { inFlightFrames: 5, oldestFrameAgeMs: 300, decodeLatencyMs: 140 };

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

test('stable long-distance RTT is safe, sustained added delay lowers quality and recovery has hysteresis', () => {
  const f = fixture(30, 'best');
  for (let now = 0; now < 5000; now += 250) f.sample(now, { networkRttMs: 280 });
  assert.deepEqual(f.changes, []);
  for (let now = 5000; now < 6000; now += 250) f.sample(now, { networkRttMs: 460 });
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

test('a higher RTT plateau cannot repeatedly cut quality, but further delay or backlog still can', () => {
  const f = fixture(30, 'balanced');
  f.sample(0, { networkRttMs: 40 });
  for (let now = 250; now <= 12000; now += 250) f.sample(now, { networkRttMs: 280 });
  assert.deepEqual(f.changes, [{ at: 1000, fps: 30 }]);
  for (let now = 12250; now <= 15000; now += 250) f.sample(now, { networkRttMs: 360 });
  assert.equal(f.state.effectiveCustomQuality, 36);
  for (let now = 15250; now <= 16750; now += 250) {
    f.sample(now, { networkRttMs: 360, networkQueuedBytes: 300 * 1024 });
  }
  assert.equal(f.state.effectiveCustomQuality, 26);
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
