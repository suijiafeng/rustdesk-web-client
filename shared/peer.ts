import type { HostMessage, PeerInfo } from './protoTypes.ts';
export type { PeerInfo } from './protoTypes.ts';

export interface SessionPeer {
  peerInfo: PeerInfo;
  fileTransferSession?: boolean;
  fileTransferAllowed?: boolean;
  keyboardAllowed?: boolean;
  encrypted: boolean;
  route: string;
  gatewayFamily?: 'IPv4' | 'IPv6';
  gatewayTransport?: 'udp-kcp';
  privacyAllowed: boolean;
  clipboardAllowed: boolean;
  restartAllowed: boolean;
}

export const HostPermission = { Keyboard: 0, Clipboard: 2, Audio: 3, File: 4, Restart: 5, Recording: 6, BlockInput: 7, PrivacyMode: 8 } as const;
export const PrivacyState = { Unsupported: 3, Enabled: 4, Disabled: 8, DisabledByPeer: 9 } as const;

type PermissionInfo = NonNullable<HostMessage['misc']>['permission_info'];

export function permissionType(info: PermissionInfo) {
  // Proto3 can omit Keyboard (0) and disabled (false) inside a permission message.
  // Hosts that never send the message retain their existing input behavior.
  return info ? info.permission ?? HostPermission.Keyboard : undefined;
}

export interface HandshakePermissions {
  keyboard?: boolean;
  file?: boolean;
  restart: boolean;
  privacy: boolean;
  clipboard: boolean;
  audio: boolean;
}

export function initialPermissions(): HandshakePermissions {
  return { restart: true, privacy: true, clipboard: true, audio: true };
}

export function updateHandshakePermissions(state: HandshakePermissions, info: PermissionInfo): void {
  if (!info) return;
  const enabled = info.enabled === true;
  switch (permissionType(info)) {
    case HostPermission.Keyboard: state.keyboard = enabled; break;
    case HostPermission.PrivacyMode: state.privacy = enabled; break;
    case HostPermission.Clipboard: state.clipboard = enabled; break;
    case HostPermission.Restart: state.restart = enabled; break;
    case HostPermission.File: state.file = enabled; break;
    case HostPermission.Audio: state.audio = enabled; break;
  }
}

export function sessionPermissions(state: HandshakePermissions) {
  return {
    keyboardAllowed: state.keyboard,
    fileTransferAllowed: state.file !== false,
    privacyAllowed: state.privacy,
    clipboardAllowed: state.clipboard,
    restartAllowed: state.restart,
    audioAllowed: state.audio,
  };
}

export function privacyResult(code: number): { enabled: boolean | undefined; failed: boolean } {
  return {
    enabled: code === PrivacyState.Enabled ? true : [3, 5, 6, 7, 8, 9, 11].includes(code) ? false : undefined,
    failed: ![PrivacyState.Enabled, PrivacyState.Disabled, PrivacyState.DisabledByPeer].includes(code as 4 | 8 | 9),
  };
}

export function parseRustDeskVersion(version: unknown): { major: number; minor: number; patch: number } | null {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$/.exec(String(version ?? '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] ? Number(match[3]) : 0,
  };
}

export function isRustDeskVersionAtLeast(version: unknown, major: number, minor: number, patch = 0): boolean {
  const parsed = parseRustDeskVersion(version);
  if (!parsed) return false;
  if (parsed.major !== major) return parsed.major > major;
  if (parsed.minor !== minor) return parsed.minor > minor;
  return parsed.patch >= patch;
}

/** Display-specific resolution and explicit privacy controls arrived in 1.2.4. */
export function supportsModernDisplayControls(version: unknown): boolean {
  return isRustDeskVersionAtLeast(version, 1, 2, 4);
}

export function permissions(conn: SessionPeer) {
  return {
    ...(conn.keyboardAllowed !== undefined && { keyboardAllowed: conn.keyboardAllowed }),
    privacyAllowed: conn.privacyAllowed && conn.peerInfo.features?.privacy_mode === true,
    clipboardAllowed: conn.clipboardAllowed,
    fileTransferAllowed: conn.fileTransferAllowed !== false,
  };
}

export function canRestart(conn: SessionPeer): boolean {
  return conn.restartAllowed && ['windows', 'mac os', 'macos', 'linux'].includes(String(conn.peerInfo.platform).toLowerCase());
}

export function supportedResolutions(supported: PeerInfo['resolutions']): { width: number; height: number }[] {
  return (supported?.resolutions ?? []).filter((size): size is { width: number; height: number } =>
    typeof size.width === 'number' && typeof size.height === 'number' &&
    Number.isInteger(size.width) && Number.isInteger(size.height) && size.width > 0 && size.height > 0);
}

export function peerToJson(peer: PeerInfo, conn: SessionPeer): Record<string, unknown> {
  const monitors = Array.isArray(peer.displays) ? peer.displays : [];
  const reportsOnline = monitors.some(display => display.online !== undefined);
  const displays = monitors.map((d, index) => ({
    index,
    name: String(d.name ?? ''),
    x: Number(d.x ?? 0),
    y: Number(d.y ?? 0),
    width: Number(d.width ?? 0),
    height: Number(d.height ?? 0),
    ...(d.scale !== undefined && Number.isFinite(d.scale) && d.scale > 0 && { scale: d.scale }),
    online: d.online ?? !reportsOnline,
    cursorEmbedded: Boolean(d.cursor_embedded),
  }));

  const encoding = peer.encoding
    ? {
        vp8: Boolean(peer.encoding.vp8),
        h264: Boolean(peer.encoding.h264),
        h265: Boolean(peer.encoding.h265),
        av1: Boolean(peer.encoding.av1),
      }
    : null;

  return {
    type: 'peer',
    hostname: String(peer.hostname ?? ''),
    platform: String(peer.platform ?? ''),
    username: String(peer.username ?? ''),
    version: String(peer.version ?? ''),
    currentDisplay: Number(peer.current_display ?? 0),
    displays,
    encoding,
    encrypted: conn.encrypted,
    route: conn.route,
    ...(conn.gatewayFamily && { gatewayFamily: conn.gatewayFamily }),
    ...(conn.gatewayTransport && { gatewayTransport: conn.gatewayTransport }),
    ...permissions(conn),
    restartAllowed: canRestart(conn),
    ...(conn.fileTransferSession && { fileTransferSession: true }),
  };
}

export function initialDisplaySize(peer: PeerInfo): { width: number; height: number } {
  const displays = Array.isArray(peer.displays) ? peer.displays : [];
  const idx = Number(peer.current_display ?? 0);
  const chosen = displays[idx] ?? displays[0];
  if (!chosen) return { width: 0, height: 0 };
  return {
    width: Math.max(0, Number(chosen.width ?? 0)),
    height: Math.max(0, Number(chosen.height ?? 0)),
  };
}
