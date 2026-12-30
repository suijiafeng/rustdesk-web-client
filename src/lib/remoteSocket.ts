import { recordIssue } from './errorLog';
import { parseConnectInput } from '../../shared/connectMessage';
import { FILE_APPROVAL_PENDING } from '../../shared/fileApproval';
import { AppError, errorPayload, mayFallbackFromWebRtc, readErrorPayload } from '../../shared/errors';
import type { FileTransferCommand } from '../../shared/fileTransfer';
import type { ClientMessage } from '../../shared/control.ts';
import type { IpFamily } from './protocol';
import type { ConnectionMode } from '../types';
import { parseDirectWssEndpoints } from './directWss/endpoints';
import type { createNativeSession, NativeConnection } from './webrtc/session';
import { isWebRtcOnly, isWebRtcPeerId, type WebRtcMode } from './webRtcMode';

export interface RemoteSocketOptions {
  /** Optional RustDesk reverse-proxy origin providing /ws/id and /ws/relay for browser E2EE. */
  directWssUrl?: string;
  /** Explicit WebRTC modes must never fall back to another transport. */
  webRtcMode?: WebRtcMode;
  /** Automatic mode can try a TURN relay after a sustained poor direct connection. */
  preferTurn?: boolean;
  preferFamily?: IpFamily;
  /** The same-origin gateway explicitly advertised WebRTC support. */
  gatewayWebRtcEnabled?: boolean;
  /** WSS can use local STUN defaults without asking for a gateway token. */
  gatewayTokenNeedsInput?: boolean;
  gatewayAuthRevision?: { readonly current: number };
}

function nativeTransport(peerId: string | undefined, forceRelay: boolean, options: RemoteSocketOptions) {
  const { webRtcMode, directWssUrl, gatewayWebRtcEnabled } = options;
  const rtcOnly = isWebRtcOnly(webRtcMode);
  if (!forceRelay && webRtcMode !== 'off' && isWebRtcPeerId(peerId) &&
      (rtcOnly || directWssUrl || gatewayWebRtcEnabled) &&
      typeof RTCPeerConnection !== 'undefined' && globalThis.isSecureContext) return 'webrtc';
  if (directWssUrl && (forceRelay || !rtcOnly)) return 'wss-relay';
}

function loadNativeSession() {
  return Promise.all([import('./webrtc/session'), import('../../shared/control.ts')]);
}

function loadRtcDial(directWss: boolean) {
  return directWss
    ? import('./directWss/signaling').then(m => m.connectWebRtcDirectWss)
    : import('./webrtc/connect').then(m => m.connectWebRtc);
}

/** The form has already validated the ID target and any explicit WSS address. */
export function preloadSessionTransport(peerId: string | undefined, forceRelay: boolean, options: RemoteSocketOptions) {
  const transport = nativeTransport(peerId, forceRelay, options);
  if (!transport) return;
  void Promise.all([
    loadNativeSession(),
    transport === 'webrtc' ? loadRtcDial(!!options.directWssUrl) : import('./directWss/relay'),
  ]).catch(error => recordIssue('logResource', error, 'warning'));
}

export function openSessionSocket(
  url: string, mode: ConnectionMode, forceRelay: boolean, options: RemoteSocketOptions,
): WebSocket | RemoteSocket {
  if (mode !== 'id') return new WebSocket(url);
  const webRtcMode = forceRelay ? 'off' : options.webRtcMode ?? 'auto';
  // An invalid explicit WSS address must be rejected locally, never treated as gateway mode.
  if (!options.directWssUrl?.trim() && (webRtcMode === 'off' || (webRtcMode === 'auto' && !options.gatewayWebRtcEnabled))) {
    return new WebSocket(url);
  }
  return new RemoteSocket(url, { ...options, webRtcMode });
}

// Desktop reconnects and download resumes already back off on signaling failures.
// Missing TURN configuration must remain terminal.
function iceRequestFailure(timedOut: boolean) {
  return timedOut
    ? new AppError('TIMEOUT', 'signaling', 'ICE configuration request timed out.')
    : new AppError('GATEWAY_UNAVAILABLE', 'signaling', 'Could not fetch ICE configuration.');
}

const AUTO_ICE_FETCH_TIMEOUT_MS = 1_000;
const stunCache = new WeakMap<object, { revision: number; url: string; expires: number; servers: RTCIceServer[] }>();

async function fetchWebRtcIceServers(
  wsUrl: string,
  token: string | undefined,
  abort: AbortSignal,
  turnOnly: boolean,
  auth?: RemoteSocketOptions['gatewayAuthRevision'],
): Promise<RTCIceServer[] | undefined> {
  const scope = !turnOnly && !token ? auth : undefined;
  const cached = scope && stunCache.get(scope);
  if (cached && cached.url === wsUrl && cached.revision === scope?.current && cached.expires > Date.now()) {
    return cached.servers;
  }
  const revision = scope?.current;
  if (typeof fetch !== 'function') return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  abort.addEventListener('abort', onAbort, { once: true });
  try {
    const endpoint = new URL(wsUrl);
    endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:';
    endpoint.pathname = '/api/webrtc/ice';
    endpoint.search = '';
    timer = setTimeout(() => controller.abort(), turnOnly ? 5000 : AUTO_ICE_FETCH_TIMEOUT_MS);
    const response = await fetch(endpoint.toString(), {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(token ? { token } : {}),
      signal: controller.signal,
    });
    if (!response.ok) {
      void recordIssue('logIce', undefined, 'warning', response.status);
      if (turnOnly && response.status === 401) throw new AppError('GATEWAY_TOKEN_INVALID', 'admission', 'Gateway login required.');
      if (turnOnly && response.status === 429) throw new AppError('RATE_LIMITED', 'admission', 'Too many requests.');
      if (turnOnly && (response.status === 408 || response.status >= 500)) throw iceRequestFailure(response.status === 408);
      return undefined;
    }
    const payload = await response.json() as { iceServers?: unknown } | null;
    if (!Array.isArray(payload?.iceServers) || payload.iceServers.length === 0) return undefined;
    const servers = payload.iceServers.filter(
      (entry): entry is RTCIceServer =>
        Boolean(entry && typeof entry === 'object' && typeof (entry as { urls?: unknown }).urls === 'string'),
    );
    if (scope && revision === scope.current && !abort.aborted && servers.length && servers.every(server =>
      typeof server.urls === 'string' && /^stuns?:/i.test(server.urls) && !server.username && !server.credential)) {
      stunCache.set(scope, { url: wsUrl, revision, expires: Date.now() + 60_000, servers });
    }
    return servers;
  } catch (error) {
    if (abort.aborted) return undefined;
    if (error instanceof AppError) throw error;
    void recordIssue('logIce', error, 'warning');
    if (turnOnly && !(error instanceof SyntaxError)) throw iceRequestFailure(controller.signal.aborted);
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
    abort.removeEventListener('abort', onAbort);
  }
}

function iceConfiguration(servers?: RTCIceServer[]): RTCConfiguration {
  return { iceServers: servers?.length ? servers : [{ urls: 'stun:stun.cloudflare.com:3478' }] };
}

function turnServers(servers: RTCIceServer[] | undefined) {
  return servers?.filter(({ urls, username, credential }) =>
    typeof urls === 'string' && /^turns?:[^\s,]+$/i.test(urls) &&
    typeof username === 'string' && username.trim() && typeof credential === 'string' && credential.trim());
}

export class RemoteSocket {
  onfileblock: import('../../shared/fileTransfer').FileBlockHandler | undefined = undefined;
  binaryType: BinaryType = 'arraybuffer';
  readyState: number = WebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  get receivePeak() { return this.session?.receivePeak; }
  get bufferedAmount() { return this.gateway?.bufferedAmount ?? this.session?.bufferedAmount ?? 0; }
  get answersPing(): boolean { return this.mode === 'gateway'; }
  private gateway: WebSocket | null = null;
  private mode: 'pending' | 'gateway' | 'trying' | 'native' | 'closed' = 'pending';
  private abort: AbortController | null = null;
  private session: ReturnType<typeof createNativeSession> | null = null;

  constructor(private url: string, readonly options: Readonly<RemoteSocketOptions> = {}) {
    // Let the caller provide the connection request without opening a gateway socket.
    queueMicrotask(() => {
      if (this.mode !== 'pending') return;
      this.readyState = WebSocket.OPEN;
      this.onopen?.(new Event('open'));
    });
  }

  private startNativeSession(
    conn: NativeConnection,
    message: Extract<ClientMessage, { type: 'connect' }>,
    createSession: typeof createNativeSession,
    selectCodecs: typeof import('../../shared/control.ts').selectCodecs,
  ): void {
    this.mode = 'native';
    this.session = createSession(
      conn,
      selectCodecs(message.codecs),
      value => this.onmessage?.(new MessageEvent('message', { data: value })),
      () => this.close(),
      message.codec,
      message.media,
      message.trueColor === true,
      this.onfileblock,
    );
    this.session.start();
  }

  private openGateway(connect: string): void {
    this.mode = 'gateway';
    this.readyState = WebSocket.CONNECTING;
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch {
      throw new AppError('GATEWAY_UNAVAILABLE', 'transport', 'Could not open the gateway connection.');
    }
    this.gateway = socket;
    socket.binaryType = this.binaryType;
    socket.onopen = () => {
      if (this.mode !== 'gateway' || socket !== this.gateway) return;
      this.readyState = WebSocket.OPEN;
      try {
        socket.send(connect);
      } catch {
        this.onerror?.(new Event('error'));
        this.close();
      }
    };
    socket.onmessage = event => { if (this.mode === 'gateway' && socket === this.gateway) this.onmessage?.(event); };
    socket.onerror = event => { if (this.mode === 'gateway' && socket === this.gateway) this.onerror?.(event); };
    socket.onclose = event => {
      if (this.mode !== 'gateway' || socket !== this.gateway) return;
      this.mode = 'closed';
      this.gateway = null;
      this.readyState = WebSocket.CLOSED;
      this.onclose?.(event);
    };
  }

  sendNativeFileCommand(command: FileTransferCommand): boolean {
    if (this.mode !== 'native' || !this.session) return false;
    this.session.send(command);
    return true;
  }

  send(data: string | Uint8Array<ArrayBuffer>): void {
    if (this.mode === 'gateway') {
      if (this.gateway?.readyState === WebSocket.OPEN) this.gateway.send(data);
      return;
    }
    if (this.mode === 'closed' || this.mode === 'trying') return;
    if (typeof data !== 'string') throw new Error('Binary file frame requires a gateway');
    let message: ClientMessage;
    try {
      message = JSON.parse(data);
      if (!message || typeof message.type !== 'string') throw new Error();
    } catch {
      const error = new AppError('INVALID_REQUEST', 'input', 'Invalid client message.');
      const pending = this.mode === 'pending';
      const reply = pending ? { type: 'status', state: 'error' } : { type: 'error', message: error.message };
      this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ ...reply, ...errorPayload(error) }) }));
      if (pending) this.close();
      return;
    }
    if (this.mode === 'native') { this.session?.send(message); return; }
    if (message.type !== 'connect') return;

    this.mode = 'trying';
    this.abort = new AbortController();
    const { signal } = this.abort;
    void this.connect(message, signal).catch(cause => {
      if (signal.aborted) return;
      this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
        type: 'status', state: 'error', ...errorPayload(cause, 'transport'),
      }) }));
      this.close();
    });
  }

  private async connect(request: Extract<ClientMessage, { type: 'connect' }>, signal: AbortSignal) {
    const direct = request.mode === 'id' && this.options.directWssUrl;
    const endpoints = direct ? parseDirectWssEndpoints(direct) : null;
    const message = parseConnectInput(request, !!endpoints);
    if (message?.mode !== 'id' || (direct && !endpoints)) {
      throw new AppError('INVALID_REQUEST', 'input', 'Invalid connection parameters.');
    }

    const turnOnly = this.options.webRtcMode === 'turn';
    const directOnly = this.options.webRtcMode === 'direct';
    const rtcOnly = isWebRtcOnly(this.options.webRtcMode);
    const transport = nativeTransport(message.peerId, message.forceRelay === true, this.options);
    if (rtcOnly && transport !== 'webrtc') {
      throw new AppError('WEBRTC_UNAVAILABLE', 'input', 'This mode requires WebRTC and a 6–16 digit device ID.');
    }
    if (!transport) return this.openGateway(JSON.stringify(message));

    const notifyApprovalPending = () => {
      if (!signal.aborted) {
        this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(FILE_APPROVAL_PENDING) }));
      }
    };
    const native = loadNativeSession();
    let conn: NativeConnection | undefined;
    if (transport === 'webrtc') {
      try {
        const preferTurn = !rtcOnly && this.options.preferTurn;
        const ice = turnOnly || (this.options.gatewayWebRtcEnabled && !(endpoints && this.options.gatewayTokenNeedsInput))
          ? fetchWebRtcIceServers(this.url, message.token, signal, turnOnly, this.options.gatewayAuthRevision)
          : undefined;
        const parallel = ice && !turnOnly && !preferTurn && typeof RTCPeerConnection.prototype.setConfiguration === 'function';
        const [dial, iceServers] = await Promise.all([
          loadRtcDial(!!endpoints),
          parallel ? undefined : ice,
          native,
        ]);
        if (signal.aborted) return;
        const relays = turnOnly || preferTurn ? turnServers(iceServers) : undefined;
        if (turnOnly && !relays?.length) {
          throw new AppError('TURN_UNAVAILABLE', 'signaling', 'No usable TURN configuration from the gateway.');
        }
        // When automatic selection requests an alternative to poor direct ICE,
        // use the configured gateway/WSS route if no TURN server is available.
        if (!preferTurn || relays?.length) {
          const configuration: RTCConfiguration = relays?.length
            ? { iceServers: relays, iceTransportPolicy: 'relay' }
            : iceConfiguration(iceServers);
          const pendingIce = parallel ? ice.then(iceConfiguration) : undefined;
          conn = await dial(endpoints?.idUrl ?? this.url, message, signal, pendingIce ? {} : configuration,
            notifyApprovalPending, { directOnly, pendingIce, preferFamily: rtcOnly || preferTurn ? undefined : this.options.preferFamily });
        }
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'WebRtcLoginError')) throw cause;
        const error = readErrorPayload(cause) ? cause : new AppError('WEBRTC_UNAVAILABLE', 'transport', 'WebRTC browser setup failed');
        if (rtcOnly || !mayFallbackFromWebRtc(error)) throw error;
        this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
          type: 'webrtcFallback', route: endpoints ? 'wss-relay' : undefined, ...errorPayload(error, 'transport'),
          reason: error instanceof Error ? error.message : 'WebRTC connection failed',
        }) }));
      }
    }

    if (!conn) {
      if (signal.aborted) return;
      // The gateway can still log in when the browser failed to load the native session chunk.
      if (!endpoints) return this.openGateway(JSON.stringify(message));
      const [{ connectDirectWssRelay }] = await Promise.all([import('./directWss/relay'), native]);
      if (signal.aborted) return;
      conn = await connectDirectWssRelay(endpoints, message, signal, notifyApprovalPending);
    }
    const [{ createNativeSession }, { selectCodecs }] = await native;
    // A successful login is final. Session startup errors must never initiate a second login.
    if (signal.aborted) { conn.stream.close(); return; }
    try {
      this.startNativeSession(conn, message, createNativeSession, selectCodecs);
    } catch (error) {
      conn.stream.close();
      throw error;
    }
  }

  close(): void {
    if (this.mode === 'closed') return;
    this.mode = 'closed';
    this.readyState = WebSocket.CLOSED;
    this.abort?.abort();
    this.session?.close();
    if (this.gateway) {
      const gateway = this.gateway;
      this.gateway = null;
      gateway.onopen = gateway.onmessage = gateway.onerror = gateway.onclose = null;
      gateway.close();
    }
    this.onclose?.(new CloseEvent('close', { code: 1000, wasClean: true }));
  }
}
