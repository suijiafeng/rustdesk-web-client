export type ConnectionMode = 'id' | 'direct';
export type ConnectionPhase = 'idle' | 'connecting' | 'live' | 'error';

export interface ConnectRequest {
  fileTransfer?: boolean;
  /** Bound at credential selection. An empty string pins the gateway for this request. */
  directWssUrl?: string;
  mode?: ConnectionMode;
  peerId?: string;
  idServer?: string;
  relayServer?: string;
  serverKey?: string;
  forceRelay?: boolean;
  host?: string;
  port?: string;
  password?: string;
  gatewayToken?: string;
  remember?: boolean;
}

export interface ServerSettings {
  idServer: string;
  relayServer: string;
  serverKey: string;
  directWssUrl: string;
  forceRelay: boolean;
}

export type ConnectionField = 'host' | 'port' | 'peerId';

export type MobilePanel = 'toolbar' | 'actions' | 'display';
