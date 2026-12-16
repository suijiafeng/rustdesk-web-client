import { AppError } from '../../shared/errors';
import type { ConnectRequest } from '../types';
import { getClientId, nextClientSeq } from './clientId';
import { parseConnectionTarget } from './connectionTarget';
import type { OpenFileConnection } from './fileTransferSession';
import { wsUrl } from './protocol';
import { openSessionSocket, type RemoteSocketOptions } from './remoteSocket';

export function openFileSocket(
  target: ConnectRequest,
  options: Omit<RemoteSocketOptions, 'directWssUrl'>,
): ReturnType<OpenFileConnection> {
  const address = parseConnectionTarget(target);
  if (address.error) throw new AppError('INVALID_REQUEST', 'input', 'Invalid file connection parameters.');
  const { mode } = address;
  const route = mode === 'direct'
    ? { host: address.host, port: Number(address.port) }
    : { peerId: address.peerId, idServer: address.idServer, relayServer: address.relayServer,
        key: address.serverKey, forceRelay: target.forceRelay };
  return {
    socket: openSessionSocket(wsUrl(), mode, target.forceRelay === true, {
      ...options, directWssUrl: target.directWssUrl,
    }),
    request: {
      type: 'connect', fileTransfer: true, fileFlowControl: true, mode, ...route, password: target.password, token: target.gatewayToken,
      clientId: getClientId(), clientSeq: nextClientSeq(),
      lockAfterSessionEnd: false,
      codecs: { vp8: false, vp9: false, h264: false, h265: false, av1: false, reported: false },
    },
  };
}
