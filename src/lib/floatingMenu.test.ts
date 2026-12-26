import assert from 'node:assert/strict';
import test from 'node:test';
import { clampToolbarX } from './floatingMenu';

test('clampToolbarX constrains desktop handle ratio within safe bounds', () => {
  assert.equal(clampToolbarX(0.5), 0.5);
  assert.equal(clampToolbarX(-0.2), 0.12);
  assert.equal(clampToolbarX(1.5), 0.88);
  assert.equal(clampToolbarX(Number.NaN), 0.5);
});
