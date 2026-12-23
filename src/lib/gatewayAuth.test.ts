// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchGatewayAuthStatus, loginGateway, supportsPersistentSession } from './gatewayAuth';
import { formatConnectionError } from './errors';

test('a stalled gateway login times out without blaming the device password', async t => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  t.mock.method(globalThis, 'fetch', (_url: string, { signal }: { signal: AbortSignal }) =>
    new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  const request = loginGateway('test-token', { signal: new AbortController().signal });
  deadline.abort();
  const result = await request;
  assert.equal(result.ok, false);
  assert.ok(result.error);
  assert.equal(result.error.code, 'TIMEOUT');
  assert.match(formatConnectionError('zh', result.error).message, /网关/);
  assert.match(formatConnectionError('en', result.error).message, /gateway/i);
});

test('supportsPersistentSession requires a positive integer day count', () => {
  assert.equal(supportsPersistentSession(undefined), false);
  assert.equal(supportsPersistentSession(0), false);
  assert.equal(supportsPersistentSession(-1), false);
  assert.equal(supportsPersistentSession(1.5), false);
  assert.equal(supportsPersistentSession(30), true);
});

test('loginGateway omits remember unless explicitly true so legacy gateways never reject it', async () => {
  const originalFetch = globalThis.fetch;
  const bodies: string[] = [];
  globalThis.fetch = (async (_input, init) => {
    bodies.push(String(init?.body ?? ''));
    return Response.json({ ok: true, authenticated: true });
  }) as typeof fetch;

  try {
    await loginGateway('tok-default');
    await loginGateway('tok-false', { remember: false });
    await loginGateway('tok-true', { remember: true });
    assert.deepEqual(bodies, [
      JSON.stringify({ token: 'tok-default' }),
      JSON.stringify({ token: 'tok-false' }),
      JSON.stringify({ token: 'tok-true', remember: true }),
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchGatewayAuthStatus preserves legacy status without persistentSessionDays and parses valid values', async () => {
  const originalFetch = globalThis.fetch;
  let payload: unknown = { authRequired: true, authenticated: false };
  globalThis.fetch = (async () => Response.json(payload)) as typeof fetch;

  try {
    assert.deepEqual(await fetchGatewayAuthStatus(), {
      authRequired: true,
      authenticated: false,
    });

    payload = { authRequired: true, authenticated: true, persistentSessionDays: 30 };
    assert.deepEqual(await fetchGatewayAuthStatus(), {
      authRequired: true,
      authenticated: true,
      persistentSessionDays: 30,
    });

    payload = { authRequired: true, authenticated: false, persistentSessionDays: 0 };
    assert.deepEqual(await fetchGatewayAuthStatus(), {
      authRequired: true,
      authenticated: false,
      persistentSessionDays: 0,
    });

    payload = { authRequired: true, authenticated: false, persistentSessionDays: -5 };
    assert.deepEqual(await fetchGatewayAuthStatus(), {
      authRequired: true,
      authenticated: false,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
