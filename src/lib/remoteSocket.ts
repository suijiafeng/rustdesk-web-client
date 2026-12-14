import { recordIssue } from './errorLog';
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
}

export function openSessionSocket(
  url: string, mode: ConnectionMode, forceRelay: boolean, options: RemoteSocketOptions,
): WebSocket | RemoteSocket {
  const gatewayRtc = options.gatewayWebRtcEnabled && options.preferWebRtc !== false && !forceRelay;
  if (mode === 'id' && (gatewayRtc || parseDirectWssEndpoints(options.directWssUrl))) {
    return new RemoteSocket(url, options);
  }
  return new WebSocket(url);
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
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token ?? '' }),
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
  binaryType: BinaryType = 'arraybuffer';
  readyState: number = WebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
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
    const message = JSON.parse(data) as ClientMessage;
    if (this.mode === 'native') { this.session?.send(message); return; }
    if (message.type !== 'connect') return;

    const directEndpoints = parseDirectWssEndpoints(this.options.directWssUrl);
    const preferWebRtc = this.options.preferWebRtc !== false;
    const canTryWebRtc =
      preferWebRtc &&
      message.mode === 'id' &&
      !message.forceRelay &&
      /^\d{6,16}$/.test(message.peerId ?? '') &&
      typeof RTCPeerConnection !== 'undefined' &&
      globalThis.isSecureContext;

    if (directEndpoints && message.mode === 'id' && /^\d{6,16}$/.test(message.peerId ?? '')) {
      this.mode = 'trying';
      this.abort = new AbortController();
      const abort = this.abort;
      const notifyApprovalPending = () => {
        if (!abort.signal.aborted) {
          this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(FILE_APPROVAL_PENDING) }));
        }
      };
      void (async () => {
        const [{ createNativeSession }, { selectCodecs }] = await Promise.all([
          import('./webrtc/session'),
          import('../../shared/control.ts'),
        ]);
        if (abort.signal.aborted) return;

        if (canTryWebRtc) {
          try {
            const [{ connectWebRtcDirectWss }, iceServers] = await Promise.all([
              import('./directWss/signaling'),
              this.options.gatewayWebRtcEnabled
                ? fetchWebRtcIceServers(this.url, message.token, abort.signal)
                : undefined,
            ]);
            if (abort.signal.aborted) return;
            const conn = await connectWebRtcDirectWss(
              directEndpoints.idUrl,
              message,
              abort.signal,
              iceServers,
              notifyApprovalPending,
            );
            if (abort.signal.aborted) { conn.stream.close(); return; }
            this.startNativeSession(conn, message, createNativeSession, selectCodecs);
            return;
          } catch (cause) {
            if (abort.signal.aborted || this.mode === 'closed') return;
            const error = readErrorPayload(cause) ? cause : new AppError('WEBRTC_UNAVAILABLE', 'transport', 'WebRTC browser setup failed');
            if ((error instanceof Error && error.name === 'WebRtcLoginError') || !mayFallbackFromWebRtc(error)) {
              throw error;
            }
            this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
              type: 'webrtcFallback', route: 'wss-relay', ...errorPayload(error, 'transport'),
              reason: error instanceof Error && error.message ? error.message : 'WebRTC connection failed',
            }) }));
          }
        }

        const { connectDirectWssRelay } = await import('./directWss/relay');
        if (abort.signal.aborted) return;
        const conn = await connectDirectWssRelay(directEndpoints, message, abort.signal, notifyApprovalPending);
        if (abort.signal.aborted) { conn.stream.close(); return; }
        this.startNativeSession(conn, message, createNativeSession, selectCodecs);
      })().catch(cause => {
        if (abort.signal.aborted || this.mode === 'closed') return;
        this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
          type: 'status', state: 'error', ...errorPayload(cause, 'transport'),
        }) }));
        this.close();
      });
      return;
    }

    if (canTryWebRtc) {
      this.mode = 'trying';
      this.abort = new AbortController();
      const abort = this.abort;
      void (async () => {
        const [{ connectWebRtc }, { createNativeSession }, { selectCodecs }, iceServers] = await Promise.all([
          import('./webrtc/connect'),
          import('./webrtc/session'),
          import('../../shared/control.ts'),
          fetchWebRtcIceServers(this.url, message.token, abort.signal),
        ]);
        if (abort.signal.aborted) return;
        const conn = await connectWebRtc(this.url, message, abort.signal, iceServers, () => {
          if (!abort.signal.aborted) this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(FILE_APPROVAL_PENDING) }));
        });
        if (abort.signal.aborted) { conn.stream.close(); return; }
        this.startNativeSession(conn, message, createNativeSession, selectCodecs);
      })().catch(cause => {
        if (abort.signal.aborted || this.mode === 'closed') return;
        const error = readErrorPayload(cause) ? cause : new AppError('WEBRTC_UNAVAILABLE', 'transport', 'WebRTC browser setup failed');
        if (error?.name === 'WebRtcLoginError' || !mayFallbackFromWebRtc(error) || this.mode === 'native') {
          this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
            type: 'status', state: 'error', ...errorPayload(error),
          }) }));
          this.close();
          return;
        }
        this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
          type: 'webrtcFallback', ...errorPayload(error, 'transport'),
          reason: error instanceof Error && error.message ? error.message : 'WebRTC connection failed',
        }) }));
        if (!abort.signal.aborted) this.openGateway(data);
      });
      return;
    }
    this.openGateway(data);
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
