import { AppError } from '../../shared/errors';
import type { ConnectRequest } from '../types';
import { getClientId, nextClientSeq } from './clientId';
import { parseConnectionTarget } from './connectionTarget';
import type { OpenFileConnection } from './fileTransferSession';
import { wsUrl } from './protocol';
import { openSessionSocket, type RemoteSocketOptions } from './remoteSocket';
import type { RouteQuality } from './routeQuality';

export function openFileSocket(
  target: ConnectRequest,
  options: Omit<RemoteSocketOptions, 'directWssUrl' | 'preferTurn' | 'preferFamily'> & {
    routeQuality?: RouteQuality;
    supportsRelayPreference?: boolean;
    supportsFileBinary?: boolean;
    retry?: boolean;
  },
): ReturnType<OpenFileConnection> {
  const address = parseConnectionTarget(target);
  if (address.error) throw new AppError('INVALID_REQUEST', 'input', 'Invalid file connection parameters.');
  const { mode } = address;
  const { routeQuality, supportsRelayPreference, supportsFileBinary, retry, ...socketOptions } = options;
  const routeTarget = { ...target, ...address };
  const plan = routeQuality?.plan(routeTarget, options.webRtcMode ?? 'auto',
    supportsRelayPreference === true, Date.now(), retry);
  const route = mode === 'direct'
    ? { host: address.host, port: Number(address.port) }
    : { peerId: address.peerId, idServer: address.idServer, relayServer: address.relayServer,
        key: address.serverKey, forceRelay: target.forceRelay, ...(plan?.preferRelay && { preferRelay: true }) };
  return {
    trackLogin: routeQuality?.trackLogin(routeTarget),
    socket: openSessionSocket(wsUrl(), mode, target.forceRelay === true, {
      ...socketOptions, directWssUrl: target.directWssUrl,
      webRtcMode: plan?.webRtcMode ?? options.webRtcMode, preferTurn: plan?.preferTurn,
      preferFamily: plan?.preferFamily,
    }),
    request: {
      type: 'connect', fileTransfer: true, fileFlowControl: true, ...(supportsFileBinary && { fileBinary: true }),
      mode, ...route, password: target.password, token: target.gatewayToken,
      clientId: getClientId(), clientSeq: nextClientSeq(),
      lockAfterSessionEnd: false,
      codecs: { vp8: false, vp9: false, h264: false, h265: false, av1: false, reported: false },
    },
  };
}
