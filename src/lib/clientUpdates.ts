import { recordIssue } from './errorLog';

export interface ClientRelease {
  build: string;
  version: string;
}

export async function fetchClientRelease(): Promise<ClientRelease> {
  const response = await fetch(`/version.json?_rd_check=${Date.now()}`, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error('Client version check failed');
  // A static host may return index.html for a missing file.
  return parseRelease(await response.json());
}

function parseRelease(release: Partial<ClientRelease> | null): ClientRelease {
  if (typeof release?.build !== 'string' || !/^[\w-]{8,64}$/.test(release.build) ||
      typeof release.version !== 'string' || release.version.length > 64 ||
      !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(release.version)) {
    throw new Error('Invalid client version');
  }
  return { build: release.build, version: release.version };
}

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

function notifyWaitingWorker(build: string) {
  try {
    registration?.waiting?.postMessage({ type: 'PAGE_BUILD', build });
  } catch (error) {
    report(error);
  }
}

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
export function watchClientUpdates(onChange: (release: ClientRelease | null) => void) {
  const entry = document.querySelector('script[type="module"][src^="/assets/index-"]');
  const pageBuild = entry?.getAttribute('src')?.match(/^\/assets\/index-([\w-]{8,64})\.js$/)?.[1];
  if (!pageBuild) return;

  let checking = false;
  let failed = false;
  let lastCheck = 0;
  let lastWorkerCheck = 0;
  let workerBuild = pageBuild;

  const check = async () => {
    if (document.hidden || !navigator.onLine || checking) return;
    checking = true;
    lastCheck = Date.now();
    let target = workerBuild;
    try {
      const release = await fetchClientRelease();
      failed = false;
      target = release.build;
      onChange(target === pageBuild ? null : release);
    } catch (error) {
      if (!failed) report(error);
      failed = true;
      notifyWaitingWorker(pageBuild);
    } finally {
      checking = false;
    }
    // A waiting worker for B must not prevent discovery of C. Keep checking
    // the worker independently if a proxy blocks the manifest.
    if (registration && !registration.installing &&
        (target !== workerBuild || lastCheck - lastWorkerCheck >= 60 * 60_000)) {
      lastWorkerCheck = lastCheck;
      void registration.update().then(() => { workerBuild = target; }).catch(report);
    }
  };

  const resume = () => {
    if (Date.now() - lastCheck >= 5_000) void check();
  };
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('pageshow', event => { if (event.persisted) void check(); });
  window.addEventListener('online', check);
  window.setInterval(check, 60_000);
  void check();

  if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.addEventListener('controllerchange', resume);
  navigator.serviceWorker.addEventListener('message', event => {
    if (!failed || !registration?.waiting || event.source !== registration.waiting ||
        event.data?.type !== 'UPDATE_AVAILABLE') return;
    try {
      const release = parseRelease(event.data.release);
      if (release.build !== pageBuild) onChange(release);
    } catch (error) {
      report(error);
    }
  });
  const register = async () => {
    try {
      const reg = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
      registration = reg;
      lastWorkerCheck = Date.now();
      // A network navigation can already be on the new build while its worker
      // finishes installing. Only a worker matching this page may take over.
      const watchInstall = () => {
        const worker = reg.installing;
        worker?.addEventListener('statechange', () => {
          if (worker.state === 'installed') {
            notifyWaitingWorker(pageBuild);
            resume();
          }
        });
      };
      notifyWaitingWorker(pageBuild);
      watchInstall();
      reg.addEventListener('updatefound', watchInstall);
    } catch (error) {
      report(error);
    }
  };
  if (document.readyState === 'complete') void register();
  else window.addEventListener('load', register, { once: true });
}
