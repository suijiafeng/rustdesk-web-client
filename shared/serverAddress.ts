export const RENDEZVOUS_PORT = 21116;
export const MAX_ADDRESS_LENGTH = 512;
export const MAX_WSS_LENGTH = 2048;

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

/** Accept pasted URLs, fullwidth colons and trailing paths in server addresses. */
export function sanitizeHostInput(raw: string): string {
  let host = (raw ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/：/g, ':')
    .replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  const suffix = host.search(/[/?#]/);
  if (suffix !== -1) host = host.slice(0, suffix);
  return host.trim();
}

function isValidHost(host: string, bracketed: boolean): boolean {
  try {
    if (bracketed || host.includes(':')) {
      // The URL parser understands IPv6 but not interface zones. Preserve the original spelling for dialing.
      const ip = host.replace(/%[\w.-]+$/, '');
      if (!/^[a-f0-9:.]+$/i.test(ip)) return false;
      new URL(`http://[${ip}]/`);
      return true;
    }

    if (!/^[\p{L}\p{M}\p{N}.-]+$/u.test(host)) return false;
    const ascii = new URL(`http://${host}/`).hostname;
    // URL accepts abbreviated, octal and hexadecimal IPv4. Only allow the literal dotted decimal address.
    if (/^\d+\.\d+\.\d+\.\d+$/.test(ascii)) return ascii === host;
    const name = ascii.replace(/\.$/, '');
    return name.length <= 253 && name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  } catch {
    return false;
  }
}

interface DirectAddress {
  host: string;
  port: string;
  error?: 'errMissingHost' | 'errInvalidPort';
  errorField?: 'host' | 'port';
}

/** Split a completed address on paste, blur or submit, never while typing a partial port. */
export function parseDirectAddress(rawHost = '', rawPort = ''): DirectAddress {
  const invalidHost = { host: rawHost, port: rawPort, error: 'errMissingHost', errorField: 'host' } as const;
  if (!isAddressText(rawHost, MAX_ADDRESS_LENGTH)) return invalidHost;
  const text = rawHost.trim().replace(/：/g, ':');
  if (/\s/.test(text)) return invalidHost;
  const pastedUrl = /^(?:https?|wss?|tcp):\/\//i.test(text);
  if (!pastedUrl && /[/?#]/.test(text.replace(/\/$/, ''))) return invalidHost;
  const address = sanitizeHostInput(rawHost);
  if (!address || /[\s@]/.test(address)) return invalidHost;
  const bracketed = address.match(/^\[([^\]]+)\](?::(.*))?$/);
  // A bare IPv6 address owns every colon, including a final group of decimal digits.
  const pair = bracketed ?? address.match(/^([^:]*):([^:]*)$/);
  const host = pair?.[1] ?? address;
  if (!isValidHost(host, Boolean(bracketed))) return invalidHost;
  const inlinePort = pair?.[2];
  const port = inlinePort === '' ? null : parseDirectPort(inlinePort ?? rawPort);
  if (port === null) {
    return {
      host: rawHost, port: rawPort, error: 'errInvalidPort',
      errorField: inlinePort === undefined ? 'port' : 'host',
    };
  }
  return { host, port: String(port) };
}

export function isValidServerAddress(raw: unknown): raw is string {
  return typeof raw === 'string' && !parseDirectAddress(raw).error;
}

/** The form accepts pasted URLs, but the wire format carries only a host and optional port. */
export function isServerEndpoint(raw: unknown): raw is string {
  return isValidServerAddress(raw) && raw === sanitizeHostInput(raw);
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
