import type { CursorPublisher } from '../shared/cursor.ts';
import type { GatewayAdmission } from './admission.ts';
import type { GatewayClientTransport } from './clientTransport.ts';
import type { BrowserIceServer, GatewayMediaWebRtcConfig } from './config.ts';
import type { CodecCaps } from '../shared/control.ts';
import type { HostMessage } from '../shared/protoTypes.ts';
import type { GatewayMediaPeerSession } from './gatewayWebRtc.ts';
import type { GatewayMetrics, SessionMetrics } from './gatewayMetrics.ts';
import type { ConnectedHost } from './rustdeskClient.ts';
import type { GatewaySessionRegistry } from './sessionRegistry.ts';
import type { GatewayVideoBuffer } from './videoBuffer.ts';

export interface GatewayConfig {
  token: string;
  cookieAuthenticated?: boolean;
  admission?: GatewayAdmission;
  sessionRegistry?: GatewaySessionRegistry;
  metrics?: GatewayMetrics;
  mediaWebRtc?: GatewayMediaWebRtcConfig;
  buildMediaIceServers?: () => BrowserIceServer[];
}

export interface SessionState {
  metrics?: SessionMetrics;
  clearDeferredMouseMove?: () => void;
  releaseSession?: () => void;
  fileFlowControl?: boolean;
  fileBinary?: boolean;
  fileWindow?: { seq: number; resume: () => void };
  cursorIds?: boolean;
  audioBinary?: boolean;
  delayEcho?: boolean;
  pendingDelayProbes?: Map<number, NonNullable<HostMessage['test_delay']>>;
  cursorPublisher?: CursorPublisher;
  mediaPeer?: GatewayMediaPeerSession;
  phase: 'awaiting-connect' | 'connecting' | 'live' | 'closed';
  resolutionDisplay: number;
  sizes: { width: number; height: number }[];
  hostConn: ConnectedHost | null;
  sessionCodecs: CodecCaps | undefined;
  preferredCodec: string | undefined;
  trueColor?: boolean;
  privacyImpl: string;
  privacyLockArmed?: boolean;
  privacyLockPrior?: boolean;
  privacyLockOpening?: boolean;
  audioRequested: boolean;
  audioAllowed: boolean;
  audioFormat: { sampleRate: number; channels: number } | null;
  currentSize: { width: number; height: number };
}

export interface SessionContext {
  state: SessionState;
  transport: GatewayClientTransport;
  videoBuffer: GatewayVideoBuffer;
  mediaWebRtcEnabled?: boolean;
  buildMediaIceServers?: () => BrowserIceServer[];
  sendJson: (payload: Record<string, unknown>) => void;
  cleanup: (sendClosedStatus: boolean) => void;
}

