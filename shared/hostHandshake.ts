import { AppError, classifyLegacyError } from './errors.ts';
import { updateHandshakePermissions, type HandshakePermissions } from './peer.ts';
import { decodeMessage } from './protos.ts';

interface HandshakeReader {
  next(timeoutMs: number): Promise<Uint8Array | null>;
}

// A refusal before login is not evidence of a wrong saved password.
export class HostRefusalError extends AppError {
  constructor(reason: string) {
    const text = reason.trim() || 'The host rejected the connection';
    const code = classifyLegacyError(text) === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'HOST_REFUSED';
    super(code, 'identity', text.slice(0, 4096));
  }
}

export function hostRefusalReason(msg: ReturnType<typeof decodeMessage>): string {
  const direct = msg.misc?.close_reason?.trim() || msg.message_box?.text?.trim();
  if (direct) return direct;
  if (msg.login_response?.union === 'error') {
    return String(msg.login_response.error ?? '').trim() || 'The host rejected the connection';
  }
  return '';
}

/** Permissions can precede either the identity or the challenge. Never extend the deadline. */
export async function readHostHandshakeMessage(
  stream: HandshakeReader, permissions: HandshakePermissions, timeoutMs: number, phase: 'greeting' | 'hash',
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = await stream.next(Math.max(1, deadline - Date.now()));
    if (!raw) throw new AppError('CONNECTION_CLOSED', 'transport',
      phase === 'hash' ? 'host closed the connection before sending Hash' : 'host closed the connection during handshake');
    const msg = decodeMessage(raw);
    const reason = hostRefusalReason(msg);
    if (reason) throw new HostRefusalError(reason);
    updateHandshakePermissions(permissions, msg.misc?.permission_info);
    if (msg.hash || (phase === 'greeting' && !msg.misc?.permission_info)) return msg;
  }
  throw new AppError('TIMEOUT', 'transport',
    phase === 'hash' ? 'timed out waiting for host Hash' : 'timed out waiting for host handshake');
}

export async function recvHash(stream: HandshakeReader, permissions: HandshakePermissions) {
  const { hash } = await readHostHandshakeMessage(stream, permissions, 10_000, 'hash');
  return { salt: hash!.salt ?? '', challenge: hash!.challenge ?? '' };
}
