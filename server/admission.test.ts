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
