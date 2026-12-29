import type { I18nKey } from './i18n';
import type { PeerMessage } from './protocol';

export function isRelayRoute(route?: PeerMessage['route']): boolean {
  return route === 'relay' || route === 'wss-relay' || route === 'webrtc-relay';
}

export function isDirectRoute(route?: PeerMessage['route']): boolean {
  return route === 'direct' || route === 'webrtc-direct';
}

/** Browser sessions measure RTT to the host, including when a relay is involved. */
export function isBrowserRoute(route?: PeerMessage['route']): boolean {
  return route === 'wss-relay' || route === 'webrtc' || route === 'webrtc-direct' || route === 'webrtc-relay';
}

export function encryptionLabelKeyFor(peer: Pick<PeerMessage, 'route' | 'encrypted'> | null): I18nKey {
  if (peer?.route === 'wss-relay') return peer.encrypted ? 'linkEndToEnd' : 'linkNoEndToEnd';
  return peer?.encrypted ? 'linkEncrypted' : 'linkPlain';
}

export function routeLabelKeyFor(
  route?: PeerMessage['route'], gatewayTransport?: PeerMessage['gatewayTransport'],
): I18nKey | null {
  switch (route) {
    case 'webrtc-relay':
      return 'routeWebRtcRelay';
    case 'webrtc':
      return 'routeWebRtcUnknown';
    case 'webrtc-direct':
      return 'routeWebRtc';
    case 'wss-relay':
      return 'routeWssRelay';
    case 'relay':
      return 'routeRelay';
    case 'direct':
      return gatewayTransport === 'udp-kcp' ? 'routeDirectUdp' : 'routeDirect';
    default:
      return null;
  }
}
