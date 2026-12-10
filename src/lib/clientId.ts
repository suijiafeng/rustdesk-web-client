import { sanitizeClientId, sanitizeClientSeq } from '../../shared/clientId';

const CLIENT_ID_STORAGE_KEY = 'rd_web_client_id';
const CLIENT_SEQ_STORAGE_KEY = 'rd_web_client_seq';
let fallbackClientId: string | null = null;
let fallbackClientSeq = 0;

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

/**
 * Returns a stable client instance ID for this browser tab so reconnects after
 * abrupt network drops can replace their own stale session on the gateway.
 */
export function getClientId(): string {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const existing = sanitizeClientId(sessionStorage.getItem(CLIENT_ID_STORAGE_KEY));
      if (existing) return existing;
      const next = generateClientId();
      sessionStorage.setItem(CLIENT_ID_STORAGE_KEY, next);
      return next;
    }
  } catch {
    // Storage may be disabled in restricted browsing contexts.
  }
  fallbackClientId ??= generateClientId();
  return fallbackClientId;
}

/**
 * Returns a monotonically increasing connection sequence number for this tab so
 * the gateway can discard delayed out-of-order connect attempts.
 */
export function nextClientSeq(): number {
  let prev = fallbackClientSeq;
  try {
    if (typeof sessionStorage !== 'undefined') {
      const stored = sanitizeClientSeq(Number(sessionStorage.getItem(CLIENT_SEQ_STORAGE_KEY)));
      if (stored && stored > prev) prev = stored;
    }
  } catch {
    // Ignore storage errors and keep the in-memory counter monotonic.
  }
  const next = prev + 1;
  fallbackClientSeq = next;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(CLIENT_SEQ_STORAGE_KEY, String(next));
    }
  } catch {
    // Ignore storage errors.
  }
  return next;
}
