import type { ConnectRequest } from '../types';
import { getClientId, nextClientSeq } from './clientId';
import type { OpenFileConnection } from './fileTransferSession';
import { wsUrl } from './protocol';
import { RemoteSocket } from './remoteSocket';

export function openFileSocket(target: ConnectRequest, preferWebRtc: boolean): ReturnType<OpenFileConnection> {
  const mode = target.mode ?? 'id';
  const route = mode === 'direct'
    ? { host: target.host?.trim(), port: Number(target.port) || 21118 }
    : { peerId: target.peerId?.replace(/\s+/g, ''), idServer: target.idServer?.trim(),
        relayServer: target.relayServer?.trim(), key: target.serverKey?.trim(), forceRelay: target.forceRelay };
  const socket = preferWebRtc && mode === 'id' && !target.forceRelay
    ? new RemoteSocket(wsUrl()) : new WebSocket(wsUrl());
  return {
    socket,
    request: {
      type: 'connect', fileTransfer: true, mode, ...route, password: target.password, token: target.gatewayToken,
      clientId: getClientId(), clientSeq: nextClientSeq(),
      lockAfterSessionEnd: false,
      codecs: { vp8: false, vp9: false, h264: false, h265: false, av1: false, reported: false },
    },
  };
}
