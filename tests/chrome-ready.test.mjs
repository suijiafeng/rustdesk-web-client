import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { connectCdp } from './browserHarness.mjs';
import { launchChrome, waitForChromeDebugPort } from './chromeReady.mjs';

const fakeChrome = () => Object.assign(new EventEmitter(), {
  pid: 1, exitCode: null, signalCode: null, stderr: new PassThrough(),
  kill(signal) {
    this.signalCode = signal;
    this.emit('exit', null, signal);
  },
});

test('DevTools disconnect rejects opening, pending and subsequent commands', async () => {
  const socket = { readyState: WebSocket.OPEN, send() {} };
  const opening = connectCdp(socket);
  socket.onerror();
  await assert.rejects(opening, /connection failed/);

  const connected = connectCdp(socket);
  socket.onopen();
  const { cdp } = await connected;
  const pending = [cdp('Runtime.enable'), cdp('Page.navigate')];
  socket.onclose({ code: 1006 });
  for (const request of [...pending, cdp('Runtime.evaluate')]) {
    await assert.rejects(request, /connection closed.*1006/);
  }
});

test('Chrome runs headless unless live viewing is requested', async () => {
  for (const headed of [false, true]) {
    const browser = await launchChrome([], {
      headed,
      start: (_, args) => {
        assert.equal(args.includes('--headless'), !headed);
        return fakeChrome();
      },
      read: async () => '34567\n',
    });
    await browser.close();
  }
});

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

test('a split DevTools announcement on stderr works without a port file', async () => {
  const chrome = fakeChrome();
  const chunks = [
    'DevTools listening on ws://example.test:1234/devtools/browser/ignored\n',
    'DevTools listening on ws://127.0.0.1:32',
    '123/devtools/browser/id\n',
  ];
  const port = await waitForChromeDebugPort('/unused', chrome, {
    attempts: chunks.length, pause: async () => {},
    read: async () => {
      chrome.stderr.write(chunks.shift());
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
  });
  assert.equal(port, 32123);
  assert.equal(chrome.stderr.listenerCount('data'), 0);
});

test('startup timeout closes the old process and retries once with a clean profile', async t => {
  const profiles = [];
  const children = [];
  const warning = t.mock.method(console, 'warn', () => {});
  const browser = await launchChrome([], {
    retries: 1, attempts: 1,
    start: (_, args) => {
      if (children.length) {
        assert.equal(children[0].signalCode, 'SIGTERM');
        assert.equal(children[0].stderr.destroyed, true);
        assert.equal(existsSync(profiles[0]), false);
      }
      profiles.push(args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length));
      const chrome = fakeChrome();
      children.push(chrome);
      return chrome;
    },
    read: async () => children.length === 1 ? '' : '34567\n',
  });
  try {
    assert.equal(browser.port, 34567);
    assert.equal(warning.mock.callCount(), 1);
    assert.notEqual(profiles[0], profiles[1]);
  } finally {
    await browser.close();
  }
  assert.equal(children[1].signalCode, 'SIGTERM');
  assert.equal(children[1].stderr.destroyed, true);
  assert.equal(existsSync(profiles[1]), false);
});

test('early exit includes startup diagnostics without retrying or waiting for a second exit', async () => {
  let launches = 0;
  const chrome = fakeChrome();
  await assert.rejects(launchChrome([], {
    retries: 1,
    start: () => { launches++; return chrome; },
    read: async () => {
      chrome.stderr.write('failed to initialize');
      chrome.kill('SIGABRT');
      return '';
    },
  }), /SIGABRT[\s\S]*failed to initialize/);
  assert.equal(launches, 1);
  assert.equal(chrome.stderr.destroyed, true);
});
