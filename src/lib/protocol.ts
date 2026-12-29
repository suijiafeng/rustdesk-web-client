import type { FileTransferCommand, FileTransferEvent } from '../../shared/fileTransfer';
import type { FILE_APPROVAL_PENDING } from '../../shared/fileApproval';
import type { CursorMessage } from '../../shared/cursor';
import type { ErrorPayload } from '../../shared/errors';
import { HEADER_LEN } from '../../shared/transportLimits';
export { HEADER_LEN };

export const CODEC_NAMES: Record<number, string> = {
  1: 'vp8',
  2: 'vp9',
  3: 'h264',
  4: 'h265',
  5: 'av1',
};

export interface VideoPacket {
  codec: number;
  codecName: string;
  key: boolean;
  display: number;
  width: number;
  height: number;
  /** Local decoder guard during a confirmed resize, not an RDV1 wire field. */
  verifySize?: boolean;
  /** Browser receive time on the shared page/Worker timeline, outside RDV1. */
  receivedAtEpochMs?: number;
  /** Local monotonic deadline shared by the page and Worker, outside RDV1. */
  paintByEpochMs?: number;
  /** An expired frame may rebuild codec references until this deadline, but never paint. */
  decodeOnlyUntilEpochMs?: number;
  pts: number;
  gatewayUnixMs: number;
  data: Uint8Array;
}

export interface DisplayInfo {
  index: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scale?: number;
  online: boolean;
  cursorEmbedded?: boolean;
}

export interface PeerEncodingInfo {
  vp8: boolean;
  h264: boolean;
  h265: boolean;
  av1: boolean;
}

export type IpFamily = 'IPv4' | 'IPv6';
export interface IcePath {
  alternateFamily?: IpFamily;
  family?: IpFamily;
  protocol?: 'UDP' | 'TCP';
  lan?: boolean;
}

export type KnownWebRtcRoute = 'webrtc-direct' | 'webrtc-relay';

export interface PeerMessage {
  gatewayFamily?: IpFamily;
  /** Gateway to host only. TCP gateways omit this field. */
  gatewayTransport?: 'udp-kcp';
  fileTransferSession?: boolean;
  fileBinary?: boolean;
  fileTransferAllowed?: boolean;
  route?: 'direct' | 'relay' | 'wss-relay' | KnownWebRtcRoute | 'webrtc';
  keyboardAllowed?: boolean;
  privacyAllowed?: boolean;
  clipboardAllowed?: boolean;
  restartAllowed?: boolean;
  type: 'peer';
  hostname: string;
  platform: string;
  username: string;
  version: string;
  currentDisplay: number;
  displays: DisplayInfo[];
  encoding?: PeerEncodingInfo | null;
  encrypted: boolean;
}

export interface GatewayVideoStats {
  queuedBytes: number;
  receiveQueuedBytes?: number;
  droppedFrames: number;
  recovering: boolean;
}

export type ServerMessage =
  | FileTransferEvent
  | { type: 'fileWindow'; seq: number }
  | typeof FILE_APPROVAL_PENDING
  | { type: 'webrtcFallback'; reason: string; route?: 'wss-relay' }
  | { type: 'permissions'; keyboardAllowed?: boolean; fileTransferAllowed?: boolean; privacyAllowed: boolean; clipboardAllowed: boolean }
  | { type: 'privacyResult'; enabled?: boolean; failed: boolean; lockRelease?: 'off' | 'rejected' }
  | { type: 'restartPermission'; allowed: boolean }
  | { type: 'restartResult'; sent: boolean }
  | { type: 'audioDenied' }
  | { type: 'audioFormat'; sampleRate: number; channels: number }
  | { type: 'audioFrame'; packet: string }
  | { type: 'focusedDisplay'; display: number }
  | { type: 'resolutions'; display: number; sizes: { width: number; height: number }[] }
  | { type: 'hello'; service: string }
  | ({ type: 'status'; state: string; detail?: string; username?: string; mediaWebRtc?: boolean; mediaIceServers?: RTCIceServer[] } & Partial<ErrorPayload>)
  | PeerMessage
  | {
      type: 'display';
      display: number;
      width: number;
      height: number;
      x?: number;
      y?: number;
      cursorEmbedded?: boolean;
      name?: string;
    }
  | { type: 'clipboard'; text: string }
  | { type: 'cursor'; x: number; y: number }
  | CursorMessage
  | ({ type: 'error'; message: string } & Partial<ErrorPayload>)
  | { type: 'rtt'; ms: number; pacingMs?: number; route?: KnownWebRtcRoute; path?: IcePath }
  | { type: 'videoStats'; gatewayVideo: GatewayVideoStats }
  | { type: 'targetBitrate'; bps: number | null }
  | { type: 'delayProbe'; id: number }
  | { type: 'pong'; seq: number; clientTs: number; serverTs: number; gatewayVideo?: GatewayVideoStats; mediaVideoSeq?: number }
  | { type: 'mediaAnswer'; sdp: string }
  | { type: 'mediaIce'; candidate: string; mid: string }
  | { type: 'mediaTransport'; kind: 'ws' | 'webrtc'; reason?: string };

export interface CodecSupport {
  vp8: boolean;
  vp9: boolean;
  h264: boolean;
  h265: boolean;
  av1: boolean;
  i444?: {
    vp9: boolean;
    av1: boolean;
  };
  reported: boolean;
}

export type QualityLevel = 'low' | 'balanced' | 'best' | 'custom';

export type ClientMessage =
  | FileTransferCommand
  | { type: 'fileWindowAck'; seq: number }
  | { type: 'privacy'; enabled: boolean }
  | { type: 'restart' }
  | { type: 'audio'; enabled: boolean }
  | { type: 'resolution'; display: number; width: number; height: number }
  | {
      type: 'connect';
      fileTransfer?: boolean;
      fileFlowControl?: boolean;
      fileBinary?: boolean;
      mode: 'direct' | 'id';
      host?: string;
      port?: number;
      password?: string;
      peerId?: string;
      idServer?: string;
      relayServer?: string;
      key?: string;
      forceRelay?: boolean;
      preferRelay?: boolean;
      token?: string;
      clientId?: string;
      clientSeq?: number;
      codecs: CodecSupport;
      quality?: QualityLevel;
      customQuality?: number;
      lockAfterSessionEnd?: boolean;
      media?: { cursorIds?: boolean; audioBinary?: boolean; delayEcho?: boolean };
      fps?: number;
      codec?: string;
      trueColor?: boolean;
    }
  | {
      type: 'mouse';
      action: 'move' | 'down' | 'up' | 'wheel';
      button?: 'left' | 'right' | 'middle';
      x: number;
      y: number;
    }
  | {
      type: 'key';
      action: 'down' | 'up' | 'press';
      mode?: 'legacy' | 'map';
      control?: string;
      chr?: string;
      rawCode?: number;
      text?: string;
      modifiers?: string[];
    }
  | { type: 'cursorRequest'; id: string }
  | { type: 'text'; text: string }
  | { type: 'clipboard'; text: string }
  | { type: 'followWindow'; enabled: boolean }
  | { type: 'lockAfterSessionEnd'; enabled: boolean }
  | { type: 'switchDisplay'; display: number }
  | { type: 'captureDisplay'; display: number | null }
  | { type: 'keepAlive' }
  | { type: 'refresh' }
  | { type: 'quality'; quality?: QualityLevel; customQuality?: number; fps: number; codec?: string; trueColor?: boolean }
  | { type: 'ping'; seq: number; clientTs: number }
  | { type: 'delayAck'; id: number }
  | { type: 'disconnect' };

export function decodeFrame(buf: ArrayBuffer | Uint8Array): VideoPacket | null {
  if (buf.byteLength < HEADER_LEN) return null;
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    view.getUint8(0) !== 0x52 ||
    view.getUint8(1) !== 0x44 ||
    view.getUint8(2) !== 0x56 ||
    view.getUint8(3) !== 0x31
  ) {
    return null;
  }
  const codec = view.getUint8(4);
  return {
    codec,
    codecName: CODEC_NAMES[codec] ?? 'unknown',
    key: (view.getUint8(5) & 1) !== 0,
    display: view.getUint16(6, true),
    width: view.getUint32(8, true),
    height: view.getUint32(12, true),
    pts: Number(view.getBigInt64(16, true)),
    gatewayUnixMs: Number(view.getBigUint64(24, true)),
    data: bytes.subarray(HEADER_LEN),
  };
}

export function wsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

export function formatBitrate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 b/s';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mb/s`;
  if (bps >= 1_000) return `${Math.round(bps / 1_000)} kb/s`;
  return `${Math.round(bps)} b/s`;
}
