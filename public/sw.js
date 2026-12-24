const CACHE_PREFIX = 'rd-web-shell-';
const CLIENT_RELEASE = /* CLIENT_RELEASE */ null;
const CACHE_NAME = `${CACHE_PREFIX}__SHELL_REVISION__`;
const BUILD_ASSETS = new Set([/* BUILD_ASSETS */]);
const PRECACHE_ASSETS = [/* PRECACHE_ASSETS */];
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

async function fetchInstallPage() {
  const path = '/?_rd_build=' + CLIENT_RELEASE.build;
  for (const url of [path, path + '&_rd_retry=' + Date.now()]) {
    const page = await fetch(new Request(url, { cache: 'no-store' }));
    if (!page.ok) continue;
    const html = await page.clone().text();
    if (html && PRECACHE_ASSETS.every(asset => html.includes(asset))) return page;
  }
  throw new Error('Offline shell and startup assets belong to different builds');
}

async function installShell() {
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
        priority: PRECACHE_ASSETS.includes(path) ? 'auto' : 'low',
      }));
    }));
    // A proxy may still serve the previous HTML at '/'. Cache the verified page under the offline key.
    await cache.put('/', await fetchInstallPage());
    await cache.addAll(requests);
    // Some static hosts return the SPA document with status 200 for missing assets.
    await Promise.all([...SHELL_ASSETS, ...BUILD_ASSETS].map(async path => {
      if (!validAsset(path, await cache.match(path))) {
        throw new Error('Invalid offline asset ' + path);
      }
    }));
  } catch (error) {
    await caches.delete(CACHE_NAME);
    throw error;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(installShell());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'GET_RELEASE') {
    event.source?.postMessage({ type: 'CLIENT_RELEASE', release: CLIENT_RELEASE });
  } else if (event.data?.type === 'PAGE_BUILD') {
    // Pages opened before the release handshake still use PAGE_BUILD.
    if (event.data.build === CLIENT_RELEASE.build) event.waitUntil(self.skipWaiting());
    else event.source?.postMessage({ type: 'UPDATE_AVAILABLE', release: CLIENT_RELEASE });
  } else if (event.data?.type === 'SKIP_WAITING' && (!event.data.build || event.data.build === CLIENT_RELEASE.build)) {
    event.waitUntil(self.skipWaiting());
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  );
});

function cachedResponse(key) {
  return caches.match(key, { cacheName: CACHE_NAME }).catch(() => undefined);
}

function storeResponse(key, response) {
  const copy = response.clone();
  const write = caches.open(CACHE_NAME).then(cache => cache.put(key, copy));
  return { response, write };
}

async function fetchShell(request, navigation) {
  const key = navigation ? '/' : request;
  // Only an explicit upgrade to this exact build may bypass network-first navigation.
  // A manual retry always asks the network for a fresh copy.
  if (navigation) {
    const params = new URL(request.url).searchParams;
    if (params.get('_rd_build') === CLIENT_RELEASE.build && !params.has('_rd_retry')) {
      const verified = await cachedResponse('/');
      if (verified) return verified;
    }
  }
  // Only install writes the shell. An online navigation may already serve the next build.
  try {
    return await fetch(request, { cache: 'no-store' });
  } catch {
    const cached = await cachedResponse(key);
    return cached || new Response(/^zh\b/i.test(self.navigator.language) ? '当前处于离线状态。' : 'You are offline.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function fetchAsset(request, key) {
  const cached = await cachedResponse(key);
  if (cached) return { response: cached };
  const response = await fetch(request);
  return response.type === 'basic' && validAsset(new URL(request.url).pathname, response)
    ? storeResponse(key, response) : { response };
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname === '/version.json' ||
      url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;

  let result;
  const navigation = request.mode === 'navigate';
  if (navigation || url.pathname === '/theme-bootstrap.js' || request.destination === 'manifest') {
    event.respondWith(fetchShell(request, navigation));
    return;
  }
  if (ICONS.has(url.pathname)) {
    result = fetchAsset(request, url.pathname);
  } else if (BUILD_ASSETS.has(url.pathname) && !url.search) {
    result = fetchAsset(request, request);
  } else {
    return;
  }

  // Clone before exposing the response stream, but keep writes off the response path.
  event.waitUntil(result.then(({ write }) => write).catch(() => undefined));
  event.respondWith(result.then(({ response }) => response));
});
