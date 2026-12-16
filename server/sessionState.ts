import type { CursorPublisher } from '../shared/cursor.ts';
import type { WebSocket } from 'ws';
import type { GatewayAdmission } from './admission.ts';
import type { CodecCaps } from '../shared/control.ts';
import type { HostMessage } from '../shared/protoTypes.ts';
import type { ConnectedHost } from './rustdeskClient.ts';
import type { GatewaySessionRegistry } from './sessionRegistry.ts';
import type { GatewayVideoBuffer } from './videoBuffer.ts';

export interface GatewayConfig {
  token: string;
  cookieAuthenticated?: boolean;
  admission?: GatewayAdmission;
  sessionRegistry?: GatewaySessionRegistry;
}

export interface SessionState {
  clearDeferredMouseMove?: () => void;
  releaseSession?: () => void;
  fileFlowControl?: boolean;
  fileWindow?: { seq: number; resume: () => void };
  cursorIds?: boolean;
  audioBinary?: boolean;
  delayEcho?: boolean;
  pendingDelayProbes?: Map<number, NonNullable<HostMessage['test_delay']>>;
  cursorPublisher?: CursorPublisher;
  phase: 'awaiting-connect' | 'connecting' | 'live' | 'closed';
  resolutionDisplay: number;
  sizes: { width: number; height: number }[];
  hostConn: ConnectedHost | null;
  sessionCodecs: CodecCaps | undefined;
  preferredCodec: string | undefined;
  trueColor?: boolean;
  privacyImpl: string;
  audioRequested: boolean;
  audioAllowed: boolean;
  audioFormat: { sampleRate: number; channels: number } | null;
  currentSize: { width: number; height: number };
}

export interface SessionContext {
  state: SessionState;
  ws: WebSocket;
  videoBuffer: GatewayVideoBuffer;
  sendJson: (payload: Record<string, unknown>) => void;
  sendBinary: (buf: Uint8Array) => void;
  cleanup: (sendClosedStatus: boolean) => void;
}

