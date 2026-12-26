import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeManualRefresh } from './manualRefresh.ts';

function marker(value: string | null) {
  let raw = value;
  return { getItem: () => raw, removeItem() { raw = null; } };
}

test('manual refresh feedback reflects the loaded build time and is consumed once', () => {
  const fresh = () => marker(JSON.stringify({ builtAt: 100, requestedAt: 200 }));
  const storage = fresh();
  assert.equal(consumeManualRefresh(storage, 101, 300), 'pwaRefreshUpdated');
  assert.equal(consumeManualRefresh(storage, 101, 301), null);
  assert.equal(consumeManualRefresh(fresh(), 100, 300), 'pwaRefreshComplete');
  assert.equal(consumeManualRefresh(fresh(), 99, 300), 'pwaRefreshComplete');
  assert.equal(consumeManualRefresh(fresh(), NaN, 300), 'pwaRefreshComplete');
  assert.equal(consumeManualRefresh(marker(null), 101, 300), null, 'ordinary refresh has no feedback');
});

test('invalid, expired, future and inaccessible markers never report an update', () => {
  for (const value of [null, '', 'invalid', 'null', '{"builtAt":0,"requestedAt":200}',
    '{"builtAt":100,"requestedAt":0}', '{"builtAt":100,"requestedAt":301}', '{"builtAt":100,"requestedAt":1}']) {
    const storage = marker(value);
    assert.equal(consumeManualRefresh(storage, 101, 61_000), null);
  }
  assert.equal(consumeManualRefresh(marker('{"builtAt":100,"requestedAt":301}'), 101, 300), null);
  assert.equal(consumeManualRefresh({ getItem() { throw new Error('Storage denied'); }, removeItem() {} }, 101, 300), null);
});
