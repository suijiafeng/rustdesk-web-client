// Apply the saved theme before the first paint, including in a Home Screen web app.
// Keep the preference key and fallback aligned with src/lib/theme.ts.
(() => {
  let saved;
  try {
    saved = window.localStorage.getItem('rd_web_theme');
  } catch {
    // Private or storage-restricted browser.
  }
  const theme = saved === 'dark' || saved === 'light'
    ? saved
    : window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
  const scheme = document.querySelector('meta[name="color-scheme"]');
  if (scheme) scheme.content = theme === 'dark' ? 'dark' : 'only light';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta?.dataset[theme]) meta.content = meta.dataset[theme];
})();

// This stable script still runs when a cached document points at a deleted entry.
// At "interactive" the entry tag is present but deferred modules have not started.
document.addEventListener('readystatechange', () => {
  const entry = document.querySelector('script[type="module"][src^="/assets/index-"]');
  if (!entry && !document.querySelector('#app-splash[data-recovery]')) return;
  const page = new URL(location.href);
  const requested = page.searchParams.get('_rd_build');
  const retried = page.searchParams.has('_rd_retry');
  if (requested !== null || retried) {
    page.searchParams.delete('_rd_build');
    page.searchParams.delete('_rd_retry');
    history.replaceState(history.state, '', page);
  }

  const validBuild = build => typeof build === 'string' && /^[\w-]{8,64}$/.test(build);
  const builtAt = Number(document.querySelector('meta[name="rd-build-time"]')?.content);
  const validTime = value => Number.isSafeInteger(value) && value > 0;
  // Older HTML lacks this metadata. Once a page has a build time, never
  // navigate it toward an older or unconfirmed timestamp.
  const newer = time => !validTime(builtAt) || (validTime(time) && time >= builtAt);
  const matches = build => entry.getAttribute('src') === `/assets/index-${build}.js`;
  function retry() {
    const fresh = new URL(page);
    if (validBuild(requested)) fresh.searchParams.set('_rd_build', requested);
    fresh.searchParams.set('_rd_retry', String(Date.now()));
    location.replace(fresh);
  }
  // A proxy can serve stale HTML even for a build-specific URL. Retry once
  // before modules run, then let a usable entry start if releases overlapped.
  if (entry && !navigator.serviceWorker?.controller && validBuild(requested) && !matches(requested) && !retried) {
    retry();
    return;
  }

  function showRetry() {
    const splash = document.getElementById('app-splash');
    if (!splash) return;
    let locale;
    try { locale = window.localStorage.getItem('rd_web_locale'); } catch { /* Use browser language. */ }
    const zh = locale === 'zh' || (locale !== 'en' && /^zh/i.test(navigator.language));
    const message = document.createElement('p');
    message.setAttribute('role', 'alert');
    message.textContent = zh ? '页面加载失败，请检查网络后重试。' : 'Unable to load the page. Check your connection and try again.';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = zh ? '重新加载' : 'Reload';
    button.addEventListener('click', retry);
    splash.removeAttribute('aria-hidden');
    splash.style.pointerEvents = 'auto';
    splash.replaceChildren(message, button);
    if (!navigator.serviceWorker?.controller) return;
    const update = document.createElement('button');
    update.type = 'button';
    update.textContent = zh ? '立即更新' : 'Update now';
    update.addEventListener('click', async () => {
      update.disabled = button.disabled = true;
      const { port1, port2 } = new MessageChannel();
      const fail = () => {
        port1.close();
        clearTimeout(timeout);
        message.textContent = zh ? '更新失败，请稍后重试。' : 'Update failed. Please try again.';
        update.disabled = button.disabled = false;
      };
      const timeout = setTimeout(fail, 10_000);
      port1.onmessage = event => {
        if (!validBuild(event.data?.build)) return fail();
        clearTimeout(timeout);
        port1.close();
        const fresh = new URL(page);
        fresh.searchParams.set('_rd_build', event.data.build);
        location.replace(fresh);
      };
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        const worker = registration?.waiting ?? registration?.active;
        if (!worker) return fail();
        worker.postMessage({ type: 'RECOVER_RELEASE' }, [port2]);
      } catch {
        fail();
      }
    });
    splash.append(update);
  }

  if (!entry) return showRetry();

  // 2.1.3 predates USE_RELEASE. Its next navigation also needs a matching
  // click in this window, so a bookmarked build URL cannot select a release.
  document.addEventListener('click', event => {
    if (!event.target.closest?.('[data-testid="update-now"],[data-testid="about-pwa-update-btn"]')) return;
    try {
      navigator.serviceWorker?.controller?.postMessage({ type: 'LEGACY_UPDATE_CLICK' });
    } catch {
      // A replaced controller cannot approve the navigation.
    }
  }, true);

  let engaged = false;
  for (const event of ['input', 'pointerdown', 'keydown']) {
    document.addEventListener(event, () => { engaged = true; }, { once: true, capture: true });
  }

  // Only a new navigation can carry this hint from the active worker.
  // Installations are driven by the page because a worker's own navigation
  // fetch can postpone its update job. Keep this wait finite and never loop.
  const target = document.querySelector('meta[name="rd-refresh-target"]')?.content.split(':');
  const targetTime = Number(target?.[1]);
  if (entry && !retried && validBuild(target?.[0]) && validTime(targetTime) &&
      newer(targetTime) && !matches(target[0]) && navigator.serviceWorker?.controller) {
    let stop = false;
    const deadline = Date.now() + 12_000;
    let timer;
    const attempt = (async () => {
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        if (!registration) return;
        let failed = false;
        let checked = false;
        void registration.update().then(() => { checked = true; }, () => { failed = true; });
        while (!stop && Date.now() < deadline) {
          if (engaged || (window.__rd && window.__rd.state !== 'idle') || document.querySelector('dialog[open]')) return;
          for (const name of await caches.keys()) {
            if (!name.startsWith('rd-web-shell-')) continue;
            const marker = await caches.match('/.rd-shell-state', { cacheName: name });
            if (marker?.headers.get('X-RD-Release-Build') !== target[0] ||
                Number(marker.headers.get('X-RD-Release-Time')) !== targetTime) continue;
            if (stop || Date.now() >= deadline || engaged || (window.__rd && window.__rd.state !== 'idle')) return;
            const fresh = new URL(page);
            fresh.searchParams.set('_rd_build', target[0]);
            fresh.searchParams.set('_rd_retry', String(Date.now()));
            location.replace(fresh);
            return true;
          }
          if (failed || (checked && !registration.installing && !registration.waiting)) return;
          await new Promise(resolve => setTimeout(resolve, 125));
        }
      } catch { /* Mount the complete retained document. */ }
    })();
    window.__rdStartupUpdate = Promise.race([attempt, new Promise(resolve => { timer = setTimeout(resolve, 12_000); })])
      .finally(() => { stop = true; clearTimeout(timer); });
  }

  function recover(build) {
    if (requested !== null || retried || !validBuild(build) || matches(build)) return false;
    if (engaged || (window.__rd && window.__rd.state !== 'idle') || document.querySelector('dialog[open]')) return false;
    engaged = true;
    const fresh = new URL(page);
    fresh.searchParams.set('_rd_build', build);
    location.replace(fresh);
    return true;
  }

  function redirectIfStale(response) {
    // A controlled page can be the deliberately retained offline version.
    // Its navigation already verified the selected shell.
    return !navigator.serviceWorker?.controller && response.ok &&
      newer(Number(response.headers.get('X-RustDesk-Client-Time'))) && recover(response.headers.get('X-RustDesk-Client'));
  }

  // On static hosts there may be no health endpoint, and a deleted entry cannot run the app's update check.
  entry.addEventListener('error', async () => {
    if (navigator.serviceWorker?.controller) return showRetry();
    if (!retried) {
      if (requested !== null) return retry();
      try {
        const result = await fetch(`/version.json?_rd_check=${Date.now()}`, {
          cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        if (result.ok) {
          const release = await result.json();
          if (newer(release.builtAt) && recover(release.build)) return;
        }
      } catch {
        // The version probe can fail on an offline or partially deployed host.
      }
    }
    showRetry();
  }, { once: true });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  const response = fetch('/api/health', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    signal: controller.signal,
  }).then(response => redirectIfStale(response) ? null : response)
    .catch(() => undefined).finally(() => clearTimeout(timer));
  window.__rdStartupHealth = {
    response, controller, redirectIfStale,
    updated: validBuild(requested) && matches(requested),
    failedBuild: validBuild(requested) && !matches(requested) ? requested : undefined,
  };
}, { once: true });
