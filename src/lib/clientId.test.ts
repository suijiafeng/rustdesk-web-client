import assert from 'node:assert/strict';
import test from 'node:test';
import { formatRustDeskClientId, sanitizeClientId, sanitizeClientSeq } from '../../shared/clientId';
import { createClientIdManager, getClientId, nextClientSeq, type ClientIdLocks, type ClientIdStorage } from './clientId';

test('opening a file before an inherited tab lock resolves keeps its new client ID', async () => {
  const previous = 'a1b2c3d4e5f6';
  const manager = createClientIdManager({
    storage: memoryStorage({ rd_web_client_id: previous, rd_web_client_seq: '7' }),
    locks: sharedLockManager(), getNavigationType: () => 'navigate',
  });
  const pending = manager.claimClientId();
  assert.equal(manager.nextClientSeq(), 1);
  const id = manager.getClientId();
  assert.notEqual(id, previous);
  assert.equal(await pending, id);
  assert.equal(manager.getClientId(), id);
});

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

function memoryStorage(seed?: Record<string, string>): ClientIdStorage & { dump: () => Record<string, string> } {
  const map = new Map<string, string>(Object.entries(seed ?? {}));
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: key => { map.delete(key); },
    dump: () => Object.fromEntries(map),
  };
}

function sharedLockManager(): ClientIdLocks {
  const held = new Set<string>();
  return {
    async request(name, _options, callback) {
      if (held.has(name)) {
        return callback(null);
      }
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

test('duplicated tab detects live Web Lock and allocates a distinct clientId and fresh seq while reload preserves both', async () => {
  const locks = sharedLockManager();
  const tab1Listeners = new Map<string, Array<(event: unknown) => void>>();
  const tab1Storage = memoryStorage();
  const tab1 = createClientIdManager({
    storage: tab1Storage,
    locks,
    addWindowListener: (type, fn) => {
      const list = tab1Listeners.get(type) ?? [];
      list.push(fn);
      tab1Listeners.set(type, list);
    },
  });

  const id1 = await tab1.claimClientId();
  assert.ok(sanitizeClientId(id1));
  assert.equal(tab1.nextClientSeq(), 1);
  assert.equal(tab1.nextClientSeq(), 2);
  assert.equal(tab1.nextClientSeq(), 3);

  // Duplicating Tab 1 clones sessionStorage while Tab 1 is still alive and holding its lock.
  const tab2Storage = memoryStorage(tab1Storage.dump());
  const tab2 = createClientIdManager({
    storage: tab2Storage,
    locks,
  });
  const id2 = await tab2.claimClientId();
  assert.ok(sanitizeClientId(id2));
  assert.notEqual(id2, id1, 'Duplicated tab must not reuse active tab clientId');
  assert.equal(tab2.nextClientSeq(), 1, 'Duplicated tab must reset clientSeq');
  assert.equal(tab1.getClientId(), id1);

  // Tab 1 reloads: pagehide releases the lock so the reloaded Tab 1 reclaims id1 and continues seq.
  for (const fn of tab1Listeners.get('pagehide') ?? []) fn({});
  await Promise.resolve();
  const tab1Reloaded = createClientIdManager({
    storage: tab1Storage,
    locks,
  });
  assert.equal(await tab1Reloaded.claimClientId(), id1);
  assert.equal(tab1Reloaded.nextClientSeq(), 4);
  tab1Reloaded.releaseForTest();
  tab2.releaseForTest();
});

test('navigation timing fallback isolates duplicated tabs when Web Locks are unavailable', async () => {
  const originStorage = memoryStorage();
  const tab1 = createClientIdManager({
    storage: originStorage,
    locks: null,
    getNavigationType: () => 'navigate',
  });
  const id1 = await tab1.claimClientId();
  assert.equal(tab1.nextClientSeq(), 1);
  assert.equal(tab1.nextClientSeq(), 2);

  // Reloading in the same tab keeps id1 and continues sequence.
  const reloaded = createClientIdManager({
    storage: originStorage,
    locks: null,
    getNavigationType: () => 'reload',
  });
  assert.equal(await reloaded.claimClientId(), id1);
  assert.equal(reloaded.nextClientSeq(), 3);

  // Duplicated tab has cloned sessionStorage + navigation type 'navigate'.
  const duplicated = createClientIdManager({
    storage: memoryStorage(originStorage.dump()),
    locks: null,
    getNavigationType: () => 'navigate',
  });
  const id2 = await duplicated.claimClientId();
  assert.notEqual(id2, id1);
  assert.equal(duplicated.nextClientSeq(), 1);
});

test('a tab with working locks cannot claim the live ID of a sibling whose lock failed', async () => {
  const storage = memoryStorage();
  const original = createClientIdManager({
    storage,
    locks: { async request() { throw new Error('locks temporarily unavailable'); } },
    getNavigationType: () => 'navigate',
  });
  const id = await original.claimClientId();
  assert.equal(original.nextClientSeq(), 1);
  const locks = sharedLockManager();
  const copy = createClientIdManager({
    storage: memoryStorage(storage.dump()), locks, getNavigationType: () => 'navigate',
  });
  assert.notEqual(await copy.claimClientId(), id);
  assert.equal(copy.nextClientSeq(), 1);
  assert.equal(original.nextClientSeq(), 2);
  const reloaded = createClientIdManager({ storage, locks, getNavigationType: () => 'reload' });
  assert.equal(await reloaded.claimClientId(), id);
  assert.equal(reloaded.nextClientSeq(), 3);
  copy.releaseForTest();
  reloaded.releaseForTest();
});

test('throwing globalThis.sessionStorage and failing storage/locks never block clientId or seq', async () => {
  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    get() {
      throw new DOMException('denied', 'SecurityError');
    },
  });
  try {
    const manager = createClientIdManager();
    const claimed = await manager.claimClientId();
    assert.ok(sanitizeClientId(claimed));
    assert.equal(manager.getClientId(), claimed);
    assert.equal(manager.nextClientSeq(), 1);
    assert.equal(manager.nextClientSeq(), 2);
  } finally {
    if (originalDesc) Object.defineProperty(globalThis, 'sessionStorage', originalDesc);
    else delete (globalThis as Record<string, unknown>).sessionStorage;
  }

  const throwingStorage: ClientIdStorage = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
    removeItem() { throw new Error('denied'); },
  };
  const syncThrowingLocks: ClientIdLocks = {
    request() { throw new Error('locks disabled'); },
  };
  const syncFallback = createClientIdManager({ storage: throwingStorage, locks: syncThrowingLocks });
  const syncId = await syncFallback.claimClientId();
  assert.ok(sanitizeClientId(syncId));
  assert.equal(syncFallback.nextClientSeq(), 1);
  assert.equal(syncFallback.nextClientSeq(), 2);

  const rejectingLocks: ClientIdLocks = {
    request() { return Promise.reject(new Error('locks rejected')); },
  };
  const asyncFallback = createClientIdManager({ storage: throwingStorage, locks: rejectingLocks });
  const asyncId = await asyncFallback.claimClientId();
  assert.ok(sanitizeClientId(asyncId));
  assert.equal(asyncFallback.nextClientSeq(), 1);
});

test('pagehide before Web Lock callback runs releases the late lock immediately', async () => {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  let invokeCallback!: (lock: { name: string } | null) => Promise<void> | void;
  let lockResolved = false;
  const manager = createClientIdManager({
    storage: memoryStorage({ rd_web_client_id: 'a1b2c3d4e5f6' }),
    locks: {
      request<T>(_name: string, _options: { ifAvailable: true }, callback: (lock: unknown) => T | Promise<T>) {
        return new Promise<T>(resolve => {
          invokeCallback = async lock => {
            const value = await callback(lock);
            lockResolved = true;
            resolve(value);
          };
        });
      },
    },
    addWindowListener: (type, fn) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  });

  const pending = manager.claimClientId();
  for (const fn of listeners.get('pagehide') ?? []) fn({});
  await invokeCallback({ name: 'rd_web_client_id:a1b2c3d4e5f6' });
  await pending;
  assert.equal(lockResolved, true);
});
