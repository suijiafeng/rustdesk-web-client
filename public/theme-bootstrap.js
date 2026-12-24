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
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta?.dataset[theme]) meta.content = meta.dataset[theme];
})();

// This stable script still runs when a cached document points at a deleted entry.
// At "interactive" the entry tag is present but deferred modules have not started.
document.addEventListener('readystatechange', () => {
  const entry = document.querySelector('script[type="module"][src^="/assets/index-"]');
  if (!entry) return;
  const page = new URL(location.href);
  if (page.searchParams.has('_rd_build')) {
    // Even if a proxy ignores the query or two releases overlap, never bounce twice.
    page.searchParams.delete('_rd_build');
    history.replaceState(history.state, '', page);
    return;
  }

  let engaged = false;
  for (const event of ['input', 'pointerdown', 'keydown']) {
    document.addEventListener(event, () => { engaged = true; }, { once: true, capture: true });
  }

  function recover(build) {
    if (typeof build !== 'string' || !/^[\w-]{8,64}$/.test(build) ||
        entry.getAttribute('src') === `/assets/index-${build}.js`) return false;
    if (engaged || (window.__rd && window.__rd.state !== 'idle') || document.querySelector('dialog[open]')) return false;
    engaged = true;
    page.searchParams.set('_rd_build', build);
    location.replace(page);
    return true;
  }

  function redirectIfStale(response) {
    return response.ok && recover(response.headers.get('X-RustDesk-Client'));
  }

  // On static hosts there may be no health endpoint, and a deleted entry cannot run the app's update check.
  entry.addEventListener('error', async () => {
    try {
      const result = await fetch(`/version.json?_rd_check=${Date.now()}`, {
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      if (result.ok) recover((await result.json()).build);
    } catch {
      // Offline or still deploying. Never loop on a failed recovery.
    }
  }, { once: true });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  const response = fetch('/api/health', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    signal: controller.signal,
  }).then(response => redirectIfStale(response) ? null : response)
    .catch(() => undefined).finally(() => clearTimeout(timer));
  window.__rdStartupHealth = { response, controller, redirectIfStale };
}, { once: true });
