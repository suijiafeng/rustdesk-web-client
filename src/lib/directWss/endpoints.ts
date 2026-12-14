export interface DirectWssEndpoints {
  base: string;
  idUrl: string;
  relayUrl: string;
}

/**
 * Normalizes an optional reverse-proxy base URL into official RustDesk WebSocket endpoints
 * (`/ws/id` -> hbbs:21118 and `/ws/relay` -> hbbr:21119).
 * Returns null when empty or malformed.
 */
export function parseDirectWssEndpoints(raw: string | undefined | null): DirectWssEndpoints | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || /[\s\\@?#]/.test(trimmed)) return null;

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  const candidate = hasScheme ? trimmed : `wss://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  let wsProtocol: 'ws:' | 'wss:';
  if (parsed.protocol === 'https:' || parsed.protocol === 'wss:') {
    wsProtocol = 'wss:';
  } else if (parsed.protocol === 'http:' || parsed.protocol === 'ws:') {
    wsProtocol = 'ws:';
  } else {
    return null;
  }

  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '').replace(/\/ws(?:\/(?:id|relay))?$/i, '');
  const base = `${wsProtocol}//${parsed.host}${normalizedPath}`;
  return {
    base,
    idUrl: `${base}/ws/id`,
    relayUrl: `${base}/ws/relay`,
  };
}
