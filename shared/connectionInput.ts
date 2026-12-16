import { isValidServerAddress, MAX_ADDRESS_LENGTH } from './serverAddress.ts';
import { isValidServerPublicKey } from './serverKey.ts';

const MAX_CREDENTIAL_LENGTH = 1024;
const MAX_PEER_ID_LENGTH = 64;

/** A label search is not an ID. Only numeric IDs have grouping spaces. */
export function parsePeerId(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 128 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return null;
  const trimmed = raw.trim();
  const id = /^[\d\p{Zs}]+$/u.test(trimmed) ? trimmed.replace(/\p{Zs}/gu, '') : trimmed;
  return id.length <= MAX_PEER_ID_LENGTH && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id) ? id : null;
}

// Passwords belong to the remote device. Preserve whitespace, Unicode and empty approval requests.
export function isValidDevicePassword(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_CREDENTIAL_LENGTH && !/[\0\r\n\p{Cs}]/u.test(value);
}

export function isValidGatewayToken(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_CREDENTIAL_LENGTH &&
    !!value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value);
}

export function isValidKeyInput(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 &&
    (!value.trim() || isValidServerPublicKey(value));
}

export function isValidOptionalServerAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ADDRESS_LENGTH &&
    (/^ *$/.test(value) || isValidServerAddress(value));
}
