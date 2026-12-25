import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request, Response } from 'express';
import { AppError } from '../shared/errors.ts';
import { parseRuntimeConfig } from './config.ts';
import { GatewayMetrics } from './gatewayMetrics.ts';
import { createGatewayAccess } from './httpAccess.ts';

test('HTTP auth forwards failures to next and releases admission slots', async () => {
  const config = parseRuntimeConfig({ RUSTDESK_GATEWAY_TOKEN: 'expected' });
  const access = createGatewayAccess(config, { verify: () => null }, new GatewayMetrics());
  const failure = new Error('session creation failed');
  const login = access.withAuth('token', async () => { throw failure; });

  async function attempt(token: string) {
    const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' }, body: { token } } as Request;
    const errors: unknown[] = [];
    // No Express 5 promise handling here. The middleware must forward each error itself.
    await login(req, {} as Response, (error: unknown) => errors.push(error));
    assert.equal(errors.length, 1);
    return errors[0];
  }

  // Five sequential failures must not exhaust the four concurrent slots for this IP.
  for (let i = 0; i < 3; i++) {
    const invalid = await attempt('wrong');
    assert.ok(invalid instanceof AppError);
    assert.equal(invalid.code, 'GATEWAY_TOKEN_INVALID');
    if (i < 2) assert.equal(await attempt('expected'), failure);
  }
  const limited = await attempt('expected');
  assert.ok(limited instanceof AppError);
  assert.equal(limited.code, 'RATE_LIMITED');
});
