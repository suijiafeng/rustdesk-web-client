const CACHE_PREFIX = 'rd-web-shell-';
const CLIENT_RELEASE = /* CLIENT_RELEASE */ null;
const CACHE_NAME = `${CACHE_PREFIX}__SHELL_REVISION__`;
// A waiting worker can activate when the last window closes. Its lifetime is
// independent of the offline shell the user chose to keep.
const SELECTION_CACHE = 'rd-web-selection';
const SELECTION_KEY = '/selected-shell';
const CLIENT_PREFIX = '/.rd-window/';
const SHELL_STATE = '/.rd-shell-state';
const BUILD_ASSETS = new Set([/* BUILD_ASSETS */]);
const PRECACHE_ASSETS = [/* PRECACHE_ASSETS */];
const INTEGRITY = { /* BUILD_INTEGRITY */ };
const SHELL_ASSETS = [
  '/manifest.webmanifest',
  '/manifest.zh-CN.webmanifest',
  '/theme-bootstrap.js?v=3',
  '/icon.svg',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-192.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
];

const ICONS = new Set(SHELL_ASSETS.filter(path => /\.(?:svg|png)$/.test(path)));
const ALL_ASSETS = [...SHELL_ASSETS, ...BUILD_ASSETS];

async function readShellName(key = SELECTION_KEY) {
  const entry = await caches.match(key, { cacheName: SELECTION_CACHE });
  const name = await entry?.text();
  return name?.startsWith(CACHE_PREFIX) ? name : undefined;
}

async function saveShellName(name, key = SELECTION_KEY) {
  const state = await caches.open(SELECTION_CACHE);
  await state.put(key, new Response(name));
}

// 2.1.3 had no selection record. Its active shell predates any waiting
// workers in CacheStorage order. Only adopt a bootable, compatible page.
async function legacyShell(names) {
  for (const name of names) {
    if (!/^rd-web-shell-[a-f0-9]{64}$/.test(name) || name === CACHE_NAME) continue;
    if (await cachedResponse(SHELL_STATE, name)) continue;
    const page = await cachedResponse('/', name);
    const html = await page?.text();
    if (!html?.includes('/theme-bootstrap.js?v=3')) continue;
    const assets = [...html.matchAll(/\b(?:src|href)="(\/assets\/[^"]+)"/g)].map(match => match[1]);
    if (!assets.some(path => /^\/assets\/index-[\w-]{8,64}\.js$/.test(path))) continue;
    if ((await Promise.all(assets.map(async path => validAsset(path, await cachedResponse(path, name))))).every(Boolean)) {
      return name;
    }
  }
}

// The registration is shared, but a window keeps executing its original
// JavaScript until it navigates. Persist the association across worker restarts.
async function rememberWindow(event) {
  const { pageBuild, keepBuild } = event.data;
  const selected = await readShellName();
  if (!selected && keepBuild === CLIENT_RELEASE.build) await saveShellName(CACHE_NAME);
  const id = event.source?.id;
  if (!id) return;
  const key = CLIENT_PREFIX + id;
  if (pageBuild === CLIENT_RELEASE.build) {
    await saveShellName(CACHE_NAME, key);
  } else if (selected && !await readShellName(key)) {
    // A legacy client has no pageBuild. Do not reassign an existing window
    // when a different tab changes the shared selection.
    if (!pageBuild || (/^[\w-]{8,64}$/.test(pageBuild) &&
        await cachedResponse('/assets/index-' + pageBuild + '.js', selected))) {
      await saveShellName(selected, key);
    }
  }
}

async function liveShells() {
  const retained = new Set([CACHE_NAME, await readShellName()]);
  if (!await caches.has(SELECTION_CACHE)) return retained;
  const state = await caches.open(SELECTION_CACHE);
  const entries = await state.keys();
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const live = new Set(windows.map(client => CLIENT_PREFIX + client.id));
  for (const request of entries) {
    const key = new URL(request.url).pathname;
    if (!key.startsWith(CLIENT_PREFIX)) continue;
    if (live.has(key)) retained.add(await readShellName(key));
    else await state.delete(request);
  }
  return retained;
}

async function cleanShells(activating = false) {
  const names = (await caches.keys()).filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME);
  const retained = await liveShells();
  for (const name of names) {
    if (retained.has(name)) continue;
    if (!activating) {
      const marker = await caches.match(SHELL_STATE, { cacheName: name });
      // Only the new waiting worker can retire a superseded download.
      // Only the active worker can retire a previously opened version.
      const waiting = await marker?.text() === 'waiting';
      const owner = waiting ? self.registration.waiting : self.registration.active;
      if (!owner || owner !== self.serviceWorker || self.registration.installing) continue;
    }
    await caches.delete(name);
  }
}

function validAsset(path, response) {
  if (!response?.ok) return false;
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (/\.js(?:\?|$)/.test(path)) return /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(type);
  if (path.endsWith('.css')) return type === 'text/css';
  return type !== 'text/html';
}

async function reuseBuildAsset(cache, previous, path) {
  for (const cacheName of previous) {
    const response = await caches.match(path, { cacheName }).catch(() => undefined);
    if (response?.status !== 200 || response.redirected || !validAsset(path, response)) continue;
    await cache.put(path, response);
    return true;
  }
  return false;
}

async function fetchInstallPage(signal) {
  const path = '/?_rd_build=' + CLIENT_RELEASE.build;
  for (const url of [path, path + '&_rd_retry=' + Date.now()]) {
    const page = await fetch(new Request(url, { cache: 'no-store', signal }));
    if (!page.ok) continue;
    const html = await page.clone().text();
    if (html && PRECACHE_ASSETS.every(asset => html.includes(asset))) return page;
  }
  throw new Error('Offline shell and startup assets belong to different builds');
}

async function missingAssets(cache) {
  const valid = await Promise.all(ALL_ASSETS.map(async path => validAsset(path, await cache.match(path))));
  return ALL_ASSETS.filter((_, index) => !valid[index]);
}

// Installation and approval can be days apart. Repair only the missing
// resources and never commit the choice until the complete build is usable.
async function verifyUpdate() {
  const signal = AbortSignal.timeout(4_000);
  const cache = await caches.open(CACHE_NAME);
  const page = await cache.match('/');
  const html = page?.ok && await page.text();
  const missing = await missingAssets(cache);
  if (!html || !PRECACHE_ASSETS.every(path => html.includes(path))) {
    await cache.put('/', await fetchInstallPage(signal));
  }
  if (missing.length) {
    await cache.addAll(missing.map(path => new Request(path, { cache: 'no-store', signal, integrity: INTEGRITY[path] })));
    if ((await missingAssets(cache)).length) throw new Error('Incomplete offline update');
  }
  signal.throwIfAborted();
}

async function installShell() {
  // A rollback can reinstall a build that another window is still running.
  // A failed repair must not delete that window's cache.
  if (await readShellName() === CACHE_NAME || await cachedResponse(SHELL_STATE)) return verifyUpdate();
  const cache = await caches.open(CACHE_NAME);
  try {
    const previous = (await caches.keys()).filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME).reverse();
    // Only content-hashed Vite URLs are immutable across builds. Revalidate public files every time.
    const requests = SHELL_ASSETS.map(path => new Request(path, { cache: 'no-cache' }));
    await Promise.all([...BUILD_ASSETS].map(async path => {
      const immutable = /-[A-Za-z0-9_-]{8,}\.[^.]+$/.test(path);
      if (immutable && await reuseBuildAsset(cache, previous, path)) return;
      // Reuse the page's HTTP cache and give interactive requests priority over offline-only work.
      requests.push(new Request(path, {
        cache: immutable ? 'default' : 'no-cache',
        integrity: INTEGRITY[path],
        priority: PRECACHE_ASSETS.includes(path) ? 'auto' : 'low',
      }));
    }));
    // A proxy may still serve the previous HTML at '/'. Cache the verified page under the offline key.
    await cache.put('/', await fetchInstallPage());
    await cache.addAll(requests);
    // Some static hosts return the SPA document with status 200 for missing assets.
    const missing = await missingAssets(cache);
    if (missing.length) throw new Error('Invalid offline asset ' + missing[0]);
    await cache.put(SHELL_STATE, new Response('waiting'));
  } catch (error) {
    await caches.delete(CACHE_NAME);
    throw error;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(installShell());
});

async function reportRelease(event) {
  try {
    await rememberWindow(event);
    await cleanShells();
  } catch {
    event.source?.postMessage({ type: 'RETAIN_FAILED' });
  }
  if (event.data.pageBuild !== CLIENT_RELEASE.build) {
    try {
      await verifyUpdate();
    } catch {
      // Leave this worker unconfirmed. The next probe can retry the repair.
      event.source?.postMessage({ type: 'RELEASE_INCOMPLETE' });
      return;
    }
  }
  event.source?.postMessage({ type: 'CLIENT_RELEASE', release: CLIENT_RELEASE });
}

self.addEventListener('message', (event) => {
  if (event.data?.type === 'GET_RELEASE') {
    event.waitUntil(reportRelease(event));
  } else if (event.data?.type === 'USE_RELEASE' && event.data.build === CLIENT_RELEASE.build) {
    const port = event.ports?.[0];
    if (!port) return;
    event.waitUntil((async () => {
      try {
        await verifyUpdate();
        if (event.data.standalone || await readShellName()) await saveShellName(CACHE_NAME);
        port.postMessage({ build: CLIENT_RELEASE.build });
      } catch {
        port.postMessage({ error: true });
      }
    })());
  } else if (event.data?.type === 'PAGE_BUILD') {
    // Pages opened before the release handshake still use PAGE_BUILD.
    if (event.data.build === CLIENT_RELEASE.build) event.waitUntil(self.skipWaiting());
    else event.source?.postMessage({ type: 'UPDATE_AVAILABLE', release: CLIENT_RELEASE });
  } else if (event.data?.type === 'SKIP_WAITING' && (!event.data.build || event.data.build === CLIENT_RELEASE.build)) {
    event.waitUntil(self.skipWaiting());
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    if (!await readShellName()) {
      const legacy = await legacyShell(await caches.keys());
      if (legacy) {
        await saveShellName(legacy);
        // These windows predate pageBuild. They may have already queried the
        // waiting worker and will not repeat the handshake after clients.claim().
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        await Promise.all(windows.map(client => saveShellName(legacy, CLIENT_PREFIX + client.id)));
      }
    }
    const cache = await caches.open(CACHE_NAME);
    await cache.put(SHELL_STATE, new Response('active'));
    await cleanShells(true);
    await self.clients.claim();
  })());
});

function cachedResponse(key, cacheName = CACHE_NAME) {
  return caches.match(key, { cacheName }).catch(() => undefined);
}

function storeResponse(key, response) {
  const copy = response.clone();
  const write = caches.open(CACHE_NAME).then(cache => cache.put(key, copy));
  return { response, write };
}

async function fetchShell(request, navigation) {
  const key = navigation ? '/' : request;
  const { pathname, searchParams: params } = new URL(request.url);
  const selected = await readShellName().catch(() => undefined);
  const retry = navigation && params.has('_rd_retry');
  // The v3 bootstrap is shared with 2.1.3. Serve the updated bootstrap so
  // gateway health cannot redirect a retained legacy page on every launch.
  if (!navigation && pathname === '/theme-bootstrap.js') {
    const bootstrap = await cachedResponse(request);
    if (validAsset(pathname, bootstrap)) return bootstrap;
  }
  if (selected && !retry) {
    // Legacy clients signal approval by navigating to this build. New clients
    // use USE_RELEASE and must never switch on a query parameter alone.
    if (navigation && selected !== CACHE_NAME && params.get('_rd_build') === CLIENT_RELEASE.build &&
        !await cachedResponse(SHELL_STATE, selected)) {
      try {
        await verifyUpdate();
        const page = await cachedResponse('/');
        if (!page) throw new Error('Missing offline shell');
        await saveShellName(CACHE_NAME);
        return page;
      } catch {
        // Leave the previous selection in place for an offline retry.
      }
    }
    const pinned = await cachedResponse(key, selected);
    if (pinned) return pinned;
  }
  if (navigation && !retry && params.get('_rd_build') === CLIENT_RELEASE.build) {
    const verified = await cachedResponse('/');
    if (verified) return verified;
  }
  // A failed entry can leave a perfectly readable but unusable index.html.
  // A retry bypasses that document without changing the saved selection.
  try {
    return await fetch(request, { cache: 'no-store' });
  } catch {
    const cached = (retry && selected && await cachedResponse(key, selected)) || await cachedResponse(key);
    return cached || new Response(/^zh\b/i.test(self.navigator.language) ? '当前处于离线状态。' : 'You are offline.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function fetchAsset(request, path, clientId) {
  const icon = ICONS.has(path);
  const current = icon || BUILD_ASSETS.has(path);
  const key = icon ? path : request;
  if (current) {
    const cached = await cachedResponse(key);
    if (validAsset(path, cached)) return { response: cached };
  }
  // A shared hashed chunk can still be intact in the window's own build.
  // Startup requests can precede the window's first release handshake.
  if (!icon) {
    for (const selection of clientId ? [CLIENT_PREFIX + clientId, SELECTION_KEY] : [SELECTION_KEY]) {
      const name = await readShellName(selection).catch(() => undefined);
      if (!name || name === CACHE_NAME) continue;
      const cached = await cachedResponse(key, name);
      if (validAsset(path, cached)) return { response: cached };
    }
  }
  const response = await fetch(request);
  return current && response.type === 'basic' && validAsset(path, response)
    ? storeResponse(key, response) : { response };
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname === '/version.json' ||
      url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;

  const navigation = request.mode === 'navigate';
  if (navigation || url.pathname === '/theme-bootstrap.js' || request.destination === 'manifest') {
    event.respondWith(fetchShell(request, navigation));
    return;
  }
  if (!ICONS.has(url.pathname) && (!url.pathname.startsWith('/assets/') || url.search)) return;
  const result = fetchAsset(request, url.pathname, event.clientId);

  // Clone before exposing the response stream, but keep writes off the response path.
  event.waitUntil(result.then(({ write }) => write).catch(() => undefined));
  event.respondWith(result.then(({ response }) => response));
});
