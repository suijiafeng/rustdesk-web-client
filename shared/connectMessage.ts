import { sanitizeClientId, sanitizeClientSeq } from './clientId.ts';
import { isValidDevicePassword, isValidGatewayToken, isValidKeyInput, parsePeerId } from './connectionInput.ts';
import type { ClientMessage } from './control.ts';
import { isValidPort, parseDirectAddress, parseServerEndpoint } from './serverAddress.ts';

type ConnectMessage = Extract<ClientMessage, { type: 'connect' }>;
export const qualityFields = ['quality', 'customQuality', 'fps', 'codec', 'trueColor'] as const;
const flags = ['fileTransfer', 'fileFlowControl', 'fileBinary', 'lockAfterSessionEnd'] as const;
const commonFields = [
  'type', 'mode', 'clientId', 'clientSeq', 'password', 'token', 'media', 'codecs',
  ...qualityFields, ...flags,
] satisfies (keyof ConnectMessage)[];
const directFields = new Set([...commonFields, 'host', 'port']);
const idFields = new Set([...commonFields, 'peerId', 'idServer', 'relayServer', 'key', 'forceRelay', 'preferRelay']);

export function qualityInputError(input: Extract<ClientMessage, { type: 'quality' | 'connect' }>): string | undefined {
  if (input.codec !== undefined && !['auto', 'vp8', 'vp9', 'h264', 'h265', 'av1'].includes(input.codec)) return 'Invalid quality settings.';
  if (input.quality !== undefined && !['low', 'balanced', 'best', 'custom'].includes(input.quality)) return 'Invalid quality settings.';
  // Live adaptive pacing and idle mode can reduce the selected 10–60 FPS to 5.
  const minFps = input.type === 'connect' ? 10 : 5;
  if (input.fps !== undefined && (!Number.isInteger(input.fps) || input.fps < minFps || input.fps > 60)) return 'Invalid quality settings.';
  if (input.trueColor !== undefined && typeof input.trueColor !== 'boolean') return 'Invalid quality settings.';
  if (input.quality === 'custom' || input.customQuality !== undefined) {
    const value = input.customQuality;
    if (typeof value !== 'number' || value < 20 || value > 200 || value % 2 !== 0) {
      return 'Custom quality must be an even percentage from 20 to 200.';
    }
  }
}

function validFlags(value: unknown, names: string[]): boolean {
  return value === undefined || (!!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([name, flag]) => names.includes(name) && typeof flag === 'boolean'));
}

function validCodecs(value: ConnectMessage['codecs']): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { i444, ...codecs } = value;
  return validFlags(i444, ['vp9', 'av1']) && validFlags(codecs, ['vp8', 'vp9', 'h264', 'h265', 'av1', 'reported']);
}

/** JSON has no TypeScript guarantees. Validate before claiming a session or opening a socket. */
export function parseConnectInput(input: ConnectMessage, directWss = false): ConnectMessage | null {
  if (!input || input.type !== 'connect') return null;
  const fields = input.mode === 'id' ? idFields : directFields;
  if (Object.keys(input).some(key => !fields.has(key))) return null;
  if (input.token !== undefined && input.token !== '' && !isValidGatewayToken(input.token)) return null;
  if (input.password !== undefined && !isValidDevicePassword(input.password)) return null;
  if (input.clientId !== undefined && sanitizeClientId(input.clientId) !== input.clientId) return null;
  if (input.clientSeq !== undefined && !sanitizeClientSeq(input.clientSeq)) return null;
  if (flags.some(key => input[key] !== undefined && typeof input[key] !== 'boolean')) return null;
  if (!validFlags(input.media, ['cursorIds', 'audioBinary', 'delayEcho']) || !validCodecs(input.codecs)) return null;
  if (qualityInputError(input)) return null;

  if (input.mode === 'id') {
    const idServer = directWss && input.idServer === undefined ? undefined : parseServerEndpoint(input.idServer);
    const relayServer = input.relayServer === undefined || input.relayServer === ''
      ? input.relayServer : parseServerEndpoint(input.relayServer);
    if (idServer === null || relayServer === null ||
        typeof input.peerId !== 'string' || parsePeerId(input.peerId) !== input.peerId ||
        (input.key !== undefined && (!isValidKeyInput(input.key) || input.key !== input.key.trim())) ||
        (input.forceRelay !== undefined && typeof input.forceRelay !== 'boolean') ||
        (input.preferRelay !== undefined && typeof input.preferRelay !== 'boolean')) return null;
    return { ...input, idServer, relayServer };
  }
  if (input.mode !== 'direct' || typeof input.host !== 'string') return null;
  if (input.port !== undefined && !isValidPort(input.port)) return null;
  // The browser splits pasted addresses. An inline port must not override the wire port.
  const address = parseDirectAddress(input.host);
  return !address.error && address.host === input.host ? input : null;
}
