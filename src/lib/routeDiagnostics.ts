import type { I18nKey } from './i18n';
import type { PeerMessage } from './protocol';

export const RELAY_HIGH_LATENCY_RTT_MS = 140;
export const RELAY_SUSTAINED_SAMPLES = 2;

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

export function routeLabelKeyFor(route?: PeerMessage['route']): I18nKey | null {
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
      return 'routeDirect';
    default:
      return null;
  }
}

export function shouldNotifyHighLatencyRelay(params: {
  route?: PeerMessage['route'];
  forceRelay: boolean;
  rttMs: number;
  consecutiveSamples: number;
  alreadyNotified: boolean;
}): { notify: boolean; nextConsecutiveSamples: number } {
  const { route, forceRelay, rttMs, consecutiveSamples, alreadyNotified } = params;
  if (alreadyNotified || forceRelay || !isRelayRoute(route)) {
    return { notify: false, nextConsecutiveSamples: 0 };
  }
  if (!Number.isFinite(rttMs) || rttMs < RELAY_HIGH_LATENCY_RTT_MS) {
    return { notify: false, nextConsecutiveSamples: 0 };
  }
  const next = consecutiveSamples + 1;
  return {
    notify: next >= RELAY_SUSTAINED_SAMPLES,
    nextConsecutiveSamples: next,
  };
}

export function selectNetworkDegradeTipKey(params: {
  route?: PeerMessage['route'];
  hasLowerResolution: boolean;
}):
  | 'relayWeakNetworkLowerResolutionHint'
  | 'relayWeakNetworkQualityReduced'
  | 'weakNetworkLowerResolutionHint'
  | 'weakNetworkQualityReduced' {
  if (isRelayRoute(params.route)) {
    return params.hasLowerResolution
      ? 'relayWeakNetworkLowerResolutionHint'
      : 'relayWeakNetworkQualityReduced';
  }
  return params.hasLowerResolution
    ? 'weakNetworkLowerResolutionHint'
    : 'weakNetworkQualityReduced';
}
