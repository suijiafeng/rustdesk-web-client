export const RENDEZVOUS_PORT = 21116;
export const RELAY_PORT = 21117;
export const MAX_ADDRESS_LENGTH = 512;
export const MAX_WSS_LENGTH = 2048;

export function defaultRelayPort(idPort: number): number {
  return idPort > 0 && idPort < 65535 ? idPort + 1 : RELAY_PORT;
}

/** Check the original input before trimming or URL parsing can discard characters. */
export function isAddressText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\\]/u.test(value);
}

export function isValidPort(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** Only a blank standalone field means "use the default". */
export function parseDirectPort(raw = ''): number | null {
  if (!isAddressText(raw, MAX_ADDRESS_LENGTH)) return null;
  const value = raw.trim();
  if (!value) return 21118;
  if (!/^\d{1,5}$/.test(value)) return null;
  const port = Number(value);
  return isValidPort(port) ? port : null;
}

function normalizePortSeparator(raw: string): string {
  // Only join a host and a decimal port. Leave spaces inside hosts and bare IPv6 literals alone.
  return raw.trim().replace(/：/g, ':').replace(
    /^(\[[^\s\]]+\]|[^\s:/?#]+)\p{Zs}*:\p{Zs}*(?=\d{1,5}(?:\/|$))/u, '$1:',
  );
}

/** Accept pasted URLs, fullwidth colons and trailing paths in server addresses. */
export function sanitizeHostInput(raw: string): string {
  let host = normalizePortSeparator((raw ?? '').replace(/[\u200B-\u200D\uFEFF]/g, ''))
    .replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  const suffix = host.search(/[/?#]/);
  if (suffix !== -1) host = host.slice(0, suffix);
  return host.trim();
}

export function canonicalHost(host: string, bracketed = false): string | null {
  try {
    if (bracketed || host.includes(':')) {
      // URL canonicalizes IPv6 literals but does not accept interface zones.
      const ip = host.replace(/%[\w.-]+$/, '');
      if (!/^[a-f0-9:.]+$/i.test(ip)) return null;
      return new URL(`http://[${ip}]/`).hostname.slice(1, -1) + host.slice(ip.length);
    }

    // LAN and container aliases can contain underscores inside a label.
    if (!/^[\p{L}\p{M}\p{N}._-]+$/u.test(host)) return null;
    const ascii = new URL(`http://${host}/`).hostname;
    // URL accepts abbreviated, octal and hexadecimal IPv4. Only allow the literal dotted decimal address.
    if (/^\d+\.\d+\.\d+\.\d+$/.test(ascii)) return ascii === host ? ascii : null;
    const name = ascii.replace(/\.$/, '');
    const valid = name.length <= 253 && name.split('.').every(label => /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/.test(label));
    return valid ? name : null;
  } catch {
    return null;
  }
}

interface DirectAddress {
  host: string;
  port: string;
  error?: 'errMissingHost' | 'errInvalidPort';
  errorField?: 'host' | 'port';
}

/** Split a completed address on paste, blur or submit, never while typing a partial port. */
export function parseDirectAddress(rawHost = '', rawPort = '', hostFormat: 'original' | 'canonical' = 'original'): DirectAddress {
  const invalidHost = { host: rawHost, port: rawPort, error: 'errMissingHost', errorField: 'host' } as const;
  if (!isAddressText(rawHost, MAX_ADDRESS_LENGTH)) return invalidHost;
  const text = normalizePortSeparator(rawHost);
  if (/\s/.test(text)) return invalidHost;
  const pastedUrl = /^(?:https?|wss?|tcp):\/\//i.test(text);
  // Older settings could store a proxy URL without a scheme. Only accept
  // a path after a complete host:port, never after an arbitrary search term.
  const hostPortPath = /^(?:[^:/?#]+|\[[^\]]+\]):\d{1,5}\//.test(text);
  if (!pastedUrl && !hostPortPath && /[/?#]/.test(text.replace(/\/$/, ''))) return invalidHost;
  const address = sanitizeHostInput(rawHost);
  if (!address || /[\s@]/.test(address)) return invalidHost;
  const bracketed = address.match(/^\[([^\]]+)\](?::(.*))?$/);
  // A bare IPv6 address owns every colon, including a final group of decimal digits.
  const pair = bracketed ?? address.match(/^([^:]*):([^:]*)$/);
  const host = pair?.[1] ?? address;
  const canonical = canonicalHost(host, Boolean(bracketed));
  if (!canonical) return invalidHost;
  const inlinePort = pair?.[2];
  const port = inlinePort === '' ? null : parseDirectPort(inlinePort ?? rawPort);
  if (port === null) {
    return {
      host: rawHost, port: rawPort, error: 'errInvalidPort',
      errorField: inlinePort === undefined ? 'port' : 'host',
    };
  }
  return { host: hostFormat === 'canonical' ? canonical : host, port: String(port) };
}

export function isValidServerAddress(raw: unknown): raw is string {
  return typeof raw === 'string' && !parseDirectAddress(raw).error;
}

/** Older browser tabs send the saved address verbatim. Never forward its path or query. */
export function parseServerEndpoint(raw: unknown): string | null {
  return isValidServerAddress(raw) ? sanitizeHostInput(raw) : null;
}

export function checkPort(address: string, defaultPort: number): { host: string; port: number } {
  const host = sanitizeHostInput(address);
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end !== -1) {
      const suffix = host.slice(end + 1);
      const port = suffix.startsWith(':') ? Number.parseInt(suffix.slice(1), 10) : NaN;
      return { host: host.slice(1, end), port: port > 0 && port <= 65535 ? port : defaultPort };
    }
  }
  const colon = host.indexOf(':');
  if (colon !== -1 && colon === host.lastIndexOf(':')) {
    const name = host.slice(0, colon).trim();
    const suffix = host.slice(colon + 1).trim();
    const port = Number.parseInt(suffix, 10);
    if (name && /^\d+$/.test(suffix) && port > 0 && port <= 65535) return { host: name, port };
  }
  return { host, port: defaultPort };
}
