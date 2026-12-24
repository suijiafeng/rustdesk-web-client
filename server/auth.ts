import crypto from 'node:crypto';
import net from 'node:net';
import { isValidGatewayToken } from '../shared/connectionInput.ts';
import { AppError } from '../shared/errors.ts';
import { checkPort, RENDEZVOUS_PORT, sanitizeHostInput } from '../shared/serverAddress.ts';
import type { GatewayAdmission } from './admission.ts';

export { checkPort, RENDEZVOUS_PORT, sanitizeHostInput };
export { RELAY_PORT } from '../shared/serverAddress.ts';
export const DEFAULT_DIRECT_PORT = RENDEZVOUS_PORT + 2; // 21118

/**
 * RustDesk password challenge-response:
 * h1 = SHA256(password || salt)
 * response = SHA256(h1_raw_bytes || challenge)
 */
export function passwordResponse(password: string, salt: string, challenge: string): Buffer {
  const h1 = crypto
    .createHash('sha256')
    .update(Buffer.from(password, 'utf8'))
    .update(Buffer.from(salt, 'utf8'))
    .digest();

  return crypto
    .createHash('sha256')
    .update(h1)
    .update(Buffer.from(challenge, 'utf8'))
    .digest();
}

export function hostHasPort(host: string): boolean {
  const trimmed = sanitizeHostInput(host);
  if (trimmed.startsWith('[')) {
    return trimmed.includes(']:');
  }
  const first = trimmed.indexOf(':');
  return first !== -1 && first === trimmed.lastIndexOf(':');
}

export function isIpStr(host: string): boolean {
  const trimmed = sanitizeHostInput(host);
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end === -1) return false;
    return net.isIP(trimmed.slice(1, end)) !== 0;
  }
  if (hostHasPort(trimmed)) {
    const idx = trimmed.lastIndexOf(':');
    return net.isIP(trimmed.slice(0, idx)) !== 0;
  }
  return net.isIP(trimmed) !== 0;
}

export function formatHostPort(host: string, port: number): string {
  if (net.isIP(host) === 6) {
    return `[${host}]:${port}`;
  }
  return `${host}:${port}`;
}

/**
 * Computes RustDesk direct login username (IP:port or [IPv6]:port).
 * Uses the connected address for a hostname.
 */
export function directUsername(host: string, port: number, remoteAddress?: string): string {
  const trimmed = sanitizeHostInput(host);
  if (isIpStr(trimmed) && hostHasPort(trimmed)) {
    return trimmed;
  }
  const parsed = checkPort(trimmed, port);
  return formatHostPort(net.isIP(parsed.host) ? parsed.host : remoteAddress ?? parsed.host, parsed.port);
}

/**
 * Constant-time equality check for optional GATEWAY_TOKEN.
 * Trims both expected and given strings. Empty/undefined expected means open access.
 */
export function tokenMatches(expected: string | undefined | null, given: string): boolean {
  const cleanExpected = (expected ?? '').trim();
  if (!cleanExpected) return true;
  const a = Buffer.from(cleanExpected, 'utf8');
  const b = Buffer.from((given ?? '').trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** HTTP and WebSocket requests share the same optional token format and backoff policy. */
export function authenticateGateway(
  expected: string, given: unknown, admission?: GatewayAdmission, cookieAuthenticated = false,
): void {
  // Signaling clients send an empty string when relying on the session cookie.
  if (given !== undefined && given !== '' && !isValidGatewayToken(given)) {
    throw new AppError('INVALID_REQUEST', 'input', 'Invalid gateway token format.');
  }
  if (cookieAuthenticated) return;
  if (admission && !admission.canAuthenticate()) {
    throw new AppError('RATE_LIMITED', 'admission', 'Too many failed attempts. Try again shortly.');
  }
  if (!tokenMatches(expected, given ?? '')) {
    admission?.recordTokenFailure();
    throw new AppError('GATEWAY_TOKEN_INVALID', 'admission', 'The gateway access token is missing or incorrect.');
  }
}

export function isValidRelayUuid(uuid: string): boolean {
  if (!uuid || Buffer.byteLength(uuid, 'utf8') > 128) return false;
  return /^[A-Za-z0-9_-]+$/.test(uuid);
}
