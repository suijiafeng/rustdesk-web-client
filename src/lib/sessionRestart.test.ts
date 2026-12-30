import assert from 'node:assert/strict';
import test from 'node:test';
import type { ClientMessage } from './protocol';
import type { ConnectRequest } from '../types';
import {
  RESTART_DEADLINE_MS,
  RESTART_REQUEST_TIMEOUT_MS,
  RESTART_RETRY_DELAY_MS,
  createSessionRestartController,
  type RestartState,
} from './sessionRestart';

function setup(overrides: Partial<{
  allowed: boolean;
  socketOpen: boolean;
  getPhase: () => 'live' | 'idle' | 'connecting' | 'error';
  reconnectRequest: ConnectRequest | null;
  send: (message: ClientMessage) => boolean;
}> = {}) {
  const flags = {
    allowed: true,
    socketOpen: true,
    reconnectRequest: { mode: 'id' as const, peerId: '123456789' } as ConnectRequest | null,
    ...overrides,
  };
  const sent: ClientMessage[] = [];
  const retries: ConnectRequest[] = [];
  const events: Array<[string, ...unknown[]]> = [];
  const changes: RestartState[] = [];
  const controller = createSessionRestartController({
    isAllowed: () => flags.allowed,
    isSocketOpen: () => flags.socketOpen,
    getPhase: overrides.getPhase,
    getReconnectRequest: () => flags.reconnectRequest,
    send: (msg) => {
      sent.push(msg);
      return overrides.send ? overrides.send(msg) : true;
    },
    onRetry: (req) => retries.push(req),
    cancelRetry: () => events.push(['cancelRetry']),
    onAccepted: () => events.push(['accepted']),
    onFailed: (reason, cause) => events.push(['failed', reason, cause]),
    onTimeout: (stage) => events.push(['timeout', stage]),
    onChange: (state) => changes.push(state),
  });
  return { flags, sent, retries, events, changes, controller };
}

test('restart request transitions to waiting on disconnect, retries every 5s without resetting timer, and ends at deadline', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = setup();

  assert.equal(f.controller.request(), true);
  assert.deepEqual(f.sent, [{ type: 'restart' }]);
  assert.equal(f.controller.getState(), 'requested');
  assert.deepEqual(f.events, [['accepted']]);

  // Duplicate request is ignored while active.
  assert.equal(f.controller.request(), false);
  assert.equal(f.sent.length, 1);

  // Host drops connection while restarting -> transitions to waiting and starts 5s retry timer.
  f.controller.syncPhase('error');
  assert.equal(f.controller.getState(), 'waiting');

  // Re-syncing while already waiting/error or switching error -> idle must NOT reset the 5s retry timer.
  t.mock.timers.tick(3000);
  f.controller.syncPhase('error');
  f.controller.syncPhase('idle');
  t.mock.timers.tick(1999);
  assert.equal(f.retries.length, 0);
  t.mock.timers.tick(1);
  assert.equal(f.retries.length, 1);
  assert.equal(f.retries[0].peerId, '123456789');

  // Retry starts connecting (cancels retry timer), fails again, and schedules a fresh 5s retry.
  f.controller.syncPhase('connecting');
  t.mock.timers.tick(10_000);
  assert.equal(f.retries.length, 1);
  f.controller.syncPhase('error');
  t.mock.timers.tick(RESTART_RETRY_DELAY_MS);
  assert.equal(f.retries.length, 2);

  // Advancing past the total 180s deadline ends waiting and emits timeout('waiting').
  const remaining = Math.max(0, f.controller.getDeadline() - Date.now());
  t.mock.timers.tick(remaining);
  assert.equal(f.controller.getState(), null);
  assert.equal(f.controller.getDeadline(), 0);
  assert.deepEqual(f.events.at(-1), ['timeout', 'waiting']);
});

test('restart deadline cancels an outstanding login exactly once before reporting timeout', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let phase: 'live' | 'error' | 'connecting' = 'live';
  const f = setup({ getPhase: () => phase });
  f.controller.request();
  phase = 'error';
  f.controller.syncPhase(phase);
  t.mock.timers.tick(RESTART_RETRY_DELAY_MS);
  assert.equal(f.retries.length, 1);
  phase = 'connecting';
  f.controller.syncPhase(phase);
  t.mock.timers.tick(RESTART_DEADLINE_MS - RESTART_RETRY_DELAY_MS);
  assert.equal(f.controller.getState(), null);
  t.mock.timers.tick(RESTART_DEADLINE_MS);
  assert.deepEqual(f.events, [['accepted'], ['cancelRetry'], ['timeout', 'waiting']]);
  assert.equal(f.retries.length, 1);
});

test('a late login cannot clear the restart deadline before the timer runs', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = setup({ getPhase: () => 'connecting' });
  f.controller.request();
  f.controller.syncPhase('error');
  t.mock.timers.tick(RESTART_RETRY_DELAY_MS);
  f.controller.syncPhase('connecting');
  assert.equal(f.controller.expireRetryIfOverdue(), false);
  t.mock.timers.setTime(f.controller.getDeadline() + 1);
  assert.equal(f.controller.expireRetryIfOverdue(), true);
  t.mock.timers.tick(1);
  assert.equal(f.controller.getState(), null);
  assert.deepEqual(f.events, [['accepted'], ['cancelRetry'], ['timeout', 'waiting']]);
});

test('a disconnect after the request deadline does not start a restart retry', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = setup();
  f.controller.request();
  t.mock.timers.setTime(Date.now() + RESTART_REQUEST_TIMEOUT_MS);
  f.controller.syncPhase('error');
  t.mock.timers.tick(RESTART_RETRY_DELAY_MS);
  assert.deepEqual(f.events, [['accepted'], ['timeout', 'requested']]);
  assert.equal(f.retries.length, 0);
});

test('restart requested times out after 45s if host never disconnects', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = setup();

  assert.equal(f.controller.request(), true);
  t.mock.timers.tick(RESTART_REQUEST_TIMEOUT_MS - 1);
  assert.equal(f.controller.getState(), 'requested');

  t.mock.timers.tick(1);
  assert.equal(f.controller.getState(), null);
  assert.deepEqual(f.events.at(-1), ['timeout', 'requested']);
  assert.equal(f.retries.length, 0);
});

test('restart send failure (false, throw, or closed socket) rolls back immediately and skips menu accept', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });

  const returnedFalse = setup({ send: () => false });
  assert.equal(returnedFalse.controller.request(), false);
  assert.equal(returnedFalse.controller.getState(), null);
  assert.equal(returnedFalse.controller.getDeadline(), 0);
  assert.deepEqual(returnedFalse.events, [['failed', 'sendFailed', undefined]]);
  t.mock.timers.tick(RESTART_DEADLINE_MS);
  assert.equal(returnedFalse.events.length, 1);

  const boom = new Error('socket closed');
  const threw = setup({ send: () => { throw boom; } });
  assert.equal(threw.controller.request(), false);
  assert.equal(threw.controller.getState(), null);
  assert.deepEqual(threw.events, [['failed', 'sendFailed', boom]]);

  const closed = setup({ socketOpen: false });
  assert.equal(closed.controller.request(), false);
  assert.deepEqual(closed.sent, []);
  assert.equal(closed.controller.getState(), null);
  assert.deepEqual(closed.events, [['failed', 'sendFailed', undefined]]);
});

test('restart cancel clears waiting and deadline timers immediately', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = setup();

  assert.equal(f.controller.request(), true);
  f.controller.syncPhase('error');
  assert.equal(f.controller.getState(), 'waiting');

  f.controller.cancel();
  assert.equal(f.controller.getState(), null);
  assert.equal(f.controller.getDeadline(), 0);

  t.mock.timers.tick(RESTART_DEADLINE_MS + RESTART_RETRY_DELAY_MS);
  assert.equal(f.retries.length, 0);
  assert.deepEqual(f.events, [['accepted']]);
});

test('restartResult(false) cancels active requested attempt and ignores stale results', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = setup();

  // Stale result before any request is ignored.
  f.controller.handleResult(false);
  assert.deepEqual(f.events, []);

  assert.equal(f.controller.request(), true);
  f.controller.handleResult(true);
  assert.equal(f.controller.getState(), 'requested');

  f.controller.handleResult(false);
  assert.equal(f.controller.getState(), null);
  assert.deepEqual(f.events.at(-1), ['failed', 'sendFailed', undefined]);

  // Duplicate result after rollback is ignored.
  f.controller.handleResult(false);
  assert.equal(f.events.length, 2);

  // Result arriving after transition to waiting is ignored.
  assert.equal(f.controller.request(), true);
  f.controller.syncPhase('error');
  assert.equal(f.controller.getState(), 'waiting');
  const eventCount = f.events.length;
  f.controller.handleResult(false);
  assert.equal(f.controller.getState(), 'waiting');
  assert.equal(f.events.length, eventCount);

  f.controller.cancel();
  t.mock.timers.tick(RESTART_DEADLINE_MS);
  assert.equal(f.events.length, eventCount);
});

test('synchronous restartResult(false) and send failure inside request skip accept and timers', (t) => {
  const setTimeoutSpy = t.mock.method(globalThis, 'setTimeout');

  const returnedFalse = setup({ send: () => false });
  assert.equal(returnedFalse.controller.request(), false);
  assert.deepEqual(returnedFalse.events, [['failed', 'sendFailed', undefined]]);
  assert.equal(setTimeoutSpy.mock.callCount(), 0);

  const holder: { controller?: ReturnType<typeof createSessionRestartController> } = {};
  const failedSync = setup({
    send: () => {
      holder.controller?.handleResult(false);
      return true;
    },
  });
  holder.controller = failedSync.controller;
  assert.equal(failedSync.controller.request(), true);
  assert.equal(failedSync.controller.getState(), null);
  assert.deepEqual(failedSync.events, [['failed', 'sendFailed', undefined]]);
  assert.equal(setTimeoutSpy.mock.callCount(), 0);
});

test('restart disallowed guard is a silent no-op', () => {
  const f = setup({ allowed: false });
  assert.equal(f.controller.request(), false);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.events, []);
  assert.equal(f.controller.getState(), null);
});

test('clearTimers followed by syncPhase preserves remaining request and total deadlines', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = setup();

  assert.equal(f.controller.request(), true);
  t.mock.timers.tick(10_000);
  // Simulate StrictMode unmount/remount while waiting for host to go offline.
  f.controller.clearTimers();
  f.controller.syncPhase('live');
  t.mock.timers.tick(RESTART_REQUEST_TIMEOUT_MS - 10_000 - 1);
  assert.equal(f.controller.getState(), 'requested');
  t.mock.timers.tick(1);
  assert.equal(f.controller.getState(), null);
  assert.deepEqual(f.events.at(-1), ['timeout', 'requested']);
});

test('restart keeps retrying every 5s when onRetry fails without leaving error phase', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const retries: ConnectRequest[] = [];
  const events: Array<[string, ...unknown[]]> = [];
  const controller = createSessionRestartController({
    isAllowed: () => true,
    isSocketOpen: () => true,
    getPhase: () => 'error',
    getReconnectRequest: () => ({ mode: 'id', peerId: '123456789' }),
    send: () => true,
    onRetry: (req) => retries.push(req),
    cancelRetry: () => assert.fail('no login is in progress'),
    onAccepted: () => events.push(['accepted']),
    onFailed: (reason, cause) => events.push(['failed', reason, cause]),
    onTimeout: (stage) => events.push(['timeout', stage]),
    onChange: () => {},
  });

  assert.equal(controller.request(), true);
  controller.syncPhase('error');
  t.mock.timers.tick(RESTART_RETRY_DELAY_MS);
  assert.equal(retries.length, 1);
  t.mock.timers.tick(RESTART_RETRY_DELAY_MS);
  assert.equal(retries.length, 2);
  controller.cancel();
});

test('restart reads synchronous phase transitions during onRetry without scheduling a duplicate timer', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const setTimeoutSpy = t.mock.method(globalThis, 'setTimeout');
  const phaseRef = { current: 'live' as 'live' | 'connecting' | 'error' | 'idle' };
  const retries: ConnectRequest[] = [];
  const controller = createSessionRestartController({
    isAllowed: () => true,
    isSocketOpen: () => true,
    getPhase: () => phaseRef.current,
    cancelRetry: () => assert.fail('cancelled before timeout'),
    getReconnectRequest: () => ({ mode: 'id', peerId: '123456789' }),
    send: () => true,
    onRetry: (req) => {
      retries.push(req);
      phaseRef.current = 'connecting';
      controller.syncPhase('connecting');
    },
    onAccepted: () => {},
    onFailed: () => {},
    onTimeout: () => {},
    onChange: () => {},
  });

  assert.equal(controller.request(), true);
  phaseRef.current = 'error';
  controller.syncPhase('error');
  const callsBeforeRetry = setTimeoutSpy.mock.callCount();
  t.mock.timers.tick(RESTART_RETRY_DELAY_MS);
  assert.equal(retries.length, 1);
  assert.equal(setTimeoutSpy.mock.callCount(), callsBeforeRetry, 'transitioning to connecting must not queue an extra 5s timer');
  t.mock.timers.tick(RESTART_RETRY_DELAY_MS * 2);
  assert.equal(retries.length, 1);
  controller.cancel();
});

test('restart skips colliding retry timers at deadline and expires immediately when already past deadline', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = setup({ getPhase: () => 'connecting' });
  assert.equal(f.controller.request(), true);
  f.controller.syncPhase('connecting');
  t.mock.timers.tick(RESTART_DEADLINE_MS - RESTART_RETRY_DELAY_MS);
  f.controller.syncPhase('error');
  t.mock.timers.tick(RESTART_RETRY_DELAY_MS);
  assert.equal(f.retries.length, 0, 'must not schedule a retry right on top of the deadline');
  assert.equal(f.controller.getState(), null);
  assert.deepEqual(f.events.at(-1), ['timeout', 'waiting']);

  const late = setup({ getPhase: () => 'connecting' });
  assert.equal(late.controller.request(), true);
  late.controller.syncPhase('connecting');
  late.controller.clearTimers();
  t.mock.timers.tick(RESTART_DEADLINE_MS);
  late.controller.syncPhase('connecting');
  assert.equal(late.controller.getState(), null);
  assert.deepEqual(late.events, [['accepted'], ['cancelRetry'], ['timeout', 'waiting']]);
});
