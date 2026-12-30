const CACHE_PREFIX = 'rd-web-shell-';
const CLIENT_RELEASE = /* CLIENT_RELEASE */ null;
const CACHE_NAME = `${CACHE_PREFIX}__SHELL_REVISION__`;
// The running worker and the last usable offline page can belong to different builds.
const SELECTION_CACHE = 'rd-web-selection';
const SELECTION_KEY = '/selected-shell';
const CLIENT_PREFIX = '/.rd-window/';
// A network page can start before its worker has installed an offline copy.
const NETWORK_ONLY = CACHE_PREFIX + 'online';
// A fallback document already waited for the origin. Reuse its shell for
// startup requests without changing the network policy of other windows.
const fallbackWindows = new Map();
const SHELL_STATE = '/.rd-shell-state';
const SLOT_HEADER = 'X-RD-Shell-Limit';
const INSTALL_TIMEOUT_MS = 30_000;
const BUILD_HEADER = 'X-RD-Release-Build';
const TIME_HEADER = 'X-RD-Release-Time';
const validBuild = value => typeof value === 'string' && /^[\w-]{8,64}$/.test(value);
const validTime = value => Number.isSafeInteger(value) && value > 0;
const DEFERRED_ERROR = 'Update deferred while another window uses the previous build';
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
  // A waiting worker must never interpret a page load as consent.
  if (!selected && keepBuild === CLIENT_RELEASE.build && self.registration.active === self.serviceWorker) {
    await saveShellName(CACHE_NAME);
  }
  const id = event.source?.id;
  if (!id) return;
  const key = CLIENT_PREFIX + id;
  if (pageBuild === CLIENT_RELEASE.build) {
    await saveShellName(CACHE_NAME, key);
    if (selected !== CACHE_NAME && event.data.retainOnly && self.registration.active === self.serviceWorker && await cachedResponse(SHELL_STATE)) {
      await saveShellName(CACHE_NAME);
    }
  } else if (!await readShellName(key)) {
    // The selected cache may have changed before this window's handshake.
    // Match its actual entry to either retained cache, not the global pin.
    if (validBuild(pageBuild)) {
      for (const name of await shellNames()) {
        if (await cachedResponse('/assets/index-' + pageBuild + '.js', name)) {
          await saveShellName(name, key);
          break;
        }
      }
    } else if (!pageBuild && selected) {
      // Legacy pages cannot identify themselves, but must keep their shell.
      await saveShellName(selected, key);
    }
  }
}

// Two slots are a hard budget, not permission to remove an open window's
// lazy chunks. Pause the next download if both builds are still needed.
async function liveShells(names) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const live = new Set(windows.map(client => CLIENT_PREFIX + client.id));
  for (const id of fallbackWindows.keys()) {
    if (!live.has(CLIENT_PREFIX + id)) fallbackWindows.delete(id);
  }
  const used = new Set();
  if (!await caches.has(SELECTION_CACHE)) return { used, unknown: live.size > 0 };
  const state = await caches.open(SELECTION_CACHE);
  for (const request of await state.keys()) {
    const key = new URL(request.url).pathname;
    if (key.startsWith(CLIENT_PREFIX) && !live.has(key)) await state.delete(request);
  }
  let unknown = false;
  for (const key of live) {
    const name = await readShellName(key);
    if (name && names.includes(name)) used.add(name);
    else if (name !== NETWORK_ONLY) unknown = true;
  }
  return { used, unknown };
}

async function keepShells(current, names) {
  for (const name of names) {
    if (name.startsWith(CACHE_PREFIX) && name !== current && name !== CACHE_NAME) await caches.delete(name);
  }
}

// CacheStorage.open creates absent caches. Serialize the check and open
// across workers so a late write cannot recreate a retired third build.
// Do not hold the lock during a download.
function changeShells(action, signal) {
  const locks = self.navigator.locks;
  if (!locks) return action();
  return signal ? locks.request('rd-web-shells', { signal }, action) : locks.request('rd-web-shells', action);
}

async function shellNames() {
  return (await caches.keys()).filter(name => name.startsWith(CACHE_PREFIX));
}

function shellState(state) {
  // Keep the existing marker body readable by older workers.
  return new Response(state, { headers: {
    [SLOT_HEADER]: '2', [BUILD_HEADER]: CLIENT_RELEASE.build, [TIME_HEADER]: String(CLIENT_RELEASE.builtAt),
  } });
}

// Markers are written only after the complete shell has been validated. Old
// workers used the same marker without release metadata; retain them as a
// fallback, but never infer ordering from package versions or entry hashes.
async function shellRelease(name) {
  const marker = await cachedResponse(SHELL_STATE, name);
  const build = marker?.headers.get(BUILD_HEADER);
  const builtAt = Number(marker?.headers.get(TIME_HEADER));
  if (validBuild(build) && validTime(builtAt)) return { build, builtAt };
  if (name === CACHE_NAME && marker) return CLIENT_RELEASE;
  const html = await (await cachedResponse('/', name))?.text();
  return pageRelease(html);
}

function pageRelease(html) {
  if (!html?.includes('id="root"')) return;
  const build = html.match(/<script\b[^>]*\bsrc="\/assets\/index-([\w-]{8,64})\.js"/)?.[1];
  const builtAt = Number(html.match(/<meta name="rd-build-time" content="(\d+)">/)?.[1]);
  return build && { build, ...(validTime(builtAt) && { builtAt }) };
}

function newer(candidate, current) {
  return candidate && candidate.build !== current?.build && validTime(candidate.builtAt) &&
    validTime(current?.builtAt) && candidate.builtAt > current.builtAt;
}

function existingShell(name = CACHE_NAME) {
  return changeShells(async () => await caches.has(name) ? caches.open(name) : undefined);
}

async function cleanShells() {
  const names = await shellNames();
  const selected = await readShellName();
  const { used, unknown } = await liveShells(names);
  const previous = [...used].find(name => name !== CACHE_NAME);
  const { active, installing, waiting } = self.registration;
  if (active !== self.serviceWorker || installing || waiting || unknown) return;
  await keepShells(selected && selected !== CACHE_NAME ? selected : previous, names);
}

function validAsset(path, response) {
  if (!response?.ok) return false;
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (/\.js(?:\?|$)/.test(path)) return /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(type);
  if (path.endsWith('.css')) return type === 'text/css';
  return type !== 'text/html';
}

async function reuseBuildAsset(cache, current, path) {
  const response = await cachedResponse(path, current);
  if (response?.status !== 200 || response.redirected || !validAsset(path, response)) return false;
  await cache.put(path, response);
  return true;
}

function matchesBuild(html) {
  return pageRelease(html)?.build === CLIENT_RELEASE.build && PRECACHE_ASSETS.every(asset => html.includes(asset));
}

async function fetchInstallPage(signal) {
  const path = '/?_rd_build=' + CLIENT_RELEASE.build;
  for (const url of [path, path + '&_rd_retry=' + Date.now()]) {
    const page = await fetch(new Request(url, { cache: 'no-store', signal }));
    if (page.status === 200 && page.headers.get('content-type')?.includes('text/html') &&
        matchesBuild(await page.clone().text())) return page;
  }
  throw new Error('Offline shell and startup assets belong to different builds');
}

async function missingAssets(cache) {
  const valid = await Promise.all(ALL_ASSETS.map(async path => validAsset(path, await cache.match(path))));
  return ALL_ASSETS.filter((_, index) => !valid[index]);
}

// Installation and approval can be days apart. Repair only the missing
// resources and never commit the choice until the complete build is usable.
async function verifyUpdate(existing) {
  const cache = existing ?? await changeShells(async () => {
    if (!await caches.has(CACHE_NAME)) {
      const names = await shellNames();
      const { active, waiting, installing } = self.registration;
      if (names.length >= 2 || installing || (waiting ?? active) !== self.serviceWorker) {
        throw new Error('Update was replaced');
      }
    }
    return caches.open(CACHE_NAME);
  });
  const signal = AbortSignal.timeout(4_000);
  const page = await cache.match('/');
  const html = page?.ok ? await page.text() : undefined;
  const missing = await missingAssets(cache);
  const replacement = matchesBuild(html) ? null : await fetchInstallPage(signal);
  if (missing.length) {
    await cache.addAll(missing.map(path => new Request(path, { cache: 'no-store', signal, integrity: INTEGRITY[path] })));
    if ((await missingAssets(cache)).length) throw new Error('Incomplete offline update');
  }
  signal.throwIfAborted();
  // A selected cache is live during repair. Publish its page only after the assets are ready.
  if (replacement) await cache.put('/', replacement);
  if (self.registration.active === self.serviceWorker) {
    await cache.put(SHELL_STATE, shellState('active'));
  }
}

async function currentShell(names, used) {
  const selected = await readShellName();
  if (selected && names.includes(selected)) return selected;
  // An unpinned client may have already switched to the second active
  // marker. Retain its live build instead of the first historical marker.
  if (used.size === 1) return [...used][0];
  if (names.length <= 1) return names[0];
  // Ordinary browser tabs and pre-selection installations may have no pin.
  let fallback;
  for (const name of names) {
    const state = await cachedResponse(SHELL_STATE, name);
    if (await state?.text() === 'active') return name;
    if (!fallback && await cachedResponse('/', name)) fallback = name;
  }
  return await legacyShell(names) ?? fallback;
}

async function prepareShell() {
  // Make room before opening the new cache. An active worker may itself
  // be a superseded download that the user never selected.
  const names = await shellNames();
  const { used, unknown } = await liveShells(names);
  const current = await currentShell(names, used);
  const currentRelease = current && await shellRelease(current);
  if (currentRelease && validTime(currentRelease.builtAt) && CLIENT_RELEASE.builtAt < currentRelease.builtAt) {
    throw new Error('Ignored an older build');
  }
  const retired = names.filter(name => name !== current && name !== CACHE_NAME);
  if (retired.length && (unknown || retired.some(name => used.has(name)))) {
    throw new Error(DEFERRED_ERROR);
  }
  // Older workers reopen their deleted cache on every GET_RELEASE. Retire
  // them before allocating a replacement. The selected app stays pinned.
  if (current && self.registration.installing === self.serviceWorker && current === await readShellName()) {
    for (const name of names) {
      if (name === current || name === CACHE_NAME) continue;
      const marker = await cachedResponse(SHELL_STATE, name);
      if (marker && !marker.headers.has(SLOT_HEADER)) return null;
    }
  }
  await keepShells(current, names);
  const reuse = current === CACHE_NAME || !!await cachedResponse(SHELL_STATE);
  return { current, reuse, cache: await caches.open(CACHE_NAME) };
}

async function installShell() {
  const signal = AbortSignal.timeout(INSTALL_TIMEOUT_MS);
  let plan;
  try {
    plan = await changeShells(prepareShell, signal);
  } catch (error) {
    if (error.message === DEFERRED_ERROR) {
      for (const client of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
        client.postMessage?.({ type: 'RELEASE_DEFERRED', release: CLIENT_RELEASE });
      }
    }
    throw error;
  }
  // Activation drops the superseded slot. The first release probe then
  // fills it via verifyUpdate before offering the new build.
  if (!plan) return self.skipWaiting();
  const { current, reuse, cache } = plan;
  // A rollback can reinstall a build that another window is still running.
  // A failed repair must not delete that window's cache.
  if (reuse) return verifyUpdate(cache);
  try {
    // Only content-hashed Vite URLs are immutable across builds. Revalidate public files every time.
    const requests = SHELL_ASSETS.map(path => new Request(path, { cache: 'no-cache', signal }));
    await Promise.all([...BUILD_ASSETS].map(async path => {
      const immutable = /-[A-Za-z0-9_-]{8,}\.[^.]+$/.test(path);
      if (current && immutable && await reuseBuildAsset(cache, current, path)) return;
      // Reuse the page's HTTP cache and give interactive requests priority over offline-only work.
      requests.push(new Request(path, {
        cache: immutable ? 'default' : 'no-cache',
        integrity: INTEGRITY[path], signal,
        priority: PRECACHE_ASSETS.includes(path) ? 'auto' : 'low',
      }));
    }));
    // A proxy may still serve the previous HTML at '/'. Cache the verified page under the offline key.
    signal.throwIfAborted();
    await cache.put('/', await fetchInstallPage(signal));
    await cache.addAll(requests);
    signal.throwIfAborted();
    // Some static hosts return the SPA document with status 200 for missing assets.
    const missing = await missingAssets(cache);
    if (missing.length) throw new Error('Invalid offline asset ' + missing[0]);
    // 2.1.3's bootstrap redirects on a gateway version mismatch. Keep the
    // compatible bootstrap with that page, independent of the download slot.
    if (current && !await cachedResponse(SHELL_STATE, current) && await cachedResponse('/', current)) {
      const key = '/theme-bootstrap.js?v=3';
      const legacy = await existingShell(current);
      if (legacy) await legacy.put(key, await cache.match(key));
    }
    signal.throwIfAborted();
    await cache.put(SHELL_STATE, shellState('waiting'));
  } catch (error) {
    await changeShells(() => caches.delete(CACHE_NAME));
    throw error;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(installShell().then(() => self.skipWaiting()));
});

async function reportRelease(event) {
  try {
    await changeShells(async () => {
      await rememberWindow(event);
      if (self.registration.active === self.serviceWorker) await cleanShells();
    });
  } catch {
    event.source?.postMessage({ type: 'RETAIN_FAILED' });
  }
  if (event.data.retainOnly) return;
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

function approveShell(standalone, expiresAt, allowWaiting = false) {
  return changeShells(async () => {
    const pin = standalone || await readShellName();
    const available = await caches.has(CACHE_NAME);
    const { active, installing, waiting } = self.registration;
    const currentWorker = allowWaiting ? (waiting ?? active) === self.serviceWorker : active === self.serviceWorker && !waiting;
    if (!available || installing || !currentWorker) throw new Error('Update was replaced');
    if (expiresAt !== undefined && (!Number.isFinite(expiresAt) || Date.now() >= expiresAt)) throw new Error('Update approval expired');
    const selected = await readShellName();
    const previous = selected && await shellRelease(selected);
    if (previous && validTime(previous.builtAt) && CLIENT_RELEASE.builtAt < previous.builtAt) {
      throw new Error('Ignored an older build');
    }
    if (pin) await saveShellName(CACHE_NAME);
  });
}

self.addEventListener('message', (event) => {
  if (event.data?.type === 'GET_RELEASE') {
    event.waitUntil(reportRelease(event));
  } else if ((event.data?.type === 'USE_RELEASE' && event.data.build === CLIENT_RELEASE.build) ||
      event.data?.type === 'RECOVER_RELEASE') {
    const port = event.ports?.[0];
    if (!port) return;
    event.waitUntil((async () => {
      try {
        await verifyUpdate();
        // A damaged current page cannot load the normal update handler.
        if (event.data.type === 'RECOVER_RELEASE' && self.registration.waiting === self.serviceWorker) {
          await self.skipWaiting();
        }
        await approveShell(event.data.standalone, event.data.expiresAt, event.data.type === 'RECOVER_RELEASE');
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
  event.waitUntil(changeShells(async () => {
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
    if (await caches.has(CACHE_NAME)) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(SHELL_STATE, shellState('active'));
    }
    await cleanShells();
  }).then(() => self.clients.claim()));
});

function cachedResponse(key, cacheName = CACHE_NAME) {
  return caches.match(key, { cacheName }).catch(() => undefined);
}

function storeResponse(key, response) {
  const copy = response.clone();
  const write = existingShell().then(cache => cache?.put(key, copy));
  return { response, write };
}

// The bootstrap may have been evicted along with the page. Keep retry usable without it.
function recoveryPage(params) {
  const zh = /^zh\b/i.test(self.navigator.language);
  const message = zh ? '页面加载失败，请检查网络后重试。' : 'Unable to load the page. Check your connection and try again.';
  params.set('_rd_retry', String(Date.now()));
  const query = params.toString().replaceAll('&', '&amp;');
  return new Response(
    `<!doctype html><html lang="${zh ? 'zh-CN' : 'en'}"><meta charset="utf-8">` +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>html{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;' +
    'font:16px/1.5 system-ui,sans-serif;text-align:center}main{padding:20px}' +
    'a,button{display:inline-block;padding:10px 20px;margin:4px;border:0;border-radius:6px;' +
    'font:inherit;background:#1466b6;color:white;cursor:pointer;text-decoration:none}</style>' +
    `<main id="app-splash" data-recovery><p role="alert">${message}</p>` +
    `<a href="?${query}">${zh ? '重新加载' : 'Reload'}</a></main>` +
    '<script src="/theme-bootstrap.js?v=3"></script></html>',
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  );
}

// A navigation is the user's consent to load another complete build. Never
// reload a running document; even an activated worker retains its lazy assets.
async function usableShell(name) {
  if (!name) return;
  const page = await cachedResponse('/', name);
  if (!page?.ok) return;
  const html = await page.clone().text();
  const assets = [...html.matchAll(/\b(?:src|href)="(\/assets\/[^"]+)"/g)].map(match => match[1]);
  if (!assets.some(path => /^\/assets\/index-[\w-]{8,64}\.js$/.test(path))) return;
  if (!(await Promise.all(assets.map(async path => validAsset(path, await cachedResponse(path, name))))).every(Boolean)) return;
  return { name, page, release: await shellRelease(name) };
}

async function bestShell() {
  const selected = await readShellName();
  const names = await shellNames();
  let best = await usableShell(selected);
  for (const name of names) {
    if (name === best?.name || !await cachedResponse(SHELL_STATE, name)) continue;
    const shell = await usableShell(name);
    if (shell && (!best || newer(shell.release, best.release))) best = shell;
  }
  return best ?? await usableShell(await legacyShell(names));
}

// Cache writes and worker installation are never on the online startup path.
async function retainOnlinePage(build, clientId) {
  if (build !== CLIENT_RELEASE.build) {
    if (clientId) await saveShellName(NETWORK_ONLY, CLIENT_PREFIX + clientId);
    if (!self.registration.installing && !self.registration.waiting) await self.registration.update();
    return;
  }
  if (!await cachedResponse(SHELL_STATE) || !await cachedResponse('/')) await verifyUpdate();
  await rememberNavigation(CACHE_NAME, clientId);
}

async function rememberNavigation(name, clientId) {
  await changeShells(async () => {
    if (!await caches.has(name)) return;
    await saveShellName(name);
    if (clientId) await saveShellName(name, CLIENT_PREFIX + clientId);
  }, AbortSignal.timeout(1_000));
}

async function fetchNavigation(request, clientId) {
  const params = new URL(request.url).searchParams;
  if (params.get('_rd_retry') !== 'offline') {
    try {
      const page = await fetch(request, { cache: 'no-store', signal: AbortSignal.timeout(4_000) });
      if (page.status === 200 && page.headers.get('content-type')?.includes('text/html')) {
        // Reject proxy error pages, truncated documents and stale CDN responses.
        const html = await page.clone().text();
        const release = pageRelease(html);
        if (release?.builtAt >= CLIENT_RELEASE.builtAt) {
          return { response: page, write: retainOnlinePage(release.build, clientId) };
        }
      }
    } catch { /* Offline or timed out. */ }
  }
  try {
    const shell = await bestShell();
    if (shell) {
      await rememberNavigation(shell.name, clientId).catch(() => {});
      if (clientId) fallbackWindows.set(clientId, shell.name);
      return { response: shell.page };
    }
  } catch { /* Storage may be unavailable. */ }
  return { response: recoveryPage(params) };
}

async function fetchPublicAsset(request, clientId) {
  const path = new URL(request.url).pathname;
  const key = ICONS.has(path) ? path : request;
  const fallback = fallbackWindows.get(clientId);
  if (fallback) {
    const asset = await cachedResponse(key, fallback);
    if (validAsset(path, asset)) return asset;
  }
  try {
    const response = await fetch(request, { cache: 'no-store', signal: AbortSignal.timeout(3_000) });
    if (validAsset(path, response) && (await response.clone().arrayBuffer()).byteLength) return response;
  } catch { /* The bootstrap and manifest are also available offline. */ }
  const retained = clientId && await readShellName(CLIENT_PREFIX + clientId).catch(() => undefined);
  for (const name of new Set([retained, CACHE_NAME, await readShellName().catch(() => undefined)])) {
    if (!name) continue;
    const asset = await cachedResponse(key, name);
    if (validAsset(path, asset)) return asset;
  }
  return Response.error();
}

async function fetchAsset(request, path, clientId) {
  // Content-hashed assets are immutable. Older windows can still request their
  // own lazy chunks after those files have disappeared from the server.
  const current = BUILD_ASSETS.has(path);
  if (current) {
    const cached = await cachedResponse(request);
    if (validAsset(path, cached)) return { response: cached };
  }
  const keys = clientId ? [CLIENT_PREFIX + clientId, SELECTION_KEY] : [SELECTION_KEY];
  const retained = await Promise.all(keys.map(selection => readShellName(selection).catch(() => undefined)));
  for (const name of new Set([...retained, ...await shellNames().catch(() => [])])) {
    if (!name || name === CACHE_NAME || name === NETWORK_ONLY) continue;
    const cached = await cachedResponse(request, name);
    if (validAsset(path, cached)) return { response: cached };
  }
  // An entry that stalls after the headers must still trigger the offline fallback.
  const integrity = current ? INTEGRITY[path] : undefined;
  const response = await fetch(request, {
    signal: AbortSignal.timeout(8_000),
    ...(integrity && { integrity }),
  });
  return current && response.type === 'basic' && validAsset(path, response)
    ? storeResponse(request, response) : { response };
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname === '/version.json' ||
      url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;

  if (url.pathname === '/theme-bootstrap.js' || request.destination === 'manifest' || ICONS.has(url.pathname)) {
    event.respondWith(fetchPublicAsset(request, event.clientId));
    return;
  }
  const navigation = request.mode === 'navigate';
  if (!navigation && (!url.pathname.startsWith('/assets/') || url.search)) return;
  const result = navigation
    ? fetchNavigation(request, event.resultingClientId)
    : fetchAsset(request, url.pathname, event.clientId);

  // Clone before exposing the response stream, but keep writes off the response path.
  event.waitUntil(result.then(({ write }) => write).catch(() => undefined));
  event.respondWith(result.then(({ response }) => response));
});
