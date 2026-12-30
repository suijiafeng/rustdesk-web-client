import { describeFailure } from '../../shared/logFailure';
import type { I18nKey } from './i18n';

export const LOG_LIMIT = 300;
export interface LogEntry {
  time: string;
  level: 'error' | 'warning';
  event: I18nKey;
  build: string;
  failure?: ReturnType<typeof describeFailure>;
  httpStatus?: number;
  download?: {
    receivedBytes: number; totalBytes: number; elapsedMs: number;
    route?: import('./protocol').PeerMessage['route'];
    peakFrames?: number; peakBytes?: number;
  };
}

let database: Promise<IDBDatabase> | undefined;
const memory: LogEntry[] = [];
const listeners = new Set<() => void>();
let refreshTimer: number | undefined;
function notify() {
  if (!listeners.size || refreshTimer !== undefined) return;
  refreshTimer = window.setTimeout(() => {
    refreshTimer = undefined;
    listeners.forEach(listener => listener());
  }, 50);
}

function openDatabase() {
  if (!database) {
    database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('rd-web-diagnostics', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('events', { autoIncrement: true });
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); database = undefined; };
        db.onclose = () => { database = undefined; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    }).catch(error => { database = undefined; throw error; });
  }
  return database;
}

export function subscribeLog(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export async function recordIssue(event: I18nKey, error?: unknown, level: LogEntry['level'] = 'error', httpStatus?: number, download?: LogEntry['download']) {
  if (typeof window === 'undefined') return;
  const entry: LogEntry = {
    time: new Date().toISOString(), level, event, build: typeof __APP_BUILD_TIME__ === 'string' ? __APP_BUILD_TIME__ : 'development',
    ...(download && { download: {
      route: download.route, peakFrames: download.peakFrames, peakBytes: download.peakBytes,
      receivedBytes: download.receivedBytes, totalBytes: download.totalBytes, elapsedMs: download.elapsedMs,
    } }),
    ...(error !== undefined && { failure: describeFailure(error) }),
    ...(httpStatus !== undefined && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 && { httpStatus }),
  };
  try {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('events', 'readwrite');
      const store = tx.objectStore('events');
      const added = store.add(entry);
      added.onsuccess = () => {
        const cutoff = Number(added.result) - LOG_LIMIT;
        if (cutoff > 0) store.delete(IDBKeyRange.upperBound(cutoff));
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } catch (error) {
    if ((error as { name?: string } | null)?.name === 'InvalidStateError') database = undefined;
    memory.push(entry);
    if (memory.length > LOG_LIMIT) memory.shift();
  }
  notify();
}

export async function readLog() {
  let stored: LogEntry[] = [];
  let temporary = memory.length > 0;
  try {
    const db = await openDatabase();
    stored = await new Promise<LogEntry[]>((resolve, reject) => {
      const request = db.transaction('events').objectStore('events').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    if ((error as { name?: string } | null)?.name === 'InvalidStateError') database = undefined;
    temporary = true;
  }
  const entries = [...stored, ...memory].reverse().sort((a, b) => b.time.localeCompare(a.time)).slice(0, LOG_LIMIT);
  return { entries, temporary };
}

export function installErrorLogging() {
  window.addEventListener('error', (event: Event) => {
    if (event instanceof ErrorEvent) {
      void recordIssue('logRuntime', event.error ?? event.message);
    } else if (event.target instanceof HTMLScriptElement || event.target instanceof HTMLLinkElement) {
      void recordIssue('logResource');
    }
  }, true);
  window.addEventListener('unhandledrejection', event => { void recordIssue('logRejected', event.reason); });
}
