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

  let edited = false;
  document.addEventListener('input', () => { edited = true; }, { once: true, capture: true });

  function redirectIfStale(response) {
    const build = response.headers.get('X-RustDesk-Client');
    if (!response.ok || !build || !/^[\w-]{8,64}$/.test(build) ||
        entry.getAttribute('src') === `/assets/index-${build}.js`) return false;
    if (edited || (window.__rd && window.__rd.state !== 'idle') || document.querySelector('dialog[open]')) return false;
    page.searchParams.set('_rd_build', build);
    location.replace(page);
    return true;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  const response = fetch('/api/health', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    signal: controller.signal,
  }).then(response => redirectIfStale(response) ? null : response)
    .catch(() => undefined).finally(() => clearTimeout(timer));
  window.__rdStartupHealth = { response, controller, redirectIfStale };
}, { once: true });
