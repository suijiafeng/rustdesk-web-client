const CACHE_PREFIX = 'rd-web-shell-';
const CACHE_NAME = `${CACHE_PREFIX}v8`;
const MAX_ASSET_CACHE_ENTRIES = 64;
const SHELL_ASSETS = [
  '/',
  '/manifest.webmanifest',
  '/manifest.zh-CN.webmanifest',
  '/theme-bootstrap.js?v=2',
  '/icon.svg',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-192.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
];

async function trimAssetCache(cache) {
  const keys = await cache.keys();
  const assetKeys = keys.filter((req) => new URL(req.url).pathname.startsWith('/assets/'));
  if (assetKeys.length <= MAX_ASSET_CACHE_ENTRIES) return;
  const excess = assetKeys.length - MAX_ASSET_CACHE_ENTRIES;
  await Promise.all(assetKeys.slice(0, excess).map((req) => cache.delete(req)));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS.map(path => new Request(path, { cache: 'no-store' }))))
      .catch(() => undefined),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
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

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;

  // Never use the HTTP cache for the mutable shell. Keep the latest successful
  // navigation (including version recovery) under the offline root key.
  const navigation = request.mode === 'navigate';
  if (navigation || url.pathname === '/theme-bootstrap.js' || request.destination === 'manifest') {
    const key = navigation ? '/' : request;
    const network = fetch(request, { cache: 'no-store' });
    event.waitUntil(network.then(response => {
      if (!response.ok || (navigation && !response.headers.get('content-type')?.includes('text/html'))) return;
      const copy = response.clone();
      return caches.open(CACHE_NAME).then(cache => cache.put(key, copy));
    }).catch(() => undefined));
    event.respondWith(network.catch(async () =>
      await caches.match(key, { cacheName: CACHE_NAME }).catch(() => undefined) ||
      new Response(/^zh\b/i.test(self.navigator.language) ? '当前处于离线状态。' : 'You are offline.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      }),
    ));
    return;
  }

  // Immutable hashed assets: cache-first with bounded cache size.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(request, { cacheName: CACHE_NAME }).catch(() => undefined).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            if (response.ok && response.type === 'basic') {
              const copy = response.clone();
              caches
                .open(CACHE_NAME)
                .then((cache) => cache.put(request, copy).then(() => trimAssetCache(cache)))
                .catch(() => undefined);
            }
            return response;
          }),
      ),
    );
  }
});
