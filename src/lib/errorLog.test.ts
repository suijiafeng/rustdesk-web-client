import assert from 'node:assert/strict';
import test from 'node:test';
import { readLog, recordIssue } from './errorLog.ts';

test('errorLog reopens IndexedDB after onclose or InvalidStateError', async t => {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevIdb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const entries: unknown[] = [];
  const dbs: Array<{ onclose: (() => void) | null; onversionchange: (() => void) | null; failOnce: boolean }> = [];
  let openCount = 0;

  const fakeIdb = {
    open() {
      openCount++;
      const db = {
        onclose: null as (() => void) | null,
        onversionchange: null as (() => void) | null,
        failOnce: false,
        createObjectStore() {},
        close() {},
        transaction() {
          if (db.failOnce) {
            db.failOnce = false;
            throw new DOMException('Database is closing', 'InvalidStateError');
          }
          const tx = {
            oncomplete: null as (() => void) | null,
            onabort: null as (() => void) | null,
            error: null as Error | null,
            objectStore() {
              return {
                add(value: unknown) {
                  entries.push(value);
                  const req = { result: entries.length, onsuccess: null as (() => void) | null };
                  queueMicrotask(() => {
                    req.onsuccess?.();
                    tx.oncomplete?.();
                  });
                  return req;
                },
                delete() {},
                getAll() {
                  const req = { result: [...entries], onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
                  queueMicrotask(() => req.onsuccess?.());
                  return req;
                },
              };
            },
          };
          return tx;
        },
      };
      dbs.push(db);
      const req = { result: db, error: null, onupgradeneeded: null as (() => void) | null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };

  Object.defineProperty(globalThis, 'window', { value: { setTimeout, clearTimeout }, configurable: true });
  Object.defineProperty(globalThis, 'indexedDB', { value: fakeIdb, configurable: true });
  t.after(() => {
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (prevIdb) Object.defineProperty(globalThis, 'indexedDB', prevIdb);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  });

  await recordIssue('logConnection');
  assert.equal(openCount, 1);

  // Trigger browser-initiated close; next operation must reopen.
  dbs[0].onclose?.();
  await recordIssue('logRuntime');
  assert.equal(openCount, 2);

  // Trigger InvalidStateError on transaction; next read must reopen.
  dbs[1].failOnce = true;
  await recordIssue('logResource');
  await readLog();
  assert.equal(openCount, 3);
});
