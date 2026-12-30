import { sanitizeClientId, sanitizeClientSeq } from '../../shared/clientId';

const CLIENT_ID_STORAGE_KEY = 'rd_web_client_id';
const CLIENT_SEQ_STORAGE_KEY = 'rd_web_client_seq';
const CLIENT_ID_LOCK_PREFIX = 'rd_web_client_id:';
const UNLOCKED_PREFIX = 'unlocked:';
const LOCK_TIMEOUT_MS = 2_000;

type LockOutcome = 'acquired' | 'held' | 'unavailable';

export interface ClientIdStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ClientIdLocks {
  request<T>(
    name: string,
    options: { ifAvailable: true },
    callback: (lock: unknown | null) => Promise<T> | T,
  ): Promise<T>;
}

export interface ClientIdEnvironment {
  storage?: ClientIdStorage | null;
  locks?: ClientIdLocks | null;
  getNavigationType?: () => string | undefined;
  addWindowListener?: (type: string, listener: (event: unknown) => void) => void;
}

function generateClientId(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(6);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    }
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.slice(0, 12);
}

function resolveSessionStorage(): ClientIdStorage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function resolveLocks(): ClientIdLocks | null {
  try {
    return typeof navigator !== 'undefined' && navigator.locks
      ? (navigator.locks as unknown as ClientIdLocks)
      : null;
  } catch {
    return null;
  }
}

function defaultEnvironment(): ClientIdEnvironment {
  return {
    storage: resolveSessionStorage(),
    locks: resolveLocks(),
    getNavigationType: () => {
      if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
        return undefined;
      }
      const entry = performance.getEntriesByType('navigation')[0] as { type?: string } | undefined;
      return entry?.type;
    },
    addWindowListener: (type, listener) => {
      if (typeof window !== 'undefined') {
        window.addEventListener(type, listener as EventListener);
      }
    },
  };
}

export function createClientIdManager(customEnv?: ClientIdEnvironment) {
  const env = customEnv ?? defaultEnvironment();
  let activeClientId: string | null = null;
  let activeClientSeq = 0;
  let heldId: string | null = null;
  let releaseLock: (() => void) | null = null;
  let claiming: Promise<string> | null = null;
  let listenersInstalled = false;
  let hideGeneration = 0;

  const readStoredId = (): string | undefined => {
    try {
      const stored = env.storage?.getItem(CLIENT_ID_STORAGE_KEY);
      // A cloned tab can acquire a free lock even while the original tab is
      // using this ID without a lock. Only a reload may reuse such an ID.
      if (stored?.startsWith(UNLOCKED_PREFIX)) {
        return env.getNavigationType?.() === 'reload'
          ? sanitizeClientId(stored.slice(UNLOCKED_PREFIX.length))
          : undefined;
      }
      return sanitizeClientId(stored);
    } catch {
      return undefined;
    }
  };

  const writeStoredId = (id: string): void => {
    try {
      env.storage?.setItem(CLIENT_ID_STORAGE_KEY, heldId === id ? id : UNLOCKED_PREFIX + id);
    } catch {
      // Storage may be disabled in restricted browsing contexts.
    }
  };

  const resetSeq = (): void => {
    activeClientSeq = 0;
    try {
      env.storage?.removeItem(CLIENT_SEQ_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  };

  const tryAcquireLock = (id: string, expectedHideGen: number): Promise<LockOutcome> => {
    const locks = env.locks;
    if (!locks) return Promise.resolve('unavailable');
    return new Promise<LockOutcome>(resolveDecision => {
      let settled = false;
      const settle = (outcome: LockOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveDecision(outcome);
      };
      const timer = setTimeout(() => settle('unavailable'), LOCK_TIMEOUT_MS);
      if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
        timer.unref();
      }
      try {
        void Promise.resolve(
          locks.request(
            `${CLIENT_ID_LOCK_PREFIX}${id}`,
            { ifAvailable: true },
            lock => {
              if (settled || hideGeneration !== expectedHideGen) {
                settle('unavailable');
                return;
              }
              if (!lock) {
                settle('held');
                return;
              }
              return new Promise<void>(resolveHold => {
                releaseLock = () => {
                  releaseLock = null;
                  resolveHold();
                };
                settle('acquired');
              });
            },
          ),
        ).catch(() => settle('unavailable'));
      } catch {
        settle('unavailable');
      }
    });
  };

  const releaseHeldLock = (): void => {
    heldId = null;
    const release = releaseLock;
    releaseLock = null;
    release?.();
  };

  const installLifecycleListeners = (): void => {
    if (listenersInstalled) return;
    listenersInstalled = true;
    env.addWindowListener?.('pagehide', () => {
      hideGeneration++;
      releaseHeldLock();
    });
    env.addWindowListener?.('pageshow', event => {
      const persisted = Boolean((event as { persisted?: boolean } | undefined)?.persisted);
      if (persisted) {
        void claimClientId();
      }
    });
  };

  const initializeFallbackId = (useNavigationHeuristic: boolean): string => {
    if (activeClientId) return activeClientId;
    const stored = readStoredId();
    const navType = useNavigationHeuristic ? env.getNavigationType?.() : undefined;
    // Duplicated tabs inherit sessionStorage without a 'reload' navigation type.
    const shouldRotate = useNavigationHeuristic && navType !== 'reload';
    const id = !stored || shouldRotate ? generateClientId() : stored;
    activeClientId = id;
    if (!stored || shouldRotate) resetSeq();
    writeStoredId(id);
    return id;
  };

  /**
   * Claims a tab-unique client ID. Same-tab reloads re-acquire the previous ID
   * after releasing its Web Lock on pagehide; duplicated tabs detect the active
   * sibling's lock and allocate a fresh ID + reset sequence. Never rejects even if
   * storage or Web Locks are disabled.
   */
  const claimClientId = (): Promise<string> => {
    installLifecycleListeners();
    if (activeClientId && heldId === activeClientId && releaseLock) {
      return Promise.resolve(activeClientId);
    }
    if (claiming) return claiming;

    const startHideGen = hideGeneration;
    claiming = (async () => {
      try {
        const locks = env.locks;
        if (!locks) {
          return initializeFallbackId(true);
        }

        const candidate = activeClientId ?? readStoredId();
        if (candidate) {
          const outcome = await tryAcquireLock(candidate, startHideGen);
          if (hideGeneration !== startHideGen) {
            if (outcome === 'acquired') releaseHeldLock();
            activeClientId ??= candidate;
            writeStoredId(activeClientId);
            return activeClientId;
          }
          // A file session may have needed a synchronous ID before the lock resolved.
          if (activeClientId && activeClientId !== candidate) {
            if (outcome === 'acquired') releaseHeldLock();
            return activeClientId;
          }
          if (outcome === 'acquired') {
            activeClientId = candidate;
            heldId = candidate;
            writeStoredId(candidate);
            return candidate;
          }
          if (outcome === 'unavailable') {
            return initializeFallbackId(true);
          }
        }

        // Also discard a sequence inherited from an unprotected sibling.
        resetSeq();
        const next = generateClientId();
        activeClientId = next;
        const outcome = await tryAcquireLock(next, startHideGen);
        if (outcome === 'acquired') {
          if (hideGeneration !== startHideGen) releaseHeldLock();
          else heldId = next;
        }
        writeStoredId(next);
        return next;
      } catch {
        return initializeFallbackId(true);
      }
    })().finally(() => {
      claiming = null;
    });

    return claiming;
  };

  /**
   * Returns a stable client instance ID for this browser tab so reconnects after
   * abrupt network drops can replace their own stale session on the gateway.
   */
  const getClientId = (): string => initializeFallbackId(!env.locks || !!claiming);

  /**
   * Returns a monotonically increasing connection sequence number for this tab so
   * the gateway can discard delayed out-of-order connect attempts.
   */
  const nextClientSeq = (): number => {
    getClientId();
    let prev = activeClientSeq;
    try {
      const stored = sanitizeClientSeq(Number(env.storage?.getItem(CLIENT_SEQ_STORAGE_KEY)));
      if (stored && stored > prev) prev = stored;
    } catch {
      // Ignore storage errors and keep the in-memory counter monotonic.
    }
    const next = prev + 1;
    activeClientSeq = next;
    try {
      env.storage?.setItem(CLIENT_SEQ_STORAGE_KEY, String(next));
    } catch {
      // Ignore storage errors.
    }
    return next;
  };

  return {
    claimClientId,
    getClientId,
    nextClientSeq,
    releaseForTest: releaseHeldLock,
  };
}

const defaultManager = createClientIdManager();

export const claimClientId = defaultManager.claimClientId;
export const getClientId = defaultManager.getClientId;
export const nextClientSeq = defaultManager.nextClientSeq;
