import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getSavedPassword,
  hasSavedPassword,
  removeSavedPassword,
  setSavedPassword,
} from './passwords';

test('hasSavedPassword supports both ReadonlySet keys and legacy SavedPasswordMap', () => {
  const keySet = new Set(['id:123']);
  assert.equal(hasSavedPassword(keySet, 'id:123'), true);
  assert.equal(hasSavedPassword(keySet, 'id:456'), false);
  assert.equal(hasSavedPassword(keySet, ''), false);
  assert.equal(hasSavedPassword({ 'id:123': 'pw' }, 'id:123'), true);
  assert.equal(hasSavedPassword({ 'id:123': '' }, 'id:123'), false);
});

test('setSavedPassword, getSavedPassword, and removeSavedPassword behave immutably', () => {
  const initial = {};
  const withOne = setSavedPassword(initial, 'id:999', 'secret-1');
  assert.equal(getSavedPassword(withOne, 'id:999'), 'secret-1');
  assert.equal(getSavedPassword(withOne, 'id:missing'), '');
  assert.deepEqual(initial, {});

  assert.equal(setSavedPassword(withOne, 'id:999', 'secret-1'), withOne);

  const updated = setSavedPassword(withOne, 'id:999', 'secret-2');
  assert.equal(getSavedPassword(updated, 'id:999'), 'secret-2');

  const clearedByEmpty = setSavedPassword(updated, 'id:999', '');
  assert.equal(getSavedPassword(clearedByEmpty, 'id:999'), '');
  assert.deepEqual(clearedByEmpty, {});

  assert.equal(removeSavedPassword(clearedByEmpty, 'id:999'), clearedByEmpty);

  const multi = setSavedPassword(withOne, 'direct:127.0.0.1:21118', 'direct-pw');
  const afterRemove = removeSavedPassword(multi, 'id:999');
  assert.equal(getSavedPassword(afterRemove, 'id:999'), '');
  assert.equal(getSavedPassword(afterRemove, 'direct:127.0.0.1:21118'), 'direct-pw');
});
