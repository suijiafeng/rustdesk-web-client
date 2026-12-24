import { classifyLegacyError, readErrorPayload } from './errors.ts';

export const SAFE_FAILURE_REASONS = new Set([
  'The gateway access token is missing or incorrect.', 'Too many failed attempts. Try again shortly.',
  'Invalid ID server or peer ID', 'ID does not exist', 'remote desktop is offline', 'key mismatch', 'key overuse',
  'That target address is not allowed.', 'That target port is not allowed.',
  'Invalid identity server key', 'server public key must be 32 bytes of standard base64',
  'identity server did not provide a signed peer public key', 'peer public key changed during rendezvous',
  'identity server signature verification failed', 'invalid signed peer identity', 'peer identity mismatch',
  'peer signature verification failed', 'peer signed identity does not match the requested ID',
  'peer signature is required before the Hash challenge',
  'peer did not provide its signed identity',
  'key mismatch: rendezvous server key signature is invalid',
  'missing signed_params in rendezvous KeyExchange', 'invalid signed_params signature in rendezvous KeyExchange',
  'invalid signed_params domain prefix', 'signed_params mismatch in rendezvous KeyExchange',
  'WebRTC peer did not provide its signed identity', 'WebRTC peer signature verification failed',
  'WebRTC peer identity is malformed',
  'WebRTC peer identity mismatch', 'WebRTC certificate does not match the signed peer identity',
  'Invalid WebRTC certificate fingerprint',
  // Only fixed protocol errors are safe to include; never expose SDP or credentials.
  'WebRTC connection timed out', 'WebRTC connection failed',
  'WebRTC signaling unavailable', 'WebRTC signaling closed', 'WebRTC signaling failed', 'WebRTC signaling timed out',
  'WebRTC peer response timed out', 'WebRTC peer closed during identity verification',
  'WebRTC peer closed before login',
  'Invalid WebRTC endpoint', 'Invalid WebRTC session description', 'Invalid ICE candidate',
  'File session timed out', 'RustDesk WebSocket is closed', 'RustDesk WebSocket connection error',
  'RustDesk WebSocket receive queue is full', 'RustDesk WebSocket send timed out',
  'WebRTC receive queue is full', 'WebRTC message is too large', 'Invalid WebRTC fragment',
  'Remote file block exceeds the protocol limit.', 'Invalid compressed file block.',
  'Download write queue is full', 'Incomplete local file',
  'WebRTC data channel failed', 'WebRTC channel is closed', 'WebRTC send timed out',
  'ID server closed WebRTC signaling', 'This peer or ID server did not offer WebRTC',
  'Incompatible ID server', 'punch hole failed',
  'Invalid signaling message', 'Send a WebRTC offer first', 'Unexpected ICE candidate',
  'host closed the connection', 'timed out waiting for host response',
  'rendezvous server closed connection during key exchange',
]);

const exceptionNames = new Set([
  'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'EvalError',
  'NetworkError', 'AbortError', 'TimeoutError', 'SecurityError', 'NotAllowedError',
  'NotSupportedError', 'InvalidStateError', 'QuotaExceededError', 'DataError',
  'EncodingError', 'OperationError', 'AggregateError',
]);
const systemCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND',
  'EAI_AGAIN', 'EADDRINUSE', 'EACCES', 'ENOENT', 'ENOSPC', 'EMFILE', 'ERR_STREAM_DESTROYED']);

// Errors can contain entire protocol frames, credentials, clipboard text and URLs.
// Extract known diagnostics instead of trying to redact arbitrary messages or stacks.
export function describeFailure(error: unknown) {
  // Promise rejection reasons can even be proxies with throwing property getters.
  try { return extractFailure(error); } catch { return extractFailure(undefined); }
}

function extractFailure(error: unknown) {
  const payload = readErrorPayload(error);
  const native = error instanceof Error ? error : undefined;
  const message = payload?.detail ?? native?.message ?? (typeof error === 'string' ? error : '');
  const reason = message.split(' [stage=', 1)[0];
  const systemCode = native && 'code' in native && typeof native.code === 'string' ? native.code : '';
  const phase = /\[stage=(opening signaling|creating offer|waiting answer|answer identity|applying answer|data channel|ICE|host login|peer identity|session)[;\]]/.exec(message)?.[1];
  const frame = native?.stack?.split('\n').slice(1, 7)
    .map(line => /\b(?:src\/|server\/|shared\/|assets\/|dist\/)([\w/-]+\.[cm]?[jt]sx?)(?:\?[^\s():]*)?:(\d{1,8}):(\d{1,8})\)?$/.exec(line))
    .find(match => match);
  return {
    code: payload?.code ?? classifyLegacyError(message.slice(0, 4096)),
    stage: payload?.stage,
    reason: SAFE_FAILURE_REASONS.has(reason) ? reason : undefined,
    exception: native && exceptionNames.has(native.name) ? native.name : undefined,
    systemCode: systemCodes.has(systemCode) ? systemCode : undefined,
    webRtcPhase: phase,
    // The offsets are enough to locate a failure in the matching build without retaining paths.
    line: frame ? Number(frame[2]) : undefined,
    column: frame ? Number(frame[3]) : undefined,
  };
}
