import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

function loadServiceWorker(options: {
  selected?: string;
  assets?: string[];
  integrity?: Record<string, string>;
  caches?: Record<string, Record<string, Response>>;
  fetchImpl?: (request: Request, init?: RequestInit) => Promise<Response>;
}) {
  const source = fs.readFileSync(path.resolve('public/sw.js'), 'utf8')
    .replace('/* CLIENT_RELEASE */ null', JSON.stringify({ build: 'current123', builtAt: 200 }))
    .replace('/* BUILD_ASSETS */', (options.assets ?? []).map(asset => JSON.stringify(asset)).join(','))
    .replace('/* PRECACHE_ASSETS */', (options.assets ?? []).map(asset => JSON.stringify(asset)).join(','))
    .replace('/* BUILD_INTEGRITY */', Object.entries(options.integrity ?? {})
      .map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(','));

  const store = new Map<string, Map<string, Response>>();
  for (const [name, entries] of Object.entries(options.caches ?? {})) {
    store.set(name, new Map(Object.entries(entries)));
  }
  if (options.selected) {
    const sel = store.get('rd-web-selection') ?? new Map<string, Response>();
    sel.set('/selected-shell', new Response(options.selected));
    store.set('rd-web-selection', sel);
  }
  const openCache = async (name: string) => {
    let map = store.get(name);
    if (!map) {
      map = new Map();
      store.set(name, map);
    }
    return {
      match: async (key: string | Request) => {
        const k = typeof key === 'string' ? key : new URL(key.url).pathname;
        return map!.get(k)?.clone();
      },
      put: async (key: string | Request, value: Response) => {
        const k = typeof key === 'string' ? key : new URL(key.url).pathname;
        map!.set(k, value.clone());
      },
      delete: async (key: string | Request) => {
        const k = typeof key === 'string' ? key : new URL(key.url).pathname;
        return map!.delete(k);
      },
      keys: async () => [...map!.keys()].map(k => new Request(`https://app.test${k}`)),
    };
  };
  const caches = {
    has: async (name: string) => store.has(name),
    open: openCache,
    keys: async () => [...store.keys()],
    match: async (key: string | Request, opts?: { cacheName?: string }) => {
      const k = typeof key === 'string' ? key : new URL(key.url).pathname;
      if (opts?.cacheName) return store.get(opts.cacheName)?.get(k)?.clone();
      for (const map of store.values()) {
        const hit = map.get(k);
        if (hit) return hit.clone();
      }
      return undefined;
    },
  };
  const listeners = new Map<string, (event: unknown) => void>();
  const serviceWorker = { id: 'sw' };
  const self = {
    location: { origin: 'https://app.test' },
    serviceWorker,
    registration: { active: serviceWorker, waiting: null, installing: null },
    clients: { matchAll: async () => [] },
    skipWaiting: async () => {},
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
  };
  const fetchCalls: Array<{ request: Request; init?: RequestInit }> = [];
  const context = vm.createContext({
    self,
    caches,
    URL,
    Request,
    Response,
    Headers,
    AbortSignal,
    AbortController,
    Set,
    Map,
    Promise,
    Date,
    Number,
    RegExp,
    Error,
    setTimeout,
    clearTimeout,
    fetch: async (request: Request, init?: RequestInit) => {
      fetchCalls.push({ request, init });
      return options.fetchImpl
        ? options.fetchImpl(request, init)
        : new Response('export default 1;', { headers: { 'content-type': 'application/javascript' } });
    },
  });
  vm.runInContext(source, context);
  return { store, listeners, fetchCalls, context };
}

test('rememberWindow ignores undefined pageBuild and falls back to selected shell for legacy pages', async () => {
  const sw = loadServiceWorker({
    selected: 'rd-web-shell-oldbuild',
    caches: {
      'rd-web-shell-oldbuild': {
        '/assets/index-undefined.js': new Response('wrong', { headers: { 'content-type': 'application/javascript' } }),
      },
      'rd-web-shell-other': {
        '/assets/index-undefined.js': new Response('wrong', { headers: { 'content-type': 'application/javascript' } }),
      },
    },
  });
  await vm.runInContext(
    `rememberWindow({ data: { pageBuild: undefined }, source: { id: 'win-1' } })`,
    sw.context,
  );
  const stored = await sw.store.get('rd-web-selection')?.get('/.rd-window/win-1')?.text();
  assert.equal(stored, 'rd-web-shell-oldbuild');
});

test('fetchAsset passes integrity when fetching a current build asset from the network', async () => {
  const assetPath = '/assets/SessionFiles-12345678.js';
  const digest = 'sha384-testdigest';
  const sw = loadServiceWorker({
    assets: [assetPath],
    integrity: { [assetPath]: digest },
  });
  const req = new Request(`https://app.test${assetPath}`);
  const result = await vm.runInContext(`fetchAsset`, sw.context)(req, assetPath, 'win-1');
  assert.ok(result.response.ok);
  assert.equal(sw.fetchCalls.length, 1);
  assert.equal(sw.fetchCalls[0].init?.integrity, digest);
});
