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
