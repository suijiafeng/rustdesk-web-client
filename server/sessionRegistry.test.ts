import assert from 'node:assert/strict';
import test from 'node:test';
import { GatewaySessionRegistry, buildSessionTargetKey } from './sessionRegistry.ts';

test('buildSessionTargetKey normalizes ID and direct targets and separates desktop from file sessions', () => {
  assert.equal(
    buildSessionTargetKey({ kind: 'desktop', mode: 'id', peerId: '123 456 789', idServer: 'ID.Example.Test ' }),
    'desktop:id:123456789|id.example.test',
  );
  assert.equal(
    buildSessionTargetKey({ kind: 'file', mode: 'id', peerId: '123456789', idServer: 'id.example.test' }),
    'file:id:123456789|id.example.test',
  );
  assert.equal(
    buildSessionTargetKey({ kind: 'desktop', mode: 'direct', host: '192.168.1.10 ', port: 21118 }),
    'desktop:direct:192.168.1.10:21118',
  );
  assert.equal(buildSessionTargetKey({ kind: 'desktop', mode: 'id', peerId: '   ' }), null);
  assert.equal(buildSessionTargetKey({ kind: 'desktop', mode: 'direct', host: '', port: 21118 }), null);
});

test('GatewaySessionRegistry closes only the same clientId stale session on reconnect', () => {
  const registry = new GatewaySessionRegistry();
  const closed: string[] = [];

  const target = buildSessionTargetKey({ kind: 'desktop', mode: 'id', peerId: '123456789', idServer: '' })!;
  const fileTarget = buildSessionTargetKey({ kind: 'file', mode: 'id', peerId: '123456789', idServer: '' })!;

  const releaseFirst = registry.claim(target, 'clientA12345', () => closed.push('A-desktop-1'), 1);
  const releaseFile = registry.claim(fileTarget, 'clientA12345', () => closed.push('A-file-1'), 1);
  const releaseOther = registry.claim(target, 'clientB67890', () => closed.push('B-desktop-1'), 1);
  assert.ok(releaseFirst && releaseFile && releaseOther);
  assert.equal(registry.size, 3);

  // Reconnect from clientA with a higher seq replaces A-desktop-1 without touching A-file-1 or B-desktop-1.
  const releaseSecond = registry.claim(target, 'clientA12345', () => closed.push('A-desktop-2'), 2);
  assert.ok(releaseSecond);
  assert.deepEqual(closed, ['A-desktop-1']);
  assert.equal(registry.size, 3);

  // Delayed out-of-order or duplicate connect (seq <= 2 arriving after seq 2) is rejected without closing A-desktop-2.
  assert.equal(registry.claim(target, 'clientA12345', () => closed.push('A-desktop-dup'), 2), null);
  const stale = registry.claim(target, 'clientA12345', () => closed.push('A-desktop-stale'), 1);
  assert.equal(stale, null);
  assert.deepEqual(closed, ['A-desktop-1']);
  assert.equal(registry.size, 3);

  // Late release from the replaced session must not evict the new session.
  releaseFirst();
  assert.equal(registry.size, 3);

  releaseSecond();
  // Even after seq 2 closes, a delayed seq 1 arriving within the TTL is still rejected.
  assert.equal(registry.claim(target, 'clientA12345', () => closed.push('A-desktop-stale-2'), 1), null);

  releaseFile();
  releaseOther();
  assert.equal(registry.size, 0);
});
