// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { encodeRendezvous } from '../shared/protos.ts';
import { parseRuntimeConfig, setRuntimeConfig } from './config.ts';
import { canStartUdpHelper, probeUdpMapping, readExactly } from './udpPunch.ts';

function limits(binary: string, rate = 60) {
  return setRuntimeConfig(parseRuntimeConfig({
    NODE_ENV: 'test', RUSTDESK_ENABLE_UDP_PUNCH: 'true', RUSTDESK_UDP_KCP_BIN: binary,
    RUSTDESK_UDP_KCP_CONCURRENCY: '1', RUSTDESK_UDP_KCP_STARTS_PER_MINUTE: String(rate),
  }));
}

const probe = () => probeUdpMapping('127.0.0.1', 21116, AbortSignal.timeout(3_000));

test('a missing helper releases its slot but consumes a launch until the rolling minute expires', async t => {
  let now = 100_000;
  t.mock.method(performance, 'now', () => now);
  t.after(limits(join(tmpdir(), 'missing-udp-helper-' + process.pid), 2));
  await assert.rejects(probe(), /failed to start/);
  await t.waitFor(() => assert.ok(canStartUdpHelper()));
  now += 1000;
  await assert.rejects(probe(), /failed to start/);
  now += 58_999;
  assert.equal(canStartUdpHelper(), false);
  await assert.rejects(probe(), /unavailable/);
  now++;
  await t.waitFor(() => assert.ok(canStartUdpHelper()));
});

test('a stuck helper holds one slot through shutdown and is reaped even if it ignores SIGTERM', {
  skip: process.platform === 'win32', timeout: 6_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'udp-helper-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'test-helper.cjs');
  const response = encodeRendezvous({ test_nat_response: { port: 53000 } });
  await writeFile(file, [
    '#!' + process.execPath,
    "process.on('SIGTERM', () => {});",
    "process.stdin.once('data', () => process.stdout.write(Buffer.from([" + [0, response.length, ...response] + "])));",
    'setTimeout(() => process.exit(1), 10_000);',
  ].join('\n'), { mode: 0o700 });
  t.after(limits(file));
  const mapping = await probe();
  t.after(mapping.close);
  assert.equal(mapping.mappedPort, 53000);
  await assert.rejects(probe(), /unavailable/);
  mapping.close();
  mapping.close();
  assert.equal(canStartUdpHelper(), false);
  await t.waitFor(() => assert.ok(canStartUdpHelper()), { timeout: 3_000 });
});

test('readExactly rejects a short EOF read instead of returning truncated bytes', async () => {
  const pipe = Duplex.from(async function* () {
    yield Buffer.of(0x12);
  }());
  await assert.rejects(readExactly(pipe, 2, AbortSignal.timeout(1_000)), /UDP mapping probe failed/);
});
