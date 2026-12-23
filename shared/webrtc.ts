import { Buffer } from 'buffer';

export const MAX_ENDPOINT_LENGTH = 32 * 1024;
export const MAX_CANDIDATES = 128;
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
export const FRAGMENT_PAYLOAD = 60_000;

function parseSignalingObject(json: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(json);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    // JSON syntax errors may include a portion of the original signaling data.
    return null;
  }
}

function isSignalingLine(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}

function isSessionDescription(sdp: unknown): sdp is string {
  return typeof sdp === 'string' && sdp.length <= MAX_ENDPOINT_LENGTH &&
    isSignalingLine(sdp.replace(/\r?\n|\t/g, ''), MAX_ENDPOINT_LENGTH) && /^m=application [^\r\n]+/m.test(sdp);
}

// The fingerprint is also RustDesk's ICE routing session key; preserve its spelling.
export function sdpFingerprint(sdp: string): string {
  const values = [...sdp.matchAll(/^a=fingerprint:([^\r\n]+)/gm)].map(match => match[1].trim());
  if (!values.length || values.some(value => value !== values[0]) ||
      !/^sha-256 (?:[\da-f]{2}:){31}[\da-f]{2}$/i.test(values[0])) {
    throw new Error('Invalid WebRTC certificate fingerprint');
  }
  return values[0];
}

export function encodeEndpoint(description: { type: string; sdp: string }): string {
  if ((description.type !== 'offer' && description.type !== 'answer') || !isSessionDescription(description.sdp)) {
    throw new Error('Invalid WebRTC session description');
  }
  const sdp = description.sdp.split(/\r?\n/)
    .filter(line => line && !line.startsWith('a=candidate:') && line !== 'a=end-of-candidates')
    .join('\r\n') + '\r\n';
  sdpFingerprint(sdp);
  const endpoint = 'webrtc://' + Buffer.from(JSON.stringify({ type: description.type, sdp, ice_policy: 'all' })).toString('base64');
  if (endpoint.length > MAX_ENDPOINT_LENGTH) throw new Error('Invalid WebRTC endpoint');
  return endpoint;
}

export function decodeEndpoint(endpoint: string, type: 'offer' | 'answer'): { type: 'offer' | 'answer'; sdp: string } {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT_LENGTH || !endpoint.startsWith('webrtc://')) {
    throw new Error('Invalid WebRTC endpoint');
  }
  const encoded = endpoint.slice(9);
  const bytes = Buffer.from(encoded, 'base64');
  const canonical = bytes.toString('base64');
  if (encoded !== canonical && encoded !== canonical.replace(/=+$/, '')) throw new Error('Invalid WebRTC endpoint');
  let json: string;
  try {
    json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Invalid WebRTC endpoint');
  }
  const value = parseSignalingObject(json);
  if (value?.type !== type || !isSessionDescription(value.sdp) ||
      (value.ice_policy != null && !isSignalingLine(value.ice_policy, 32))) {
    throw new Error('Invalid WebRTC session description');
  }
  sdpFingerprint(value.sdp);
  return { type, sdp: value.sdp };
}

export function validateCandidate(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192) throw new Error('Invalid ICE candidate');
  const parsed = parseSignalingObject(value);
  if (!parsed || !isSignalingLine(parsed.candidate, 4096) ||
      (parsed.sdpMid != null && !isSignalingLine(parsed.sdpMid, 256)) ||
      (parsed.usernameFragment != null && !isSignalingLine(parsed.usernameFragment, 256)) ||
      (parsed.sdpMLineIndex != null && (typeof parsed.sdpMLineIndex !== 'number' ||
        !Number.isInteger(parsed.sdpMLineIndex) || parsed.sdpMLineIndex < 0 || parsed.sdpMLineIndex > 65535))) {
    throw new Error('Invalid ICE candidate');
  }
  const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = parsed;
  return JSON.stringify({ candidate, sdpMid, sdpMLineIndex, usernameFragment });
}

export function tryCandidate(value: unknown): string | undefined {
  try {
    return validateCandidate(value);
  } catch {
    return undefined;
  }
}

// RustDesk frames each SCTP message with one byte: 1 = continuation, 0 = final.
export class FragmentReader {
  limit = 1024 * 1024;
  private parts: Uint8Array[] = [];
  private bytes = 0;
  push(fragment: Uint8Array): Uint8Array | null {
    if (fragment.length < 1 || fragment.length > FRAGMENT_PAYLOAD + 1 || fragment[0] > 1) {
      throw new Error('Invalid WebRTC fragment');
    }
    const payload = fragment.subarray(1);
    this.bytes += payload.length;
    if (this.bytes > this.limit || this.parts.length >= 2048) throw new Error('WebRTC message is too large');
    if (!this.parts.length && fragment[0] === 0) { this.bytes = 0; return payload; }
    this.parts.push(payload);
    if (fragment[0] === 1) return null;
    const result = new Uint8Array(this.bytes);
    let offset = 0;
    for (const part of this.parts) { result.set(part, offset); offset += part.length; }
    this.parts = [];
    this.bytes = 0;
    return result;
  }
}
