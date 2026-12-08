import assert from 'node:assert/strict';
import test from 'node:test';
import { KeyboardLockController } from './keyboardLock.ts';

test('KeyboardLockController locks, avoids duplicate locks, and unlocks cleanly', async () => {
  let locks = 0;
  let unlocks = 0;
  const controller = new KeyboardLockController({
    async lock() { locks += 1; },
    unlock() { unlocks += 1; },
  });

  assert.equal(await controller.sync(true), true);
  assert.equal(controller.isLocked, true);
  assert.equal(locks, 1);

  assert.equal(await controller.sync(true), true);
  assert.equal(locks, 1);

  assert.equal(await controller.sync(false), false);
  assert.equal(controller.isLocked, false);
  assert.equal(unlocks, 1);

  // Unlocking again is a no-op.
  assert.equal(await controller.sync(false), false);
  assert.equal(unlocks, 1);
});

test('KeyboardLockController unlocks immediately if disabled while lock() is still pending', async () => {
  let resolveLock!: () => void;
  let unlocks = 0;
  const controller = new KeyboardLockController({
    lock() {
      return new Promise<void>(resolve => { resolveLock = resolve; });
    },
    unlock() { unlocks += 1; },
  });

  const lockPromise = controller.sync(true);
  const unlockPromise = controller.sync(false);
  assert.equal(await unlockPromise, false);
  assert.equal(unlocks, 1);

  resolveLock();
  assert.equal(await lockPromise, false);
  assert.equal(controller.isLocked, false);
  assert.equal(unlocks, 2);
});

test('KeyboardLockController handles unsupported browsers and rejected lock calls gracefully', async () => {
  const unsupported = new KeyboardLockController(undefined);
  assert.equal(await unsupported.sync(true), false);
  unsupported.dispose();

  const rejected = new KeyboardLockController({
    async lock() { throw new Error('Not allowed'); },
    unlock() {},
  });
  assert.equal(await rejected.sync(true), false);
  assert.equal(rejected.isLocked, false);
});

test('KeyboardLockController coalesces concurrent sync(true) calls without unlocking itself', async () => {
  let resolveLock!: () => void;
  let locks = 0;
  let unlocks = 0;
  const controller = new KeyboardLockController({
    lock() {
      locks += 1;
      return new Promise<void>(resolve => { resolveLock = resolve; });
    },
    unlock() { unlocks += 1; },
  });

  const first = controller.sync(true);
  const second = controller.sync(true);
  assert.equal(locks, 1);

  resolveLock();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(controller.isLocked, true);
  assert.equal(unlocks, 0);
});

test('KeyboardLockController stale lock resolution does not unlock a newer desired lock', async () => {
  const resolvers: Array<() => void> = [];
  let unlocks = 0;
  const controller = new KeyboardLockController({
    lock() {
      return new Promise<void>(resolve => { resolvers.push(resolve); });
    },
    unlock() { unlocks += 1; },
  });

  const first = controller.sync(true);
  await controller.sync(false);
  assert.equal(unlocks, 1);
  const second = controller.sync(true);
  assert.equal(resolvers.length, 2);

  // Stale first lock resolves while a newer lock is desired: must not call unlock().
  resolvers[0]();
  assert.equal(await first, false);
  assert.equal(unlocks, 1);

  resolvers[1]();
  assert.equal(await second, true);
  assert.equal(controller.isLocked, true);
  assert.equal(unlocks, 1);
});
