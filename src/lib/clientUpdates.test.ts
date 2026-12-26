import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createReleaseProbe, fetchClientRelease, isNewer, type ClientRelease } from './clientRelease.ts';
import { activateClientUpdate, updateUrl, watchClientUpdates } from './clientUpdates.ts';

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

test('stale metadata cannot downgrade a page, including a rebuild of the same version', () => {
  const page = { version: '2.10.0', build: 'Current1', builtAt: 20 };
  const previous = { version: '2.9.9', build: 'Previous', builtAt: 30 };
  assert.equal(isNewer(previous, page), false);
  assert.equal(isNewer({ ...previous, version: '2.10.0-rc.1' }, page), false);
  assert.equal(isNewer({ ...previous, version: page.version, builtAt: 10 }, page), false);
  assert.equal(isNewer({ ...previous, version: page.version }, page), true);
  assert.equal(isNewer({ ...page, builtAt: 40 }, page), false);
});

test('a gateway release is checked by POST without consuming startup health or trusting cached GETs', async t => {
  const health = (build: string) => Response.json({ ok: true }, { headers: {
    'X-RustDesk-Client': build, 'X-RustDesk-Client-Version': '2.1.1', 'X-RustDesk-Client-Time': '123',
  } });
  const startup = health('Startup1');
  const probe = createReleaseProbe(Promise.resolve(startup));
  const requests = t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
    assert.equal(path, '/api/health');
    assert.equal(options.method, 'POST');
    assert.equal(options.cache, 'no-store');
    return health('Release2');
  });
  assert.equal((await probe()).release.build, 'Startup1');
  assert.deepEqual(await startup.json(), { ok: true });
  assert.deepEqual(await probe(), {
    originBuild: 'Release2', release: { build: 'Release2', version: '2.1.1', builtAt: 123 },
  });
  assert.equal(requests.mock.callCount(), 1);
});

const settle = () => new Promise(resolve => setImmediate(resolve));

function browser(t: TestContext, serviceWorker?: EventTarget) {
  let tick!: () => Promise<void>;
  const timers = new Map<number, () => void>();
  const page = Object.assign(new EventTarget(), {
    isSecureContext: Boolean(serviceWorker),
    setTimeout(callback: () => void, delay: number) {
      timers.set(delay, callback);
      return delay;
    },
    clearTimeout(id: number) { timers.delete(id); },
    setInterval(callback: typeof tick, delay: number) {
      assert.equal(delay, 15_000);
      tick = callback;
    },
  });
  const doc = Object.assign(new EventTarget(), {
    readyState: 'complete',
    hidden: false,
    querySelector: () => ({ getAttribute: () => '/assets/index-Initial1.js' }),
  });
  const network = { onLine: true, serviceWorker };
  for (const [name, value] of Object.entries({ window: page, document: doc, navigator: network })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return { doc, page, network, tick: () => tick(), timers };
}

test('a web page without a service worker polls while visible, resumes and detects same-version rebuilds', async t => {
  const { doc, page, network, tick } = browser(t);
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const release = { version: '2.1.0', build: 'Initial1', builtAt: 2 };
  const probes = t.mock.method(globalThis, 'fetch', async () => Response.json(release));
  const updates: (ClientRelease | null)[] = [];
  watchClientUpdates(update => updates.push(update), { version: '2.1.0', builtAt: 1 });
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
  now += 5_000;
  page.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(probes.mock.callCount(), 3, 'focus checks immediately after the throttle');
  now += 15_000;
  release.build = 'Changed3';
  release.builtAt++;
  await tick();
  assert.deepEqual(updates.at(-1), release);
});

test('a withdrawn static build cannot permanently hide a ready update', async t => {
  const current = { version: '2.1.0', build: 'Initial1', builtAt: 1 };
  const ready = { ...current, build: 'Second02', builtAt: 2 };
  const waiting = { state: 'installed', postMessage() {} };
  const registration = Object.assign(new EventTarget(), { waiting, async update() {} });
  const workers = Object.assign(new EventTarget(), { async register() { return registration; } });
  const { tick } = browser(t, workers);
  let manifest = { ...current, build: 'Pulled03', builtAt: 3 };
  t.mock.method(globalThis, 'fetch', async () => Response.json(manifest));
  const updates: (ClientRelease | null)[] = [];
  watchClientUpdates((update, _worker, readiness) => updates.push(readiness === 'ready' ? update : null), current);
  await settle();
  workers.dispatchEvent(Object.assign(new Event('message'), {
    source: waiting, data: { type: 'CLIENT_RELEASE', release: ready },
  }));
  assert.equal(updates.at(-1), null, 'the latest advertised build is still downloading');
  manifest = ready;
  await tick();
  assert.deepEqual(updates.at(-1), ready, 'the server returned to the available build');
  manifest = current;
  await tick();
  assert.deepEqual(updates.at(-1), ready, 'a stale manifest must not hide a verified worker');
});

test('a replacement download removes the old offer and can restore a withdrawn deployment', async t => {
  const current = { version: '2.2.0', build: 'Initial1', builtAt: 1 };
  const second = { ...current, build: 'Second02', builtAt: 2 };
  const third = { ...current, build: 'Pulled03', builtAt: 3 };
  let manifest = third;
  const worker = (state: string) => Object.assign(new EventTarget(), { state, postMessage() {} });
  const next = worker('installing');
  const registration = Object.assign(new EventTarget(), {
    waiting: worker('installed'), installing: null as typeof next | null,
    async update() {
      if (manifest !== second) return;
      registration.installing = next;
      registration.dispatchEvent(new Event('updatefound'));
    },
  });
  const workers = Object.assign(new EventTarget(), { async register() { return registration; } });
  const { tick } = browser(t, workers);
  t.mock.method(globalThis, 'fetch', async () => Response.json(manifest));
  const updates: (ClientRelease | null)[] = [];
  watchClientUpdates((update, _worker, readiness) => updates.push(readiness === 'ready' ? update : null), current);
  const ready = () => workers.dispatchEvent(Object.assign(new Event('message'), {
    source: registration.waiting, data: { type: 'CLIENT_RELEASE', release: manifest },
  }));
  await settle();
  ready();
  assert.deepEqual(updates.at(-1), third);
  manifest = second;
  await tick();
  assert.equal(updates.at(-1), null, 'do not offer the superseded download');
  registration.installing = null;
  registration.waiting = next;
  next.state = 'installed';
  next.dispatchEvent(new Event('statechange'));
  ready();
  assert.deepEqual(updates.at(-1), second);
});

test('a stale active worker is retried until the current page build actually activates', async t => {
  const page = { version: '2.1.1', build: 'Initial1', builtAt: 2 };
  const messages: string[] = [];
  const makeWorker = (state: string) => Object.assign(new EventTarget(), {
    state, postMessage: (message: { type: string }) => messages.push(message.type),
  });
  const old = makeWorker('activated');
  const next = makeWorker('installing');
  let checks = 0;
  const registration = Object.assign(new EventTarget(), {
    active: old, waiting: null as typeof next | null, installing: null as typeof next | null,
    async update() { checks++; return registration; },
  });
  const workers = Object.assign(new EventTarget(), { async register() { return registration; } });
  const { timers } = browser(t, workers);
  const reply = (source: typeof old, release: ClientRelease) => workers.dispatchEvent(Object.assign(new Event('message'), {
    source, data: { type: 'CLIENT_RELEASE', release },
  }));
  const runRetry = async (delay: number) => {
    const fire = timers.get(delay);
    assert.ok(fire, `missing retry after ${delay}ms`);
    timers.delete(delay);
    fire();
    await settle();
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json(page));
  const updates: (ClientRelease | null)[] = [];
  watchClientUpdates(update => updates.push(update), { version: page.version, builtAt: page.builtAt });
  await settle();
  assert.ok(messages.includes('GET_RELEASE'));
  reply(old, { version: '2.1.0', build: 'OldBuild', builtAt: 1 });
  reply(next, page); // A message from outside the registration cannot confirm an update.
  await runRetry(5_000);
  await runRetry(10_000);
  assert.equal(checks, 2, 'update() resolving with the old worker must not end retries');
  registration.installing = next;
  registration.dispatchEvent(new Event('updatefound'));
  registration.installing = null;
  registration.waiting = next;
  next.state = 'installed';
  next.dispatchEvent(new Event('statechange'));
  reply(next, page);
  assert.equal(messages.at(-1), 'SKIP_WAITING');
  assert.equal(timers.size, 1, 'installation is not yet activation');
  registration.waiting = null;
  registration.active = next;
  next.state = 'activated';
  next.dispatchEvent(new Event('statechange'));
  assert.equal(timers.size, 0);
  assert.ok(updates.every(update => update === null), 'no reverse update to the old offline shell');
});


test('manual checks confirm the exact release, coalesce probes, and report failures without false latest', async t => {
  const current = { build: 'Initial1', version: '3.0.5', builtAt: 1 };
  const active = Object.assign(new EventTarget(), { state: 'activated', postMessage() {} });
  let workerFailed = false;
  const registration = Object.assign(new EventTarget(), {
    active, waiting: null, installing: null as ServiceWorker | null,
    async update() { if (workerFailed) throw new Error('worker download failed'); },
  });
  const workers = Object.assign(new EventTarget(), { async register() { return registration; } });
  const { network } = browser(t, workers);
  let release = current;
  let failed = false;
  let pending: (() => void) | undefined;
  let hold = false;
  const fetches = t.mock.method(globalThis, 'fetch', async () => {
    if (hold) await new Promise<void>(resolve => { pending = resolve; });
    if (failed) throw new Error('network failed');
    return Response.json(release);
  });
  const check = watchClientUpdates(() => {}, current)!;
  await settle();
  workers.dispatchEvent(Object.assign(new Event('message'), {
    source: active, data: { type: 'CLIENT_RELEASE', release: current },
  }));
  hold = true;
  const pendingFirst = check();
  const pendingSecond = check();
  await settle();
  assert.equal(fetches.mock.callCount(), 2, 'manual checks share one fresh request');
  hold = false;
  pending!();
  assert.deepEqual(await Promise.all([pendingFirst, pendingSecond]), ['latest', 'latest']);
  failed = true;
  assert.equal(await check(), 'failed');
  failed = false;
  network.onLine = false;
  assert.equal(await check(), 'failed');
  network.onLine = true;
  workerFailed = true;
  assert.equal(await check(), 'failed');
  workerFailed = false;
  assert.equal(await check(), 'latest', 'a fresh successful worker probe clears previous manual failure');
  registration.installing = { state: 'installing' } as ServiceWorker;
  // Current network build alone is not enough while an install is unresolved.
  assert.equal(await check(), 'unconfirmed');
  registration.installing = null;
  release = { ...current, build: 'Rebuilt2', builtAt: 2 };
  assert.equal(await check(), 'available', 'same package version, but a newer verified release build');
});

test('a static network-only check does not present unconfirmed worker state as latest', async t => {
  const current = { build: 'Initial1', version: '3.0.5', builtAt: 1 };
  browser(t);
  let release = current;
  t.mock.method(globalThis, 'fetch', async () => Response.json(release));
  const check = watchClientUpdates(() => {}, current)!;
  await settle();
  assert.equal(await check(), 'unconfirmed');
  release = { ...current, build: 'Rebuilt2', builtAt: 2 };
  assert.equal(await check(), 'available');
});


test('manual confirmation has a bounded wait even when the worker request is unsettled', async t => {
  const current = { build: 'Initial1', version: '3.0.5', builtAt: 1 };
  const active = Object.assign(new EventTarget(), { state: 'activated', postMessage() {} });
  let finishWorker: (() => void) | undefined;
  let held = true;
  const registration = Object.assign(new EventTarget(), {
    active, waiting: null, installing: null,
    async update() { if (held) await new Promise<void>(resolve => { finishWorker = resolve; }); },
  });
  const workers = Object.assign(new EventTarget(), { async register() { return registration; } });
  const { timers } = browser(t, workers);
  t.mock.method(globalThis, 'fetch', async () => Response.json(current));
  const check = watchClientUpdates(() => {}, current)!;
  await settle();
  workers.dispatchEvent(Object.assign(new Event('message'), {
    source: active, data: { type: 'CLIENT_RELEASE', release: current },
  }));
  const result = check();
  await settle();
  timers.get(5_000)!();
  assert.equal(await result, 'unconfirmed', 'do not report latest while the worker request is still in flight');
  held = false;
  finishWorker!();
  await settle();
  assert.equal(await check(), 'latest', 'a late worker completion allows a new verified check');
});


test('missing activation events are polled; stuck activation is bounded and a later retry can succeed', async t => {
  const current = Object.assign(new EventTarget(), { state: 'installed', postMessage() {} });
  const workerRegistration = new EventTarget();
  const timers = new Map<number, () => void>();
  const intervals = new Map<number, () => void>();
  const page = {
    setTimeout(callback: () => void, delay: number) { timers.set(delay, callback); return delay; },
    clearTimeout(id: number) { timers.delete(id); },
    setInterval(callback: () => void, delay: number) { intervals.set(delay, callback); return delay; },
    clearInterval(id: number) { intervals.delete(id); },
  };
  for (const [name, value] of Object.entries({ window: page, navigator: { serviceWorker: workerRegistration } })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const first = activateClientUpdate(current as unknown as ServiceWorker, 'Second02');
  timers.get(8000)!();
  await assert.rejects(first, /timed out/);
  assert.equal(intervals.size, 0, 'Timed-out attempts release their poll');
  const retry = activateClientUpdate(current as unknown as ServiceWorker, 'Second02');
  current.state = 'activated';
  intervals.get(250)!(); // No statechange or controllerchange event is delivered.
  await retry;
  assert.equal(intervals.size, 0);
  assert.equal(timers.size, 0);
});

test('stuck installation and missing release confirmation get retried without offering an unverified build', async t => {
  const current = { build: 'Initial1', version: '3.0.5', builtAt: 1 };
  const next = { ...current, build: 'Second02', builtAt: 2 };
  const messages: string[] = [];
  const installing = Object.assign(new EventTarget(), { state: 'installing', postMessage: (event: { type: string }) => messages.push(event.type) });
  const active = Object.assign(new EventTarget(), { state: 'activated', postMessage() {} });
  const registration = Object.assign(new EventTarget(), {
    active, installing: installing as typeof installing | null, waiting: null as typeof installing | null,
    async update() {},
  });
  const workers = Object.assign(new EventTarget(), { async register() { return registration; } });
  const { timers } = browser(t, workers);
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => Response.json(next));
  const statuses: Array<string | undefined> = [];
  watchClientUpdates((_update, _worker, readiness) => statuses.push(readiness), current);
  await settle();
  assert.equal(statuses.at(-1), 'preparing');
  workers.dispatchEvent(Object.assign(new Event('message'), {
    source: installing, data: { type: 'RELEASE_DEFERRED', release: next },
  }));
  assert.equal(statuses.at(-1), 'deferred', 'A blocked old client is not a download failure');
  registration.dispatchEvent(new Event('updatefound'));
  now += 31_000;
  const retry = timers.get(5_000)!;
  timers.delete(5_000);
  retry();
  await settle();
  assert.equal(statuses.at(-1), 'download-failed', 'A genuinely stuck download does not prepare forever');
  registration.installing = null;
  registration.waiting = installing;
  installing.state = 'installed';
  installing.dispatchEvent(new Event('statechange'));
  assert.ok(messages.includes('GET_RELEASE'));
  const before = messages.length;
  const again = timers.get(10_000)!;
  timers.delete(10_000);
  again();
  await settle();
  assert.ok(messages.length > before, 'A missing handshake is requested again');
  workers.dispatchEvent(Object.assign(new Event('message'), {
    source: installing, data: { type: 'CLIENT_RELEASE', release: next },
  }));
  assert.equal(statuses.at(-1), 'ready', 'Only the confirmed worker can become ready');
});
