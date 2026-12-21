import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_RECONNECT_DELAYS_SEC,
  computeNextReconnectAttempt,
  FIRST_STABLE_RETRY_DELAY_MS,
  formatAutoReconnectStatus,
  recoverAttemptAfterOffline,
} from './autoReconnect';

test('computeNextReconnectAttempt schedules 5 progressive backoff rounds and stops cleanly', () => {
  assert.deepEqual(AUTO_RECONNECT_DELAYS_SEC, [2, 4, 8, 12, 16]);
  // Initial failure before reaching live must not auto-reconnect
  assert.equal(computeNextReconnectAttempt(false, 0), null);

  const r1 = computeNextReconnectAttempt(true, 0);
  assert.deepEqual(r1, { attempt: 1, maxAttempts: 5, secondsLeft: 2 });

  const r2 = computeNextReconnectAttempt(false, 1);
  assert.deepEqual(r2, { attempt: 2, maxAttempts: 5, secondsLeft: 4 });

  const r3 = computeNextReconnectAttempt(false, 2);
  assert.deepEqual(r3, { attempt: 3, maxAttempts: 5, secondsLeft: 8 });

  const r4 = computeNextReconnectAttempt(false, 3);
  assert.deepEqual(r4, { attempt: 4, maxAttempts: 5, secondsLeft: 12 });

  const r5 = computeNextReconnectAttempt(false, 4);
  assert.deepEqual(r5, { attempt: 5, maxAttempts: 5, secondsLeft: 16 });

  assert.equal(computeNextReconnectAttempt(true, 1)?.attempt, 2, 'a short login keeps its retry budget');
  assert.equal(computeNextReconnectAttempt(true, 5), null);
  // Exhausted after attempt 5
  assert.equal(computeNextReconnectAttempt(false, 5), null);
});

test('recoverAttemptAfterOffline replenishes retry budget only after an actual offline drop', () => {
  assert.equal(recoverAttemptAfterOffline(4, true), 1);
  assert.equal(recoverAttemptAfterOffline(1, true), 1);
  assert.equal(recoverAttemptAfterOffline(0, true), 0);
  // Already-online event must preserve progression (e.g. 1 -> 2 -> 3)
  assert.equal(recoverAttemptAfterOffline(3, false), 3);
});

test('formatAutoReconnectStatus formats countdown and active dialing text in en and zh', () => {
  assert.equal(FIRST_STABLE_RETRY_DELAY_MS, 400);
  assert.equal(
    formatAutoReconnectStatus('zh', { attempt: 1, maxAttempts: 5, secondsLeft: 0 }),
    '正在重连… (1/5)',
  );
  assert.equal(
    formatAutoReconnectStatus('en', { attempt: 1, maxAttempts: 5, secondsLeft: 0 }),
    'Reconnecting… (1/5)',
  );
  assert.equal(
    formatAutoReconnectStatus('zh', { attempt: 1, maxAttempts: 5, secondsLeft: 2 }),
    '2 秒后自动重连 (1/5)',
  );
  assert.equal(
    formatAutoReconnectStatus('en', { attempt: 2, maxAttempts: 5, secondsLeft: 4 }),
    'Reconnecting in 4s (2/5)',
  );
  assert.equal(
    formatAutoReconnectStatus('zh', { attempt: 2, maxAttempts: 5, dialing: true }),
    '正在重连… (2/5)',
  );
  assert.equal(
    formatAutoReconnectStatus('en', { attempt: 2, maxAttempts: 5, dialing: true }),
    'Reconnecting… (2/5)',
  );
});
