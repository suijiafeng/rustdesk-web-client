import assert from 'node:assert/strict';
import test from 'node:test';
import type { ClientMessage } from './protocol';
import {
  PRIVACY_TIMEOUT_MS,
  createSessionPrivacyController,
  createPrivacyLockIntent,
  type SessionPrivacyState,
} from './sessionPrivacy';

function setup(overrides: Partial<{
  live: boolean;
  allowed: boolean;
  viewOnly: boolean;
  socketOpen: boolean;
  send: (message: ClientMessage) => boolean;
}> = {}) {
  const flags = {
    live: true,
    allowed: true,
    viewOnly: false,
    socketOpen: true,
    ...overrides,
  };
  const sent: ClientMessage[] = [];
  const tips: Array<{ message: unknown; error: boolean; cause?: unknown }> = [];
  const changes: SessionPrivacyState[] = [];
  const lockIntent = createPrivacyLockIntent();
  const controller = createSessionPrivacyController({
    lockIntent,
    isLive: () => flags.live,
    isAllowed: () => flags.allowed,
    isViewOnly: () => flags.viewOnly,
    isSocketOpen: () => flags.socketOpen,
    send: (msg) => {
      sent.push(msg);
      return overrides.send ? overrides.send(msg) : true;
    },
    notify: (message, error = false, cause) => tips.push({ message, error, cause }),
    onChange: (state) => changes.push(state),
  });
  return { flags, sent, tips, changes, controller, lockIntent };
}

test('privacy toggle sends request, enters pending, ignores duplicates, and applies server result', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = setup();

  assert.equal(f.controller.toggle(), true);
  assert.deepEqual(f.sent, [{ type: 'privacy', enabled: true }]);
  assert.deepEqual(f.controller.getState(), { enabled: false, pending: true });
  assert.deepEqual(f.tips, [], 'The switch shows the pending state inline');

  // Duplicate clicks while pending are ignored.
  assert.equal(f.controller.toggle(), false);
  assert.equal(f.sent.length, 1);

  f.controller.handleResult({ enabled: true, failed: false });
  assert.deepEqual(f.controller.getState(), { enabled: true, pending: false });
  assert.deepEqual(f.tips.at(-1), { message: 'privacyOn', error: false, cause: undefined });

  // Timeout must not fire after server replied.
  t.mock.timers.tick(PRIVACY_TIMEOUT_MS + 1000);
  assert.equal(f.tips.length, 1);

  // Next toggle disables privacy.
  assert.equal(f.controller.toggle(), true);
  assert.deepEqual(f.sent.at(-1), { type: 'privacy', enabled: false });
  f.controller.handleResult({ enabled: false, failed: false });
  assert.deepEqual(f.controller.getState(), { enabled: false, pending: false });
  assert.deepEqual(f.tips.at(-1), { message: 'privacyOff', error: false, cause: undefined });
});

test('privacy timeout clears pending and notifies error', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = setup();

  assert.equal(f.controller.toggle(), true);
  t.mock.timers.tick(PRIVACY_TIMEOUT_MS - 1);
  assert.equal(f.controller.getState().pending, true);

  t.mock.timers.tick(1);
  assert.deepEqual(f.controller.getState(), { enabled: false, pending: false });
  assert.deepEqual(f.tips.at(-1), { message: 'privacyFailed', error: true, cause: undefined });
});

test('privacy send failure (false, throw, or closed socket) rolls back immediately with error tip', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  // 1. send returns false synchronously
  const returnedFalse = setup({ send: () => false });
  assert.equal(returnedFalse.controller.toggle(), false);
  assert.deepEqual(returnedFalse.controller.getState(), { enabled: false, pending: false });
  assert.deepEqual(returnedFalse.tips, [{ message: 'privacyFailed', error: true, cause: undefined }]);
  t.mock.timers.tick(PRIVACY_TIMEOUT_MS + 1000);
  assert.equal(returnedFalse.tips.length, 1, 'no delayed timeout tip after sync failure');

  // 2. send throws synchronously
  const boom = new Error('broken pipe');
  const threw = setup({
    send: () => { throw boom; },
  });
  assert.equal(threw.controller.toggle(), false);
  assert.deepEqual(threw.controller.getState(), { enabled: false, pending: false });
  assert.deepEqual(threw.tips, [{ message: 'privacyFailed', error: true, cause: boom }]);
  t.mock.timers.tick(PRIVACY_TIMEOUT_MS + 1000);
  assert.equal(threw.tips.length, 1);

  // 3. socket is null / not OPEN
  const closed = setup({ socketOpen: false });
  assert.equal(closed.controller.toggle(), false);
  assert.deepEqual(closed.sent, []);
  assert.deepEqual(closed.controller.getState(), { enabled: false, pending: false });
  assert.deepEqual(closed.tips, [{ message: 'privacyFailed', error: true, cause: undefined }]);
  t.mock.timers.tick(PRIVACY_TIMEOUT_MS + 1000);
  assert.equal(closed.tips.length, 1);
});

test('privacy toggle guards block non-live, disallowed, and view-only sessions', () => {
  for (const overrides of [
    { live: false },
    { allowed: false },
    { viewOnly: true },
  ]) {
    const f = setup(overrides);
    assert.equal(f.controller.toggle(), false);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.tips, []);
    assert.deepEqual(f.controller.getState(), { enabled: false, pending: false });
  }
});

test('disconnect reset cancels pending timer, resets enabled state, and ignores late results', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = setup();

  assert.equal(f.controller.toggle(), true);
  f.controller.handleResult({ enabled: true, failed: false });
  assert.equal(f.controller.getState().enabled, true);

  // Start another toggle then disconnect before response arrives.
  assert.equal(f.controller.toggle(), true);
  assert.equal(f.controller.getState().pending, true);
  f.flags.live = false;
  f.controller.reset();
  assert.deepEqual(f.controller.getState(), { enabled: false, pending: false });

  // Late response after disconnect is ignored.
  const tipCount = f.tips.length;
  f.controller.handleResult({ enabled: false, failed: false });
  assert.equal(f.tips.length, tipCount);
  assert.deepEqual(f.controller.getState(), { enabled: false, pending: false });

  // Pending timer was cancelled and must not fire after 15s.
  t.mock.timers.tick(PRIVACY_TIMEOUT_MS + 1000);
  assert.equal(f.tips.length, tipCount);
});

test('revoking privacy permission cancels pending wait without lying about enabled state', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = setup();

  assert.equal(f.controller.toggle(), true);
  f.controller.handleResult({ enabled: true, failed: false });
  assert.equal(f.controller.toggle(), true);
  assert.deepEqual(f.controller.getState(), { enabled: true, pending: true });

  f.controller.handlePermission(true);
  assert.equal(f.controller.getState().pending, true);

  f.controller.handlePermission(false);
  assert.deepEqual(f.controller.getState(), { enabled: true, pending: false });

  const tipCount = f.tips.length;
  t.mock.timers.tick(PRIVACY_TIMEOUT_MS + 1000);
  assert.equal(f.tips.length, tipCount);
});

test('failed server result preserves boolean enabled payload when provided and clears pending', () => {
  const f = setup();
  assert.equal(f.controller.toggle(), true);
  f.controller.handleResult({ failed: true });
  assert.deepEqual(f.controller.getState(), { enabled: false, pending: false });
  assert.deepEqual(f.tips.at(-1), { message: 'privacyFailed', error: true, cause: undefined });

  assert.equal(f.controller.toggle(), true);
  f.controller.handleResult({ enabled: true, failed: true });
  assert.deepEqual(f.controller.getState(), { enabled: true, pending: false });
  assert.deepEqual(f.tips.at(-1), { message: 'privacyFailed', error: true, cause: undefined });
});

test('synchronous server resolution inside send only reports the final result', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const holder: { controller?: ReturnType<typeof createSessionPrivacyController> } = {};
  const f = setup({
    send: () => {
      holder.controller?.handleResult({ enabled: true, failed: false });
      return true;
    },
  });
  holder.controller = f.controller;

  assert.equal(f.controller.toggle(), true);
  assert.deepEqual(f.controller.getState(), { enabled: true, pending: false });
  assert.deepEqual(f.tips, [{ message: 'privacyOn', error: false, cause: undefined }]);
  t.mock.timers.tick(PRIVACY_TIMEOUT_MS + 1000);
  assert.equal(f.tips.length, 1);
});

test('non-failed result without enabled field keeps tip consistent with existing state', () => {
  const f = setup();
  assert.equal(f.controller.toggle(), true);
  f.controller.handleResult({ enabled: true, failed: false });
  assert.deepEqual(f.controller.getState(), { enabled: true, pending: false });

  assert.equal(f.controller.toggle(), true);
  f.controller.handleResult({ failed: false });
  assert.deepEqual(f.controller.getState(), { enabled: true, pending: false });
  assert.deepEqual(f.tips.at(-1), { message: 'privacyOn', error: false, cause: undefined });
});

test('synchronous reset inside send suppresses privacyFailed and leaves no timer', (t) => {
  const setTimeoutSpy = t.mock.method(globalThis, 'setTimeout');
  const holder: { controller?: ReturnType<typeof createSessionPrivacyController> } = {};
  const f = setup({
    send: () => {
      holder.controller?.reset();
      return false;
    },
  });
  holder.controller = f.controller;

  assert.equal(f.controller.toggle(), false);
  assert.deepEqual(f.controller.getState(), { enabled: false, pending: false });
  assert.deepEqual(f.tips, []);
  assert.equal(setTimeoutSpy.mock.callCount(), 0);
});

test('synchronous send failure does not allocate a timeout timer', (t) => {
  const setTimeoutSpy = t.mock.method(globalThis, 'setTimeout');
  const returnedFalse = setup({ send: () => false });
  assert.equal(returnedFalse.controller.toggle(), false);
  assert.equal(setTimeoutSpy.mock.callCount(), 0);

  const threw = setup({ send: () => { throw new Error('boom'); } });
  assert.equal(threw.controller.toggle(), false);
  assert.equal(setTimeoutSpy.mock.callCount(), 0);
});

test('privacy lock intent survives UI reset/reconnect without becoming a global setting', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = setup();
  assert.equal(f.lockIntent.isArmed(), false);
  f.controller.toggle();
  assert.equal(f.lockIntent.isArmed(), true);
  t.mock.timers.tick(PRIVACY_TIMEOUT_MS);
  assert.equal(f.lockIntent.isArmed(), true, 'timeout is not a definitive rejection');
  f.controller.reset();
  assert.equal(f.lockIntent.isArmed(), true, 'same-session reconnect preserves host lock intent');
  f.controller.toggle();
  f.controller.handleResult({ enabled: false, failed: true, lockRelease: 'rejected' });
  assert.equal(f.lockIntent.isArmed(), true, 'a later rejected request cannot prove earlier ambiguous privacy off');
  assert.equal(f.sent.at(-1)?.type, 'privacy');
  f.controller.handleResult({ enabled: true, failed: false });
  f.controller.toggle();
  f.controller.handleResult({ enabled: false, failed: false, lockRelease: 'off' });
  assert.equal(f.lockIntent.isArmed(), false);
  assert.deepEqual(f.sent.at(-1), { type: 'lockAfterSessionEnd', enabled: false });
  f.lockIntent.arm();
  f.lockIntent.reset();
  assert.equal(f.lockIntent.isArmed(), false, 'a separate new session resets the transient override');
});

test('definitive initial rejection and explicit off clear only transient lock intent', () => {
  const f = setup();
  f.controller.toggle();
  f.controller.handleResult({ enabled: false, failed: true, lockRelease: 'rejected' });
  assert.deepEqual(f.sent.at(-1), { type: 'lockAfterSessionEnd', enabled: false });
  f.controller.toggle();
  f.controller.handleResult({ enabled: true, failed: false });
  f.controller.toggle();
  f.controller.handleResult({ enabled: false, failed: false, lockRelease: 'off' });
  assert.deepEqual(f.sent.at(-1), { type: 'lockAfterSessionEnd', enabled: false });
});

test('intermediate OFF while enabling privacy cannot release or settle lock intent', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = setup();
  f.controller.toggle();
  f.controller.handleResult({ enabled: false, failed: false, lockRelease: 'off' });
  assert.equal(f.controller.getState().pending, true);
  assert.equal(f.lockIntent.isArmed(), true);
  assert.deepEqual(f.sent, [{ type: 'privacy', enabled: true }]);
  f.controller.handleResult({ enabled: true, failed: false });
  assert.equal(f.controller.getState().enabled, true);
  assert.equal(f.lockIntent.isArmed(), true);
  f.controller.toggle();
  f.controller.handleResult({ enabled: false, failed: false, lockRelease: 'off' });
  assert.equal(f.lockIntent.isArmed(), false);
  assert.deepEqual(f.sent.at(-1), { type: 'lockAfterSessionEnd', enabled: false });
});

test('definitively unsent privacy request restores only the new intent', () => {
  const f = setup({send: () => false});
  f.controller.toggle();
  assert.equal(f.lockIntent.isArmed(), false);
  f.lockIntent.arm();
  f.controller.toggle();
  assert.equal(f.lockIntent.isArmed(), true, 'previous ambiguity must remain armed');
});

test('synchronous throw while enabling privacy rolls back lockIntent', () => {
  const f = setup({ send: () => { throw new Error('socket failure'); } });
  assert.equal(f.controller.toggle(), false);
  assert.equal(f.lockIntent.isArmed(), false);
  assert.equal(f.lockIntent.isOpening(), false);
});
