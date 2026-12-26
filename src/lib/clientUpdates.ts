import { recordIssue } from './errorLog';

// Registration fills the offline cache and keeps this document's build
// associated with its window. No background timer can reload the document.
export async function registerClientShell(): Promise<void> {
  if (!window.isSecureContext || !navigator.serviceWorker) return;
  const entry = document.querySelector('script[type="module"][src^="/assets/index-"]');
  const pageBuild = entry?.getAttribute('src')?.match(/^\/assets\/index-([\w-]{8,64})\.js$/)?.[1];
  if (!pageBuild) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration() ??
      await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
    const remember = () => {
      const message = { type: 'GET_RELEASE', pageBuild, retainOnly: true };
      registration.active?.postMessage(message);
      registration.waiting?.postMessage(message);
    };
    navigator.serviceWorker.addEventListener('controllerchange', remember);
    window.addEventListener('pageshow', event => { if (event.persisted) remember(); });
    remember();
  } catch (error) {
    void recordIssue('logPwa', error, 'warning');
  }
}
