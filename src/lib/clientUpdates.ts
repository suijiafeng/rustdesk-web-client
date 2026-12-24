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

let registration: ServiceWorkerRegistration | undefined;

export async function activateClientUpdate(build: string) {
  const worker = registration?.installing ?? registration?.waiting;
  if (!worker) return;
  // Let this worker finish switching offline caches before the navigation.
  // A stalled install must not block a network-first refresh indefinitely.
  await new Promise<void>(resolve => {
    const finish = () => {
      window.clearTimeout(timer);
      worker.removeEventListener('statechange', changed);
      resolve();
    };
    const changed = () => {
      if (worker.state === 'activated' || worker.state === 'redundant') finish();
      else if (worker.state === 'installed') {
        try {
          worker.postMessage({ type: 'SKIP_WAITING', build });
        } catch (error) {
          report(error);
          finish();
        }
      }
    };
    const timer = window.setTimeout(finish, 2_000);
    worker.addEventListener('statechange', changed);
    changed();
  });
}

// One monitor per page, independent of the React tree and of service worker support.
export function watchClientUpdates(
  onChange: (release: ClientRelease | null) => void,
  current = { version: __APP_VERSION__, builtAt: Date.parse(__APP_BUILD_TIME__) },
) {
  const entry = document.querySelector('script[type="module"][src^="/assets/index-"]');
  const build = entry?.getAttribute('src')?.match(/^\/assets\/index-([\w-]{8,64})\.js$/)?.[1];
  if (!build) return;
  const page = { build, ...current };
  const probe = createReleaseProbe();
  let target: ClientRelease = page;
  let originBuild: string | undefined;
  let checking = false;
  let failed = false;
  let lastCheck = 0;
  let lastWorkerCheck = 0;
  let registering = false;
  let updatingWorker = false;
  let retryTimer: number | undefined;
  let retryDelay = 5_000;
  const releases = new WeakMap<ServiceWorker, ClientRelease>();
  const canRegister = window.isSecureContext && 'serviceWorker' in navigator;

  function checkWorker() {
    if (!registration || updatingWorker || registration.installing || document.hidden || !navigator.onLine) return;
    updatingWorker = true;
    lastWorkerCheck = Date.now();
    // update() may resolve with the old worker or before installation fails.
    // Only a reply from the actual active/waiting worker confirms the build.
    void registration.update().catch(report).finally(() => {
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
    if (!registration) return;
    const { active, waiting } = registration;
    const running = active?.state === 'activated' && releases.get(active)?.build === target.build;
    const ready = waiting?.state === 'installed' && releases.get(waiting)?.build === target.build;
    if (running || (ready && target.build !== page.build)) {
      cancelRetry();
      return;
    }
    if (ready) {
      // The online navigation may already be showing the new release.
      try { waiting.postMessage({ type: 'SKIP_WAITING', build: page.build }); }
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
    if (originBuild && target.build !== originBuild) target = page;
    const { active, waiting } = registration ?? {};
    // A valid but stale manifest must never erase a newer worker notification.
    for (const candidate of [release, active && releases.get(active), waiting && releases.get(waiting)]) {
      if (candidate && (!originBuild || originBuild === candidate.build) && isNewer(candidate, target)) {
        target = candidate;
      }
    }
    onChange(target.build === page.build ? null : target);
    if (target.build !== previous.build) {
      cancelRetry();
      if (!waiting || releases.get(waiting)?.build !== target.build) checkWorker();
    }
    syncWorker();
  }

  function inspectWorkers() {
    if (!registration) return;
    for (const worker of [registration.active, registration.waiting]) {
      if (!worker || releases.has(worker)) continue;
      try { worker.postMessage({ type: 'GET_RELEASE' }); }
      catch (error) { report(error); }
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
    if (lastCheck - lastWorkerCheck >= (originConfirmed ? 60 * 60_000 : 60_000)) checkWorker();
  }

  const resume = () => {
    if (Date.now() - lastCheck >= 5_000) void check();
  };
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('pageshow', event => { if (event.persisted) void check(); });
  window.addEventListener('online', check);
  window.setInterval(check, 60_000);
  void check();

  if (!canRegister) return;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    inspectWorkers();
    resume();
  });
  navigator.serviceWorker.addEventListener('message', event => {
    const { active, waiting } = registration ?? {};
    const worker = event.source;
    if (!worker || (worker !== active && worker !== waiting) || event.data?.type !== 'CLIENT_RELEASE' ||
        releases.has(worker)) return;
    try {
      const release = parseRelease(event.data.release);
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
        reg.installing?.addEventListener('statechange', inspectWorkers);
      };
      watchInstall();
      reg.addEventListener('updatefound', watchInstall);
      inspectWorkers();
    } catch (error) {
      report(error);
    } finally {
      registering = false;
    }
  }
  if (document.readyState === 'complete') void register();
  else window.addEventListener('load', register, { once: true });
}
