import type { ConnectRequest } from '../types';
import { getClientId, nextClientSeq } from './clientId';
import { parseDirectPort } from './devices';
import type { OpenFileConnection } from './fileTransferSession';
import { wsUrl } from './protocol';
import { openSessionSocket, type RemoteSocketOptions } from './remoteSocket';

export function openFileSocket(
  target: ConnectRequest,
  options: Omit<RemoteSocketOptions, 'directWssUrl'>,
): ReturnType<OpenFileConnection> {
  const mode = target.mode ?? 'id';
  const port = parseDirectPort(mode === 'direct' ? target.port : '');
  if (port === null) throw new Error('Invalid direct connection port');
  const route = mode === 'direct'
    ? { host: target.host?.trim(), port }
    : { peerId: target.peerId?.replace(/\s+/g, ''), idServer: target.idServer?.trim(),
        relayServer: target.relayServer?.trim(), key: target.serverKey?.trim(), forceRelay: target.forceRelay };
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
