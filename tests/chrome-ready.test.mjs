import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { waitForChromeDebugPort } from './chromeReady.mjs';

const fakeChrome = () => Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });

test('browser startup waits through a missing, empty or partially written port file', async () => {
  const chrome = fakeChrome();
  const contents = ['', '32', '65536\n', '32123\n/devtools/browser/id'];
  let reads = 0;
  let pauses = 0;
  const port = await waitForChromeDebugPort('/unused', chrome, {
    read: async () => {
      if (reads++ === 0) throw Object.assign(new Error('not created'), { code: 'ENOENT' });
      return contents.shift();
    },
    pause: async () => { pauses++; },
  });
  assert.equal(port, 32123);
  assert.equal(reads, 5);
  assert.equal(pauses, 4);
  assert.equal(chrome.listenerCount('error'), 0);
});

test('browser startup fails clearly if the process exits or never publishes a valid port', async () => {
  const chrome = fakeChrome();
  await assert.rejects(waitForChromeDebugPort('/unused', chrome, {
    read: async () => '', attempts: 2, pause: async () => { chrome.exitCode = 1; },
  }), /Chrome exited before publishing.*\(1\)/);
  await assert.rejects(waitForChromeDebugPort('/unused', fakeChrome(), {
    read: async () => '', attempts: 1,
  }), /did not publish a valid debugging port/);
});
