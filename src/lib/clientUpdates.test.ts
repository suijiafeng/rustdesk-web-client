import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchClientRelease, updateUrl, watchClientUpdates, type ClientRelease } from './clientUpdates.ts';

test('release probes bypass HTTP caches and accept a versioned build, including prereleases', async t => {
  const release = { build: 'Ab-c_123', version: '2.1.1-rc.2+build.7' };
  t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
    assert.match(path, /^\/version\.json\?_rd_check=\d+$/);
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    return Response.json(release);
  });
  assert.deepEqual(await fetchClientRelease(), release);
});

test('SPA fallbacks, failed requests and malformed release metadata cannot offer an update', async t => {
  const responses = [
    new Response('<!doctype html>'),
    new Response('', { status: 503 }),
    Response.json(null),
    Response.json({ build: 'Another1', version: 'vNext?' }),
    Response.json({ build: '../assets/index', version: '2.2.0' }),
    Response.json({ build: 'Another2', version: '1.0.0-' + 'a'.repeat(64) }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  while (responses.length) await assert.rejects(fetchClientRelease());
});

test('manual reload targets the requested build and retains the route, other parameters and hash', () => {
  const page = updateUrl('https://desk.example/path?tab=history&_rd_build=Older123#main', 'Latest-1');
  assert.equal(page.href, 'https://desk.example/path?tab=history&_rd_build=Latest-1#main');
});

test('a web page without a service worker polls while visible, resumes and detects same-version rebuilds', async t => {
  let tick!: () => Promise<void>;
  const page = Object.assign(new EventTarget(), {
    isSecureContext: false,
    setInterval(callback: typeof tick, delay: number) {
      assert.equal(delay, 60_000);
      tick = callback;
    },
  });
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    querySelector: () => ({ getAttribute: () => '/assets/index-Initial1.js' }),
  });
  const network = { onLine: true };
  for (const [name, value] of Object.entries({ window: page, document: doc, navigator: network })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const release = { version: '2.1.0', build: 'Initial1' };
  const probes = t.mock.method(globalThis, 'fetch', async () => Response.json(release));
  const updates: (ClientRelease | null)[] = [];
  watchClientUpdates(update => updates.push(update));
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  assert.deepEqual(updates, [null]);
  release.build = 'Changed2';
  doc.hidden = true;
  now += 60_000;
  await tick();
  doc.hidden = false;
  network.onLine = false;
  await tick();
  assert.equal(probes.mock.callCount(), 1);
  network.onLine = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  page.dispatchEvent(new Event('online'));
  await settle();
  assert.equal(probes.mock.callCount(), 2, 'concurrent triggers share one request');
  assert.deepEqual(updates.at(-1), release);
  now += 60_000;
  release.build = 'Changed3';
  await tick();
  assert.deepEqual(updates.at(-1), release);
});
