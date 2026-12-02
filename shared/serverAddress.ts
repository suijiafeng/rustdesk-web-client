export const RENDEZVOUS_PORT = 21116;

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
