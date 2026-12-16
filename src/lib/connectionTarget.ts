import {
  isValidDevicePassword, isValidGatewayToken, isValidKeyInput, isValidOptionalServerAddress, parsePeerId,
} from '../../shared/connectionInput';
import { isValidServerAddress, parseDirectAddress, sanitizeHostInput } from '../../shared/serverAddress';
import type { ConnectRequest } from '../types';
import { parseDirectWssEndpoints } from './directWss/endpoints';

/** Also validate restored history and retry targets, which can bypass the settings dialog. */
export function parseConnectionTarget(input: ConnectRequest) {
  if (input.password !== undefined && !isValidDevicePassword(input.password)) return { error: 'errDevicePasswordFormat' } as const;
  if (input.gatewayToken !== undefined && !isValidGatewayToken(input.gatewayToken)) return { error: 'errGatewayTokenFormat' } as const;
  if (input.mode === 'direct') {
    const address = parseDirectAddress(input.host, input.port);
    if (address.error) return { error: address.error, errorField: address.errorField } as const;
    return { mode: 'direct', host: address.host, port: address.port } as const;
  }

  const peerId = parsePeerId(input.peerId);
  if (!peerId) {
    const missing = input.peerId === undefined || (typeof input.peerId === 'string' && !input.peerId.trim());
    return { error: missing ? 'errMissingPeerId' : 'errInvalidPeerId' } as const;
  }
  if (input.idServer === undefined || (typeof input.idServer === 'string' && !input.idServer.trim())) {
    return { error: 'idServerRequired' } as const;
  }
  if (!isValidServerAddress(input.idServer)) return { error: 'errInvalidIdServer' } as const;
  if (input.relayServer !== undefined && !isValidOptionalServerAddress(input.relayServer)) return { error: 'errInvalidRelayServer' } as const;
  if (input.serverKey !== undefined && !isValidKeyInput(input.serverKey)) return { error: 'serverPublicKeyInvalid' } as const;
  if (input.directWssUrl && !parseDirectWssEndpoints(input.directWssUrl)) return { error: 'directWssInvalid' } as const;
  return {
    mode: 'id', peerId, idServer: sanitizeHostInput(input.idServer),
    relayServer: sanitizeHostInput(input.relayServer ?? ''), serverKey: input.serverKey?.trim() ?? '',
  } as const;
}

export type TargetError = NonNullable<ReturnType<typeof parseConnectionTarget>['error']>;
