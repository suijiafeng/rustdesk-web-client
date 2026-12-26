import assert from 'node:assert/strict';
import test from 'node:test';
import { registerClientShell } from './clientUpdates.ts';

test('registers the exact document build and only retains it after worker replacement', async () => {
  const messages: unknown[] = [];
  const active = { postMessage: (message: unknown) => messages.push(message) };
  const registration = { active, waiting: null as typeof active | null };
  const workers = Object.assign(new EventTarget(), {
    async getRegistration() { return undefined; },
    async register(path: string, options: RegistrationOptions) {
      assert.equal(path, '/sw.js');
      assert.equal(options.updateViaCache, 'none');
      return registration;
    },
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { isSecureContext: true }) });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker: workers } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    querySelector: () => ({ getAttribute: () => '/assets/index-Current1.js' }),
  } });
  try {
    await registerClientShell();
    registration.waiting = active;
    workers.dispatchEvent(new Event('controllerchange'));
    assert.deepEqual(messages, Array(3).fill({ type: 'GET_RELEASE', pageBuild: 'Current1', retainOnly: true }));
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'navigator');
  }
});
