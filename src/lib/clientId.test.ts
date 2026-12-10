import assert from 'node:assert/strict';
import test from 'node:test';
import { formatRustDeskClientId, sanitizeClientId, sanitizeClientSeq } from '../../shared/clientId';
import { getClientId, nextClientSeq } from './clientId';

test('sanitizeClientId and formatRustDeskClientId validate and shorten client IDs safely', () => {
  assert.equal(sanitizeClientId('a1b2c3d4e5f6'), 'a1b2c3d4e5f6');
  assert.equal(sanitizeClientId('  ab_12-CD  '), 'ab_12-CD');
  assert.equal(sanitizeClientId('abc'), undefined);
  assert.equal(sanitizeClientId('bad id!'), undefined);
  assert.equal(sanitizeClientId(12345), undefined);

  assert.equal(formatRustDeskClientId('a1b2c3d4e5f6'), 'web-a1b2c3d4');
  assert.equal(formatRustDeskClientId('bad id!'), 'web-client');
  assert.equal(formatRustDeskClientId(undefined), 'web-client');
});

test('getClientId returns a stable valid ID and nextClientSeq increments monotonically', () => {
  const first = getClientId();
  const second = getClientId();
  assert.equal(first, second);
  assert.ok(sanitizeClientId(first));

  const seq1 = nextClientSeq();
  const seq2 = nextClientSeq();
  assert.equal(seq2, seq1 + 1);
  assert.equal(sanitizeClientSeq(seq2), seq2);
  assert.equal(sanitizeClientSeq(0), undefined);
  assert.equal(sanitizeClientSeq(-1), undefined);
  assert.equal(sanitizeClientSeq(1.5), undefined);
  assert.equal(sanitizeClientSeq('2'), undefined);
});
