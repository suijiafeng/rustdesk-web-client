// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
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

test('redactLog scrubs gateway session cookies', () => {
  const line = `rejected cookie: ${GATEWAY_SESSION_COOKIE}=super-secret-session-id`;
  assert.equal(redactLog(line).includes('super-secret-session-id'), false);
});
