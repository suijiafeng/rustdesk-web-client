import { createReleaseProbe, isNewer, parseRelease, type ClientRelease } from './clientRelease';
import { recordIssue } from './errorLog';

export function updateUrl(href: string, build: string): URL {
  const page = new URL(href);
  // theme-bootstrap removes this parameter on the next load and prevents redirect loops.
  page.searchParams.set('_rd_build', build);
  return page;
}

function report(error: unknown) {
  void recordIssue('logPwa', error, 'warning');
}

export async function activateClientUpdate(worker: ServiceWorker, build: string) {
  if (worker.state === 'activated') return;
  // Only the worker that confirmed this build can serve its verified shell.
  // Navigating on timeout would let an old controller load stale HTML again.
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      window.clearTimeout(timer);
      worker.removeEventListener('statechange', changed);
      if (error) reject(error);
      else resolve();
    };
    const changed = () => {
      if (worker.state === 'activated') finish();
      if (worker.state === 'redundant') finish(new Error('Update was replaced before activation'));
    };
    const timer = window.setTimeout(() => finish(new Error('Update activation timed out')), 8_000);
    worker.addEventListener('statechange', changed);
    try {
      if (worker.state === 'installed') worker.postMessage({ type: 'SKIP_WAITING', build });
      else changed();
    } catch (error) {
      finish(error);
    }
  });
}

// The browser may already have activated this worker while the app was closed.
// Wait for confirmation that subsequent launches will use the approved cache.
export function selectClientUpdate(worker: ServiceWorker, build: string, standalone: boolean) {
  return new Promise<void>((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const finish = (error?: unknown) => {
      window.clearTimeout(timer);
      port1.close();
      if (error) reject(error);
      else resolve();
    };
    const timer = window.setTimeout(() => finish(new Error('Update confirmation timed out')), 5_000);
    port1.onmessage = event => finish(event.data?.build === build ? undefined : new Error('Update was not saved'));
    try {
      worker.postMessage({ type: 'USE_RELEASE', build, standalone }, [port2]);
    } catch (error) {
      finish(error);
    }
  });
}

// One monitor per page, independent of the React tree and of service worker support.
export type UpdateReadiness = 'preparing' | 'download-failed' | 'ready' | 'network-only';

export function watchClientUpdates(
  onChange: (release: ClientRelease | null, worker?: ServiceWorker, readiness?: UpdateReadiness) => void,
  { version = __APP_VERSION__, builtAt = Date.parse(__APP_BUILD_TIME__), standalone = false }:
    { version?: string; builtAt?: number; standalone?: boolean } = {},
) {
  const entry = document.querySelector('script[type="module"][src^="/assets/index-"]');
  const build = entry?.getAttribute('src')?.match(/^\/assets\/index-([\w-]{8,64})\.js$/)?.[1];
  if (!build) return;
  const page = { build, version, builtAt };
  const probe = createReleaseProbe();
  let target: ClientRelease = page;
  let manifest: ClientRelease | undefined;
  let originBuild: string | undefined;
  let checking = false;
  let failed = false;
  let lastCheck = 0;
  let lastWorkerCheck = 0;
  let registration: ServiceWorkerRegistration | undefined;
  let registering = false;
  let updatingWorker = false;
  let downloadFailed = false;
  let retryTimer: number | undefined;
  let retryDelay = 5_000;
  const releases = new WeakMap<ServiceWorker, ClientRelease>();
  const incomplete = new WeakSet<ServiceWorker>();
  const canRegister = window.isSecureContext && 'serviceWorker' in navigator;
  let networkOnly = !canRegister;

  function checkWorker() {
    if (!registration || updatingWorker || registration.installing || document.hidden || !navigator.onLine) return;
    updatingWorker = true;
    lastWorkerCheck = Date.now();
    // update() may resolve with the old worker or before installation fails.
    // Only a reply from the actual active/waiting worker confirms the build.
    void registration.update().catch(error => {
      downloadFailed = true;
      report(error);
    }).finally(() => {
      updatingWorker = false;
      inspectWorkers();
    });
  }

  function cancelRetry() {
    if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    retryTimer = undefined;
    retryDelay = 5_000;
  }

  function syncWorker() {
    const update = target.build !== page.build ? target : null;
    if (!registration) {
      onChange(update, undefined, networkOnly ? 'network-only' : downloadFailed ? 'download-failed' : 'preparing');
      return;
    }
    const { active, waiting, installing } = registration;
    if (installing) {
      onChange(update, undefined, 'preparing');
      return;
    }
    // The manifest can arrive well before installShell has verified every asset.
    // Keep an offer bound to that worker as it moves from waiting to active.
    const running = !waiting && active && active.state !== 'redundant' && releases.get(active)?.build === target.build
      ? active : undefined;
    const ready = waiting?.state === 'installed' && releases.get(waiting)?.build === target.build ? waiting : undefined;
    const worker = running ?? ready;
    if (worker && update) onChange(update, worker, 'ready');
    else onChange(update, undefined, downloadFailed ? 'download-failed' : 'preparing');
    if (running?.state === 'activated' || (ready && update)) {
      cancelRetry();
      return;
    }
    if (ready) {
      // The online navigation may already be showing the new release.
      try { ready.postMessage({ type: 'SKIP_WAITING', build: page.build, automatic: true }); }
      catch (error) { report(error); }
    }
    if (retryTimer === undefined && !document.hidden && navigator.onLine) {
      retryTimer = window.setTimeout(() => {
        retryTimer = undefined;
        retryDelay = Math.min(retryDelay * 2, 60_000);
        checkWorker();
        syncWorker();
      }, retryDelay);
    }
  }

  function reconcile(release?: ClientRelease) {
    const previous = target;
    const manifestChanged = release && manifest && release.build !== manifest.build;
    if (release) manifest = release;
    target = page;
    const { active, waiting } = registration ?? {};
    // A waiting worker replaces the previous download, even on a rollback.
    const latest = waiting ?? active;
    for (const candidate of [manifest, latest && releases.get(latest)]) {
      if (candidate && (!originBuild || originBuild === candidate.build) && isNewer(candidate, target)) {
        target = candidate;
      }
    }
    if (target.build !== previous.build) {
      downloadFailed = false;
      cancelRetry();
      if (!latest || releases.get(latest)?.build !== target.build) checkWorker();
    } else if (manifestChanged && !originBuild && target.build !== release.build && target !== page) {
      // Distinguish a withdrawn static build from a stale CDN manifest.
      checkWorker();
    }
    syncWorker();
  }

  function inspectWorkers(retainPage = false) {
    if (!registration) return;
    for (const worker of [registration.active, registration.waiting]) {
      if (!worker || (releases.has(worker) && !retainPage)) continue;
      try {
        worker.postMessage({ type: 'GET_RELEASE', pageBuild: page.build, keepBuild: standalone ? page.build : undefined });
      } catch (error) { report(error); }
    }
    syncWorker();
  }

  async function check() {
    if (document.hidden || !navigator.onLine || checking) return;
    checking = true;
    lastCheck = Date.now();
    let result;
    try {
      result = await probe();
      failed = false;
    } catch (error) {
      if (!failed) report(error);
      failed = true;
    } finally {
      checking = false;
    }
    originBuild = result?.originBuild;
    reconcile(result?.release);
    // On static hosting an independent worker check can discover updates even
    // when a proxy serves a stale version.json with HTTP 200.
    if (!registration && document.readyState === 'complete') void register();
    const originConfirmed = originBuild === target.build;
    if (lastCheck - lastWorkerCheck >= (originConfirmed ? 60 * 60_000 : 15_000)) checkWorker();
  }

  const resume = () => {
    if (Date.now() - lastCheck >= 5_000) void check();
  };
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('focus', resume);
  window.addEventListener('pageshow', event => { if (event.persisted) void check(); });
  window.addEventListener('online', () => {
    inspectWorkers();
    void check();
  });
  window.setInterval(check, 15_000);
  void check();

  const checkNow = () => {
    inspectWorkers();
    checkWorker();
    return check();
  };
  if (!canRegister) return checkNow;
  // Installation can happen in an existing tab after the first handshake.
  window.addEventListener('appinstalled', () => {
    standalone = true;
    inspectWorkers(true);
  }, { once: true });
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // The first handshake may have reached this page's worker while it
    // was still waiting and therefore unable to save the initial choice.
    const active = registration?.active;
    inspectWorkers(standalone && !!active && releases.get(active)?.build === page.build);
    resume();
  });
  navigator.serviceWorker.addEventListener('message', event => {
    const { active, waiting } = registration ?? {};
    const worker = event.source;
    if (!worker || (worker !== active && worker !== waiting)) return;
    if (event.data?.type === 'RETAIN_FAILED') {
      report(new Error('Could not retain the installed client'));
      return;
    }
    if (event.data?.type === 'RELEASE_INCOMPLETE') {
      if (!incomplete.has(worker)) report(new Error('Incomplete offline update'));
      incomplete.add(worker);
      downloadFailed = true;
      releases.delete(worker);
      syncWorker();
      return;
    }
    if (event.data?.type !== 'CLIENT_RELEASE' || releases.has(worker)) return;
    try {
      const release = parseRelease(event.data.release);
      incomplete.delete(worker);
      downloadFailed = false;
      releases.set(worker, release);
      // A new worker may have arrived after the last successful gateway probe.
      if (originBuild && originBuild !== release.build && isNewer(release, target)) void check();
      reconcile();
    } catch (error) {
      report(error);
    }
  });
  async function register() {
    if (!canRegister || registering || registration) return;
    registering = true;
    try {
      const reg = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
      registration = reg;
      lastWorkerCheck = Date.now();
      const watchInstall = () => {
        const worker = reg.installing;
        if (!worker) return;
        downloadFailed = false;
        // The new install reuses the download slot. If it fails, require
        // a fresh confirmation before offering the previous worker again.
        const prior = reg.waiting ?? reg.active;
        if (prior && releases.get(prior)?.build !== page.build) releases.delete(prior);
        syncWorker();
        worker.addEventListener('statechange', () => {
          if (worker.state === 'redundant') downloadFailed = true;
          inspectWorkers();
        });
      };
      watchInstall();
      reg.addEventListener('updatefound', watchInstall);
      inspectWorkers();
    } catch (error) {
      report(error);
      // A host without a worker can still offer a normal online refresh.
      networkOnly = !standalone && !navigator.serviceWorker.controller;
      downloadFailed = !networkOnly;
      syncWorker();
    } finally {
      registering = false;
    }
  }
  if (document.readyState === 'complete') void register();
  else window.addEventListener('load', register, { once: true });
  return checkNow;
}
