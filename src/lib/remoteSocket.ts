import { recordIssue } from './errorLog';
import { parseConnectInput } from '../../shared/connectMessage';
import { FILE_APPROVAL_PENDING } from '../../shared/fileApproval';
import { AppError, errorPayload, mayFallbackFromWebRtc, readErrorPayload } from '../../shared/errors';
import type { ClientMessage } from '../../shared/control.ts';
import type { ConnectionMode } from '../types';
import { parseDirectWssEndpoints } from './directWss/endpoints';
import type { createNativeSession, NativeConnection } from './webrtc/session';

export interface RemoteSocketOptions {
  /** Optional RustDesk reverse-proxy origin providing /ws/id and /ws/relay for browser E2EE. */
  directWssUrl?: string;
  /** Whether to try WebRTC before falling back to direct WSS relay or the gateway. Defaults to true. */
  preferWebRtc?: boolean;
  /** The same-origin gateway explicitly advertised WebRTC support. */
  gatewayWebRtcEnabled?: boolean;
  /** WSS can use local STUN defaults without asking for a gateway token. */
  gatewayTokenNeedsInput?: boolean;
}

export function openSessionSocket(
  url: string, mode: ConnectionMode, forceRelay: boolean, options: RemoteSocketOptions,
): WebSocket | RemoteSocket {
  if (mode !== 'id') return new WebSocket(url);
  const preferWebRtc = !forceRelay && options.preferWebRtc !== false;
  // An invalid explicit WSS address must be rejected locally, never treated as gateway mode.
  if (!options.directWssUrl?.trim() && !(options.gatewayWebRtcEnabled && preferWebRtc)) return new WebSocket(url);
  return new RemoteSocket(url, { ...options, preferWebRtc });
}

async function fetchWebRtcIceServers(
  wsUrl: string,
  token: string | undefined,
  abort: AbortSignal,
): Promise<RTCIceServer[] | undefined> {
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
    timer = setTimeout(() => controller.abort(), 1500);
    const response = await fetch(endpoint.toString(), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(token ? { token } : {}),
      signal: controller.signal,
    });
    if (!response.ok) {
      void recordIssue('logIce', undefined, 'warning', response.status);
      return undefined;
    }
    const payload = await response.json() as { iceServers?: unknown };
    if (!Array.isArray(payload.iceServers) || payload.iceServers.length === 0) return undefined;
    return payload.iceServers.filter(
      (entry): entry is RTCIceServer =>
        Boolean(entry && typeof entry === 'object' && typeof (entry as { urls?: unknown }).urls === 'string'),
    );
  } catch (error) {
    if (!abort.aborted) void recordIssue('logIce', error, 'warning');
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
    abort.removeEventListener('abort', onAbort);
  }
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
    const socket = new WebSocket(this.url);
    this.gateway = socket;
    socket.binaryType = this.binaryType;
    socket.onopen = () => {
      if (this.mode !== 'gateway' || socket !== this.gateway) return;
      this.readyState = WebSocket.OPEN;
      socket.send(connect);
    };
    socket.onmessage = event => { if (this.mode === 'gateway' && socket === this.gateway) this.onmessage?.(event); };
    socket.onerror = event => { if (this.mode === 'gateway' && socket === this.gateway) this.onerror?.(event); };
    socket.onclose = event => {
      if (this.mode !== 'gateway' || socket !== this.gateway) return;
      this.readyState = WebSocket.CLOSED;
      this.onclose?.(event);
    };
  }

  send(data: string): void {
    if (this.mode === 'gateway') {
      if (this.gateway?.readyState === WebSocket.OPEN) this.gateway.send(data);
      return;
    }
    if (this.mode === 'closed' || this.mode === 'trying') return;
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

    // The numeric ID restriction applies only to WebRTC. Custom IDs stay on the chosen relay.
    const tryRtc = (endpoints || this.options.gatewayWebRtcEnabled) &&
      this.options.preferWebRtc !== false && !message.forceRelay && /^\d{6,16}$/.test(message.peerId!) &&
      typeof RTCPeerConnection !== 'undefined' && globalThis.isSecureContext;
    if (!endpoints && !tryRtc) return this.openGateway(JSON.stringify(message));

    const notifyApprovalPending = () => {
      if (!signal.aborted) {
        this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(FILE_APPROVAL_PENDING) }));
      }
    };
    const [{ createNativeSession }, { selectCodecs }] = await Promise.all([
      import('./webrtc/session'), import('../../shared/control.ts'),
    ]);
    if (signal.aborted) return;
    let conn: NativeConnection | undefined;
    if (tryRtc) {
      try {
        const [dial, iceServers] = await Promise.all([
          endpoints
            ? import('./directWss/signaling').then(m => m.connectWebRtcDirectWss)
            : import('./webrtc/connect').then(m => m.connectWebRtc),
          this.options.gatewayWebRtcEnabled && !(endpoints && this.options.gatewayTokenNeedsInput)
            ? fetchWebRtcIceServers(this.url, message.token, signal) : undefined,
        ]);
        if (signal.aborted) return;
        conn = await dial(endpoints?.idUrl ?? this.url, message, signal, iceServers, notifyApprovalPending);
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'WebRtcLoginError')) throw cause;
        const error = readErrorPayload(cause) ? cause : new AppError('WEBRTC_UNAVAILABLE', 'transport', 'WebRTC browser setup failed');
        if (!mayFallbackFromWebRtc(error)) throw error;
        this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
          type: 'webrtcFallback', route: endpoints ? 'wss-relay' : undefined, ...errorPayload(error, 'transport'),
          reason: error instanceof Error ? error.message : 'WebRTC connection failed',
        }) }));
        if (signal.aborted) return;
      }
    }

    if (!conn) {
      if (!endpoints) return this.openGateway(JSON.stringify(message));
      const { connectDirectWssRelay } = await import('./directWss/relay');
      if (signal.aborted) return;
      conn = await connectDirectWssRelay(endpoints, message, signal, notifyApprovalPending);
    }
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
    this.gateway?.close();
    this.onclose?.(new CloseEvent('close', { code: 1000, wasClean: true }));
  }
}
