import type { I18nKey } from './i18n';

export const webRtcModeLabels = {
  auto: 'webRtcModeAuto',
  direct: 'webRtcModeDirect',
  turn: 'webRtcModeTurn',
  off: 'optionOff',
} as const satisfies Record<string, I18nKey>;

export type WebRtcMode = keyof typeof webRtcModeLabels;

export function isWebRtcOnly(mode?: WebRtcMode): boolean {
  return mode === 'direct' || mode === 'turn';
}

export function parseWebRtcMode(value: unknown, legacyOptIn?: unknown): WebRtcMode {
  if (typeof value === 'string' && Object.hasOwn(webRtcModeLabels, value)) return value as WebRtcMode;
  return legacyOptIn === false ? 'off' : 'auto';
}

export function isWebRtcPeerId(peerId: string | undefined): boolean {
  return typeof peerId === 'string' && /^\d{6,16}$/.test(peerId);
}
