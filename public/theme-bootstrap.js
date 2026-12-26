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
  const retryMode = page.searchParams.get('_rd_retry');
  const retried = retryMode !== null;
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
  }

  if (!entry) return showRetry();

  let engaged = false;
  for (const event of ['input', 'pointerdown', 'keydown']) {
    document.addEventListener(event, () => { engaged = true; }, { once: true, capture: true });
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
    // A controlled navigation already tried the network and may be using its offline fallback.
    return !navigator.serviceWorker?.controller && response.ok &&
      newer(Number(response.headers.get('X-RustDesk-Client-Time'))) && recover(response.headers.get('X-RustDesk-Client'));
  }

  // The HTML can arrive before its startup scripts or styles have been deployed.
  function useOfflinePage() {
    if (retryMode === 'offline') return showRetry();
    const fallback = new URL(page);
    fallback.searchParams.set('_rd_retry', 'offline');
    location.replace(fallback);
  }
  if (navigator.serviceWorker?.controller) {
    const style = document.querySelector('link[rel="stylesheet"][href^="/assets/"]');
    style?.addEventListener('error', useOfflinePage, { once: true });
  }
  async function entryFailed() {
    if (navigator.serviceWorker?.controller) return useOfflinePage();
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
  }
  entry.addEventListener('error', entryFailed, { once: true });
  // Older cached pages have neither entry integrity nor a synchronous startup marker.
  if (entry.integrity) {
    entry.addEventListener('load', () => {
      const splash = document.getElementById('app-splash');
      if (splash && !splash.dataset.started) void entryFailed();
    }, { once: true });
  }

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
  };
}, { once: true });
