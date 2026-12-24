import { canonicalHost, isValidPort, parseDirectAddress, RENDEZVOUS_PORT } from '../../shared/serverAddress';

export interface ServerIdentity {
  idServer?: string;
  serverKey?: string;
}

/** Keep the public key case-sensitive and reserve the empty host for unassigned settings. */
export function serverParts({ idServer = '', serverKey = '' }: ServerIdentity): [string, number, string] {
  const address = parseDirectAddress(idServer, String(RENDEZVOUS_PORT), 'canonical');
  const key = serverKey.trim();
  if (address.error) return [idServer.trim(), RENDEZVOUS_PORT, key];
  return [address.host, Number(address.port), key];
}

// Older profiles and id-v2 password keys stored the lowercased host without
// normalizing IPv6 or the DNS root dot. Never change a public key or route suffix.
function canonicalTuple(raw: string, size: 3 | 4): string {
  if (!raw.startsWith('[')) return raw;
  try {
    const parts: unknown = JSON.parse(raw);
    if (!Array.isArray(parts) || parts.length !== size || typeof parts[0] !== 'string' ||
        !isValidPort(parts[1]) || typeof parts[2] !== 'string' ||
        (size === 4 && typeof parts[3] !== 'string')) return raw;
    const host = canonicalHost(parts[0]);
    if (!host || host === parts[0]) return raw;
    parts[0] = host;
    return JSON.stringify(parts);
  } catch {
    return raw;
  }
}

export function canonicalProfileKey(key: string): string {
  return canonicalTuple(key, 3);
}

export function canonicalPasswordKey(key: string): string {
  const prefix = 'id-v2:';
  if (!key.startsWith(prefix)) return key;
  const end = key.indexOf(']:', prefix.length);
  const suffix = end < 0 ? '' : key.slice(end + 1);
  if (suffix && suffix !== ':gateway' && !suffix.startsWith(':wss:')) return key;
  const tuple = key.slice(prefix.length, key.length - suffix.length);
  return prefix + canonicalTuple(tuple, 4) + suffix;
}
