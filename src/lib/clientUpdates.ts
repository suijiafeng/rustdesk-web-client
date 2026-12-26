import { createReleaseProbe, isNewer, parseRelease, type ClientRelease } from './clientRelease';
import { recordIssue } from './errorLog';

export function updateUrl(href: string, build: string): URL {
  const page = new URL(href);
  // theme-bootstrap removes this parameter on the next load and prevents redirect loops.
  page.searchParams.set('_rd_build', build);
  return page;
}

const WORKER_REQUEST_TIMEOUT_MS = 15_000;
const PREPARE_TIMEOUT_MS = 30_000;

function withDeadline<T>(promise: Promise<T>, timeout: number, message: string): Promise<T> {
  let timer: number | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error(message)), timeout);
    }),
  ]).finally(() => window.clearTimeout(timer));
}

function report(error: unknown) {
  void recordIssue('logPwa', error, 'warning');
}

export async function activateClientUpdate(worker: ServiceWorker, build: string) {
  if (worker.state === 'activated') return;
  // Only the worker that confirmed this build can serve its verified shell.
  // Navigating on timeout would let an old controller load stale HTML again.
  await new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      window.clearInterval(poll);
      worker.removeEventListener('statechange', changed);
      navigator.serviceWorker?.removeEventListener('controllerchange', changed);
      if (error) reject(error);
      else resolve();
    };
    const changed = () => {
      if (worker.state === 'activated') finish();
      if (worker.state === 'redundant') finish(new Error('Update was replaced before activation'));
    };
    const timer = window.setTimeout(() => finish(new Error('Update activation timed out')), 8_000);
    const poll = window.setInterval(changed, 250);
    worker.addEventListener('statechange', changed);
    navigator.serviceWorker?.addEventListener('controllerchange', changed);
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
      worker.postMessage({ type: 'USE_RELEASE', build, standalone, expiresAt: Date.now() + 5_000 }, [port2]);
    } catch (error) {
      finish(error);
    }
  });
}

// One monitor per page, independent of the React tree and of service worker support.
export type UpdateReadiness = 'preparing' | 'download-failed' | 'deferred' | 'ready' | 'network-only';
export type UpdateCheckResult = 'latest' | 'available' | 'failed' | 'unconfirmed';
type ProbeResult = Awaited<ReturnType<ReturnType<typeof createReleaseProbe>>>;
type CheckResult = { status: 'checked'; result: ProbeResult } | { status: 'failed' | 'unconfirmed' };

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
  let checking: Promise<CheckResult> | undefined;
  let failed = false;
  let lastCheck = 0;
  let lastWorkerCheck = 0;
  let registration: ServiceWorkerRegistration | undefined;
  let registering = false;
  let updatingWorker: Promise<boolean> | undefined;
  let downloadFailed = false;
  let prepareStarted = Date.now();
  let deferredBuild: string | undefined;
  const installWorkers = new WeakSet<ServiceWorker>();
  let retryTimer: number | undefined;
  let retryDelay = 5_000;
  const releases = new WeakMap<ServiceWorker, ClientRelease>();
  const incomplete = new WeakSet<ServiceWorker>();
  const canRegister = window.isSecureContext && 'serviceWorker' in navigator;
  let networkOnly = !canRegister;

  function checkWorker() {
    if (updatingWorker) return updatingWorker;
    if (!registration || registration.installing || document.hidden || !navigator.onLine) return;
    const current = registration;
    lastWorkerCheck = Date.now();
    // update() may resolve with the old worker or before installation fails.
    // Only a reply from the actual active/waiting worker confirms the build.
    updatingWorker = withDeadline(current.update(), WORKER_REQUEST_TIMEOUT_MS, 'Service worker update check timed out').then(() => true).catch(error => {
      downloadFailed = true;
      report(error);
      return false;
    }).finally(() => {
      updatingWorker = undefined;
      inspectWorkers();
    });
    return updatingWorker;
  }

  function cancelRetry() {
    if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    retryTimer = undefined;
    retryDelay = 5_000;
  }

  function scheduleRetry() {
    if (retryTimer !== undefined || document.hidden || !navigator.onLine) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = undefined;
      retryDelay = Math.min(retryDelay * 2, 60_000);
      if (registration) {
        checkWorker();
        inspectWorkers();
      } else {
        void register();
        syncWorker();
      }
    }, retryDelay);
  }

  function pendingReadiness(): UpdateReadiness {
    if (deferredBuild === target.build) return 'deferred';
    return downloadFailed || Date.now() - prepareStarted >= PREPARE_TIMEOUT_MS
      ? 'download-failed' : 'preparing';
  }

  function syncWorker() {
    const update = target.build !== page.build ? target : null;
    if (!registration) {
      onChange(update, undefined, networkOnly ? 'network-only' : pendingReadiness());
      if (update && !networkOnly) scheduleRetry();
      return;
    }
    const { active, waiting, installing } = registration;
    if (installing) {
      onChange(update, undefined, pendingReadiness());
      scheduleRetry();
      return;
    }
    // The manifest can arrive well before installShell has verified every asset.
    // Keep an offer bound to that worker as it moves from waiting to active.
    const running = !waiting && active && active.state !== 'redundant' && releases.get(active)?.build === target.build
      ? active : undefined;
    const ready = waiting?.state === 'installed' && releases.get(waiting)?.build === target.build ? waiting : undefined;
    const worker = running ?? ready;
    if (worker && update) onChange(update, worker, 'ready');
    else onChange(update, undefined, pendingReadiness());
    if (running?.state === 'activated' || (ready && update)) {
      cancelRetry();
      return;
    }
    if (ready) {
      // The online navigation may already be showing the new release.
      try { ready.postMessage({ type: 'SKIP_WAITING', build: page.build, automatic: true }); }
      catch (error) { report(error); }
    }
    scheduleRetry();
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
      deferredBuild = undefined;
      prepareStarted = Date.now();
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

  async function runCheck(): Promise<CheckResult> {
    lastCheck = Date.now();
    let result;
    try {
      result = await withDeadline(probe(), 12_000, 'Client release check timed out');
      failed = false;
    } catch (error) {
      if (!failed) report(error);
      failed = true;
    }
    originBuild = result?.originBuild;
    reconcile(result?.release);
    // On static hosting an independent worker check can discover updates even
    // when a proxy serves a stale version.json with HTTP 200.
    if (!registration && document.readyState === 'complete') void register();
    const originConfirmed = originBuild === target.build;
    if (lastCheck - lastWorkerCheck >= (originConfirmed ? 60 * 60_000 : 15_000)) checkWorker();
    return result ? { status: 'checked', result } : { status: 'failed' };
  }

  function check(): Promise<CheckResult> {
    if (!navigator.onLine) return Promise.resolve({ status: 'failed' });
    if (document.hidden) return Promise.resolve({ status: 'unconfirmed' });
    checking ??= runCheck().finally(() => { checking = undefined; });
    return checking;
  }

  const resume = () => {
    if (document.hidden || !navigator.onLine) return;
    inspectWorkers();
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

  const checkNow = async (): Promise<UpdateCheckResult> => {
    inspectWorkers();
    const workerCheck = checkWorker();
    const outcome = await check();
    // The manual action waits for the current worker request; normal polling
    // remains independent. Installation and release messages can arrive later.
    if (outcome.status !== 'checked') return outcome.status;
    const pending = updatingWorker ?? workerCheck;
    let workerResult: boolean | undefined;
    if (pending) {
      let timer: number | undefined;
      workerResult = await Promise.race([
        pending,
        new Promise<undefined>(resolve => {
          timer = window.setTimeout(() => resolve(undefined), 5_000);
        }),
      ]).finally(() => window.clearTimeout(timer));
    }
    if (!navigator.onLine) return 'failed';
    if (document.hidden) return 'unconfirmed';
    if (target.build !== page.build) return 'available';
    if (workerResult === false) return 'failed';
    const { result } = outcome;
    const active = registration?.active;
    // A stale static manifest alone is not confirmation. A check is conclusive
    // only once both the network release and the actual active worker agree.
    if (workerResult === true && !updatingWorker && result.release.build === page.build &&
        (!result.originBuild || result.originBuild === page.build) && active?.state === 'activated' && releases.get(active)?.build === page.build &&
        !registration?.waiting && !registration?.installing) return 'latest';
    return 'unconfirmed';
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
    if (event.data?.type === 'RELEASE_DEFERRED' && worker && installWorkers.has(worker as ServiceWorker)) {
      try {
        const release = parseRelease(event.data.release);
        if (release.build === target.build) {
          deferredBuild = release.build;
          syncWorker();
        }
      } catch (error) { report(error); }
      return;
    }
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
      if (deferredBuild === release.build) deferredBuild = undefined;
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
      const reg = await withDeadline(navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }),
        WORKER_REQUEST_TIMEOUT_MS, 'Service worker registration timed out');
      registration = reg;
      lastWorkerCheck = Date.now();
      const watchInstall = () => {
        const worker = reg.installing;
        if (!worker) return;
        installWorkers.add(worker);
        downloadFailed = false;
        deferredBuild = undefined;
        prepareStarted = Date.now();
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
      networkOnly = !standalone && !navigator.serviceWorker.controller &&
        !(error instanceof Error && error.message === 'Service worker registration timed out');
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
