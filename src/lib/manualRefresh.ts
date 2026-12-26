const KEY = 'rd_web_manual_refresh';
const TTL_MS = 60_000;

export type ManualRefreshResult = 'pwaRefreshUpdated' | 'pwaRefreshComplete';

export function requestManualRefresh() {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ builtAt: Date.parse(__APP_BUILD_TIME__), requestedAt: Date.now() }));
  } catch { /* Storage restrictions must never prevent a refresh. */ }
  window.location.reload();
}

export function consumeManualRefresh(
  storage: Pick<Storage, 'getItem' | 'removeItem'>,
  builtAt: number,
  now = Date.now(),
): ManualRefreshResult | null {
  try {
    const raw = storage.getItem(KEY);
    if (!raw) return null;
    storage.removeItem(KEY);
    const request = JSON.parse(raw);
    if (!Number.isSafeInteger(request?.builtAt) || request.builtAt <= 0 || !Number.isSafeInteger(request.requestedAt) || request.requestedAt <= 0 ||
        request.requestedAt > now || now - request.requestedAt > TTL_MS) return null;
    return Number.isSafeInteger(builtAt) && builtAt > request.builtAt ? 'pwaRefreshUpdated' : 'pwaRefreshComplete';
  } catch {
    return null;
  }
}

// The existing startup health promise may report a redirect. Do not consume
// feedback on an intermediate document; mounting the app never waits here.
export function manualRefreshResult(startup?: Promise<Response | null | undefined>): Promise<ManualRefreshResult | null> | undefined {
  try {
    if (!sessionStorage.getItem(KEY)) return;
  } catch {
    return;
  }
  return Promise.resolve(startup).then(response => {
    if (response === null) return null;
    try { return consumeManualRefresh(sessionStorage, Date.parse(__APP_BUILD_TIME__)); }
    catch { return null; }
  });
}
