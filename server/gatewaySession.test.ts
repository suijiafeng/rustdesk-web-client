// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildSessionCookie,
  GATEWAY_SESSION_COOKIE,
  GatewaySessionStore,
  parseCookieHeader,
} from './gatewaySession.ts';
import { redactLog } from './security.ts';

test('parseCookieHeader extracts valid session IDs and rejects malformed values', () => {
  const valid = 'abcdefghijklmnopqrstuvwxyz0123456789_-';
  assert.equal(parseCookieHeader(`${GATEWAY_SESSION_COOKIE}=${valid}`), valid);
  assert.equal(parseCookieHeader(`other=1; ${GATEWAY_SESSION_COOKIE}=${valid}; theme=dark`), valid);
  assert.equal(parseCookieHeader([`a=1`, `${GATEWAY_SESSION_COOKIE}=${valid}`]), valid);
  assert.equal(parseCookieHeader(undefined), null);
  assert.equal(parseCookieHeader(`${GATEWAY_SESSION_COOKIE}=short`), null);
  assert.equal(parseCookieHeader(`${GATEWAY_SESSION_COOKIE}=has space here 123456`), null);
});

test('buildSessionCookie sets HttpOnly, SameSite=Strict, Path=/ and dynamic Secure / Max-Age', () => {
  const secureCookie = buildSessionCookie('tok123', { secure: true });
  assert.equal(secureCookie, `${GATEWAY_SESSION_COOKIE}=tok123; Path=/; HttpOnly; SameSite=Strict; Secure`);
  const plainCookie = buildSessionCookie('tok123', { secure: false });
  assert.equal(plainCookie, `${GATEWAY_SESSION_COOKIE}=tok123; Path=/; HttpOnly; SameSite=Strict`);
  const clearedCookie = buildSessionCookie('', { secure: true, clear: true });
  assert.equal(clearedCookie, `${GATEWAY_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0`);
  const persistentCookie = buildSessionCookie('tok123', { secure: true, maxAgeSeconds: 2_592_000.9 });
  assert.equal(persistentCookie, `${GATEWAY_SESSION_COOKIE}=tok123; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=2592000`);
  const clearedOverMaxAge = buildSessionCookie('', { secure: false, clear: true, maxAgeSeconds: 3600 });
  assert.equal(clearedOverMaxAge, `${GATEWAY_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
});

test('GatewaySessionStore creates, verifies, expires, evicts, and revokes tracked sockets', () => {
  const store = new GatewaySessionStore({
    absoluteTtlMs: 10_000,
    idleTtlMs: 3_000,
    maxSessions: 2,
  });
  const id1 = store.create(1_000);
  assert.equal(store.size, 1);
  const key1 = store.verify(id1, 2_000);
  assert.ok(key1);
  assert.notEqual(key1, id1, 'Internal store key must be hashed, not the raw cookie ID');

  let closed = 0;
  const untrack = store.trackSocket(key1, () => { closed++; });
  assert.equal(store.verify(id1, 4_500), key1, 'Idle timeout refreshes on verify');
  assert.equal(store.verify(id1, 7_600), null, 'Idle timeout expires inactive session');
  assert.equal(closed, 1, 'Expiring a session closes tracked sockets');
  untrack();

  const id2 = store.create(10_000);
  const key2 = store.verify(id2, 10_500);
  assert.ok(key2);
  let revokedClose = 0;
  store.trackSocket(key2, () => { revokedClose++; });
  assert.equal(store.revoke(id2), true);
  assert.equal(revokedClose, 1, 'Revoking a session immediately closes tracked sockets');
  assert.equal(store.verify(id2, 10_600), null);

  // Absolute TTL and maxSessions cap
  const a = store.create(20_000);
  const b = store.create(20_100);
  const c = store.create(20_200);
  assert.equal(store.size, 2);
  assert.equal(store.verify(a, 20_300), null, 'Oldest session evicted when maxSessions exceeded');
  assert.ok(store.verify(b, 20_300));
  assert.ok(store.verify(c, 20_300));
  assert.equal(store.verify(b, 30_200), null, 'Absolute TTL expires even after activity');
});

test('socket messages and heartbeats refresh a rotated session until its original absolute deadline', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const store = new GatewaySessionStore({ absoluteTtlMs: 6_000, idleTtlMs: 2_000 });
  const first = store.create();
  const socket = new EventEmitter();
  let closed = 0;
  const untrack = store.trackSocket(store.verify(first)!, () => { closed++; }, socket);

  t.mock.timers.tick(1_000);
  const rotated = store.create(Date.now(), first);
  assert.notEqual(rotated, first);
  assert.equal(store.verify(first), null);
  assert.equal(store.size, 1);
  t.mock.timers.tick(1_000);
  socket.emit('pong');
  t.mock.timers.tick(1_000);
  store.create(); // Another browser signs in after the initial idle window.
  assert.equal(closed, 0);
  socket.emit('message');
  t.mock.timers.tick(1_000);
  assert.ok(store.verify(rotated));
  t.mock.timers.tick(1_000);
  socket.emit('pong');
  t.mock.timers.tick(1_000);
  socket.emit('message');
  assert.equal(closed, 1);
  socket.emit('pong');
  assert.equal(store.verify(rotated), null, 'late frames cannot revive a session');
  assert.equal(closed, 1);
  untrack();
  assert.equal(socket.listenerCount('message'), 0);
  assert.equal(socket.listenerCount('pong'), 0);
});

test('rotating a cookie at capacity preserves active sockets and lets the new cookie revoke them', () => {
  const store = new GatewaySessionStore({ maxSessions: 1 });
  const first = store.create();
  const key = store.verify(first)!;
  let closed = 0;
  store.trackSocket(key, () => { closed++; });
  const untrack = store.trackSocket(key, () => { closed++; });
  const rotated = store.create(Date.now(), first);
  assert.equal(store.revoke(first), false);
  assert.equal(closed, 0);
  untrack();
  assert.equal(store.revoke(rotated), true);
  assert.equal(closed, 1);
  assert.equal(store.size, 0);
});

test('redactLog scrubs gateway session cookies', () => {
  const line = `rejected cookie: ${GATEWAY_SESSION_COOKIE}=super-secret-session-id`;
  assert.equal(redactLog(line).includes('super-secret-session-id'), false);
});

test('persistent sessions honor dedicated TTLs, cookieMaxAgeSeconds, and disable flag', () => {
  const store = new GatewaySessionStore({
    absoluteTtlMs: 10_000,
    idleTtlMs: 2_000,
    persistentAbsoluteTtlMs: 100_000,
    persistentIdleTtlMs: 20_000,
  });
  const tempId = store.create(1_000);
  const persistId = store.create(1_000, null, { persistent: true });
  assert.equal(store.cookieMaxAgeSeconds(tempId, 1_000), undefined);
  assert.equal(store.cookieMaxAgeSeconds(persistId, 1_000), 100);

  // Beyond temporary idle & absolute TTLs, the persistent session stays valid.
  assert.equal(store.verify(tempId, 4_000), null);
  assert.ok(store.verify(persistId, 15_000));
  assert.equal(store.cookieMaxAgeSeconds(persistId, 15_000), 86);
  // Activity refreshed lastSeenAt at 15_000; idle expires at 35_000.
  assert.ok(store.verify(persistId, 34_000));
  assert.equal(store.verify(persistId, 54_000), null);

  // Absolute deadline expires even with activity.
  const activePersist = store.create(60_000, null, { persistent: true });
  for (let t = 70_000; t <= 150_000; t += 10_000) {
    assert.ok(store.verify(activePersist, t));
  }
  assert.equal(store.verify(activePersist, 160_000), null);

  // Persistent sessions disabled when persistentAbsoluteTtlMs is 0.
  const disabledStore = new GatewaySessionStore({
    absoluteTtlMs: 10_000,
    idleTtlMs: 2_000,
    persistentAbsoluteTtlMs: 0,
  });
  const fallbackId = disabledStore.create(1_000, null, { persistent: true });
  assert.equal(disabledStore.cookieMaxAgeSeconds(fallbackId, 1_000), undefined);
  assert.equal(disabledStore.verify(fallbackId, 3_500), null);
});

test('GatewaySessionStore persists hashed sessions across restarts, revokes cleanly, and invalidates on token change', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rd-session-store-'));
  const storePath = path.join(dir, 'nested', 'sessions.json');
  const errors: unknown[] = [];
  try {
    const now = Date.now();
    const store1 = new GatewaySessionStore({
      storePath,
      tokenScope: 'gateway-secret-1',
      onError: err => errors.push(err),
    });
    const sessionA = store1.create(now, null, { persistent: true });
    const sessionB = store1.create(now, null, { persistent: true });
    assert.equal(errors.length, 0);
    if (process.platform !== 'win32') {
      assert.equal(statSync(storePath).mode & 0o777, 0o600);
    }
    store1.close();

    // Reload from disk with the same tokenScope.
    const store2 = new GatewaySessionStore({
      storePath,
      tokenScope: 'gateway-secret-1',
      onError: err => errors.push(err),
    });
    assert.ok(store2.verify(sessionA, now + 1000));
    assert.ok(store2.verify(sessionB, now + 1000));
    assert.equal(store2.revoke(sessionB), true);
    store2.close();

    // Revocation survives restart.
    const store3 = new GatewaySessionStore({
      storePath,
      tokenScope: 'gateway-secret-1',
      onError: err => errors.push(err),
    });
    assert.ok(store3.verify(sessionA, now + 2000));
    assert.equal(store3.verify(sessionB, now + 2000), null);
    store3.close();

    // Rotating the gateway token invalidates persisted sessions.
    const rotatedTokenStore = new GatewaySessionStore({
      storePath,
      tokenScope: 'gateway-secret-2',
      onError: err => errors.push(err),
    });
    assert.equal(rotatedTokenStore.size, 0);
    assert.equal(rotatedTokenStore.verify(sessionA, now + 3000), null);
    rotatedTokenStore.close();

    // Corrupt JSON fails gracefully via onError without throwing.
    writeFileSync(storePath, '{not-valid-json', 'utf8');
    const corruptStore = new GatewaySessionStore({
      storePath,
      tokenScope: 'gateway-secret-2',
      onError: err => errors.push(err),
    });
    assert.equal(corruptStore.size, 0);
    assert.equal(errors.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('login, logout and shutdown preserve unrelated or damaged files at the store path', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rd-session-file-'));
  const storePath = path.join(dir, 'sessions.json');
  try {
    for (const original of ['{broken', '{"settings":true}', '{"version":1,"tokenDigest":"invalid","sessions":[]}']) {
      writeFileSync(storePath, original);
      const errors: unknown[] = [];
      const store = new GatewaySessionStore({ storePath, onError: error => errors.push(error) });
      const id = store.create();
      assert.ok(store.verify(id));
      assert.ok(store.revoke(id));
      store.close();
      assert.equal(errors.length, 1);
      assert.equal(readFileSync(storePath, 'utf8'), original);
    }
    rmSync(storePath);
    const store = new GatewaySessionStore({ storePath });
    store.create();
    writeFileSync(storePath, '{"replacement":true}');
    store.create();
    store.close();
    assert.equal(readFileSync(storePath, 'utf8'), '{"replacement":true}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('switching to a temporary login survives reload without extending the original deadline', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rd-session-switch-'));
  const hour = 3_600_000;
  const now = Date.now();
  const options = { storePath: path.join(dir, 'sessions.json'), persistentAbsoluteTtlMs: 26 * hour };
  try {
    const store = new GatewaySessionStore(options);
    const old = store.create(now - 25 * hour, null, { persistent: true });
    const id = store.create(now, old, { persistent: false });
    store.close();
    const restored = new GatewaySessionStore(options);
    assert.equal(restored.cookieMaxAgeSeconds(id, now), undefined);
    assert.ok(restored.verify(id, now + 1));
    assert.equal(restored.verify(id, now + hour), null);
    restored.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('revoke throws when disk persistence fails and retries cleanly once storage recovers', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rd-session-revoke-err-'));
  const storePath = path.join(dir, 'sessions.json');
  const errors: unknown[] = [];
  try {
    const now = Date.now();
    const store = new GatewaySessionStore({
      storePath,
      tokenScope: 'gateway-secret',
      onError: err => errors.push(err),
    });
    const sessionId = store.create(now, null, { persistent: true });
    const sessionKey = store.verify(sessionId, now)!;
    let closed = 0;
    store.trackSocket(sessionKey, () => { closed++; });
    const savedSnapshot = readFileSync(storePath, 'utf8');

    // Replace the session file with a non-empty directory so renameSync fails reliably.
    rmSync(storePath);
    mkdirSync(path.join(storePath, 'blocker'), { recursive: true });

    assert.throws(() => store.revoke(sessionId), /Failed to persist session revocation/);
    assert.equal(closed, 1, 'In-memory socket is closed immediately even when disk write fails');
    assert.equal(store.verify(sessionId, now + 1000), null, 'In-memory session is removed immediately');
    assert.equal(errors.length, 1);

    // Restore the old disk snapshot and retry revocation: dirty flag must flush the deletion.
    rmSync(storePath, { recursive: true, force: true });
    writeFileSync(storePath, savedSnapshot, 'utf8');
    assert.equal(store.revoke(sessionId), false);

    const reloaded = new GatewaySessionStore({ storePath, tokenScope: 'gateway-secret' });
    assert.equal(reloaded.verify(sessionId, now + 2000), null);
    assert.equal(reloaded.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reloading persisted sessions clamps expirations to tightened TTL limits', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rd-session-clamp-'));
  const storePath = path.join(dir, 'sessions.json');
  const dayMs = 24 * 60 * 60 * 1000;
  try {
    const now = Date.now();
    const store30 = new GatewaySessionStore({
      storePath,
      tokenScope: 'gateway-secret',
      persistentAbsoluteTtlMs: 30 * dayMs,
      persistentIdleTtlMs: 14 * dayMs,
    });
    const oldSession = store30.create(now - 10 * dayMs, null, { persistent: true });
    const recentSession = store30.create(now - 2 * dayMs, null, { persistent: true });
    assert.ok(store30.verify(oldSession, now - 1000));
    assert.ok(store30.verify(recentSession, now - 1000));
    store30.close();

    // Tighten TTL from 30 days to 7 days and reload.
    const store7 = new GatewaySessionStore({
      storePath,
      tokenScope: 'gateway-secret',
      persistentAbsoluteTtlMs: 7 * dayMs,
      persistentIdleTtlMs: 7 * dayMs,
    });
    assert.equal(store7.verify(oldSession, now), null, '10-day-old session expires under 7-day limit');
    assert.ok(store7.verify(recentSession, now), '2-day-old session stays valid under 7-day limit');
    const remainingSeconds = store7.cookieMaxAgeSeconds(recentSession, now)!;
    assert.ok(remainingSeconds > 4 * 86400 && remainingSeconds <= 5 * 86400,
      `Expected remaining TTL ~5 days, got ${remainingSeconds}s`);
    store7.close();

    // Legacy record without createdAt is clamped to now + 7 days.
    const legacyParsed = JSON.parse(readFileSync(storePath, 'utf8')) as {
      version: number;
      tokenDigest: string;
      sessions: Array<{ key: string; createdAt?: number; lastSeenAt: number; expiresAt: number; persistent: boolean }>;
    };
    delete legacyParsed.sessions[0].createdAt;
    legacyParsed.sessions[0].expiresAt = now + 28 * dayMs;
    writeFileSync(storePath, JSON.stringify(legacyParsed), 'utf8');

    const storeLegacyClamped = new GatewaySessionStore({
      storePath,
      tokenScope: 'gateway-secret',
      persistentAbsoluteTtlMs: 7 * dayMs,
      persistentIdleTtlMs: 7 * dayMs,
    });
    const clampedSeconds = storeLegacyClamped.cookieMaxAgeSeconds(recentSession, now)!;
    assert.ok(clampedSeconds <= 7 * 86400);
    storeLegacyClamped.close();

    // Disabling persistent sessions drops remaining persistent records.
    const storeDisabled = new GatewaySessionStore({
      storePath,
      tokenScope: 'gateway-secret',
      persistentAbsoluteTtlMs: 0,
    });
    assert.equal(storeDisabled.verify(recentSession, now), null);
    assert.equal(storeDisabled.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
