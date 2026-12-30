import assert from 'node:assert/strict';
import test from 'node:test';
import { GatewayAdmissionLimiter } from './admission.ts';

test('HTTP and WebSocket quotas have independent concurrency, rate windows and releases', () => {
  let now = 0;
  const limiter = new GatewayAdmissionLimiter(() => now, undefined, {
    ws: { concurrent: 1, perIp: 1, perMinute: 1 },
    http: { concurrent: 2, perIp: 1, perMinute: 2 },
  });
  const ws = limiter.acquire('a', 'ws')!;
  assert.equal(limiter.acquire('b', 'ws'), null);
  now = 10_000;
  const http = limiter.acquire('a', 'http')!;
  assert.equal(limiter.acquire('a', 'http'), null);
  const other = limiter.acquire('b', 'http')!;
  assert.equal(limiter.acquire('c', 'http'), null);
  ws.release();
  assert.equal(limiter.acquire('c', 'http'), null);
  assert.equal(limiter.acquire('a', 'ws'), null);
  assert.ok(limiter.acquire('b', 'ws'));
  http.release();
  http.release();
  const second = limiter.acquire('a', 'http')!;
  assert.equal(limiter.acquire('c', 'http'), null);
  other.release();
  second.release();
  now = 60_000;
  assert.equal(limiter.acquire('a', 'http'), null, 'HTTP window started later');
  now = 70_000;
  assert.ok(limiter.acquire('a', 'http'));
});

test('token failures accumulate across transports and block pending and new admissions for only that IP', () => {
  let now = 0;
  const limiter = new GatewayAdmissionLimiter(() => now);
  const ws = limiter.acquire('a', 'ws')!;
  const http = limiter.acquire('a', 'http')!;
  http.recordTokenFailure();
  ws.recordTokenFailure();
  http.recordTokenFailure();
  for (const kind of ['ws', 'http'] as const) {
    assert.equal(limiter.acquire('a', kind), null);
    assert.ok(limiter.acquire('b', kind));
  }
  assert.equal(ws.canAuthenticate(), false);
  assert.equal(http.canAuthenticate(), false);
  now = 1_000;
  assert.ok(ws.canAuthenticate() && http.canAuthenticate());
  assert.ok(limiter.acquire('a', 'http'));
  assert.ok(limiter.acquire('a', 'ws'));
});

test('admission enforces per-IP and global concurrency and releases slots exactly once', () => {
  const limiter = new GatewayAdmissionLimiter();
  const first = limiter.acquire('first');
  assert.ok(first);
  for (let i = 0; i < 3; i++) assert.ok(limiter.acquire('first'));
  assert.equal(limiter.acquire('first'), null);
  for (let i = 0; i < 124; i++) assert.ok(limiter.acquire(`other-${i}`));
  assert.equal(limiter.acquire('last'), null);
  first.release();
  first.release();
  assert.ok(limiter.acquire('last'));
  assert.equal(limiter.acquire('first'), null);
});

test('admission limits upgrades even after their sockets close', () => {
  let now = 0;
  const limiter = new GatewayAdmissionLimiter(() => now);
  for (let i = 0; i < 24; i++) {
    const entry = limiter.acquire('first');
    assert.ok(entry);
    entry.release();
  }
  assert.equal(limiter.acquire('first'), null);
  assert.ok(limiter.acquire('other'));
  now += 60_000;
  assert.ok(limiter.acquire('first'));
});

test('token failure backoff also covers already admitted sockets', () => {
  let now = 0;
  const limiter = new GatewayAdmissionLimiter(() => now);
  const first = limiter.acquire('first');
  const pending = limiter.acquire('first');
  assert.ok(first && pending);
  for (let i = 0; i < 3; i++) first.recordTokenFailure();
  assert.equal(pending.canAuthenticate(), false);
  assert.equal(limiter.acquire('first'), null);
  now += 1_000;
  assert.equal(pending.canAuthenticate(), true);
  pending.recordTokenFailure();
  now += 1_000;
  assert.equal(pending.canAuthenticate(), false);
  now += 1_000;
  assert.equal(pending.canAuthenticate(), true);
});

test('admission sweeps expired idle addresses before rejecting at capacity', () => {
  let now = 0;
  const limiter = new GatewayAdmissionLimiter(() => now);
  // First acquire sets sweepAt to 60_000; fill the rest just before sweepAt.
  limiter.acquire('ip-0')?.release();
  now = 1_000;
  for (let i = 1; i < 4_096; i++) {
    const entry = limiter.acquire(`ip-${i}`);
    assert.ok(entry);
    entry.release();
  }
  // While all records are still within their window, a new IP is rejected.
  assert.equal(limiter.acquire('overflow'), null);
  // Wait until ip-0 expires (windowEnd = 60_000 -> wait, set now past 59_000 with staggered earlier batch).
  let clock = 0;
  const staggered = new GatewayAdmissionLimiter(() => clock);
  staggered.acquire('seed')?.release(); // sweepAt = 60_000, seed expires at 60_000
  clock = 50_000;
  for (let i = 1; i < 4_096; i++) {
    const entry = staggered.acquire(`short-${i}`);
    assert.ok(entry);
    entry.release();
  }
  // Still before the next sweepAt (which is 120_000 once swept at 60_000), force full table scenario:
  clock = 60_000;
  staggered.acquire('short-1')?.release(); // triggers sweep at 60_000 -> deletes seed, sets sweepAt = 120_000
  staggered.acquire('refill')?.release(); // back to 4_096 entries; short-2..4095 expire at 110_000
  clock = 110_001; // before sweepAt (120_000), yet 4_094 entries are already expired!
  const admitted = staggered.acquire('fresh-ip');
  assert.ok(admitted);
  admitted.release();
});

test('full table rejections skip repeated sweeps until an idle record can actually expire', () => {
  let now = 0;
  const limiter = new GatewayAdmissionLimiter(() => now);
  for (let i = 0; i < 4_096; i++) {
    const entry = limiter.acquire(`ip-${i}`);
    assert.ok(entry);
    entry.release();
  }
  const internal = limiter as unknown as {
    sweep: (timestamp: number) => void;
    nextSweepableAt: number;
  };
  let sweeps = 0;
  const originalSweep = internal.sweep.bind(limiter);
  internal.sweep = (timestamp: number) => {
    sweeps++;
    originalSweep(timestamp);
  };

  now = 10_000;
  for (let i = 0; i < 50; i++) {
    assert.equal(limiter.acquire(`flood-${i}`), null);
  }
  assert.equal(sweeps, 0, 'rejecting before earliest idle expiry must not scan the full table');

  // Advancing to earliest idle expiry triggers a single sweep and admits the new IP.
  now = 60_000;
  const admitted = limiter.acquire('after-expiry');
  assert.ok(admitted);
  assert.equal(sweeps, 1);
  admitted.release();
});
