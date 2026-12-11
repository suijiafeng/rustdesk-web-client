import { recordIssue } from './errorLog';
import { FILE_APPROVAL_PENDING } from '../../shared/fileApproval';
import { AppError, errorPayload, mayFallbackFromWebRtc, readErrorPayload } from '../../shared/errors';
import type { ClientMessage } from '../../shared/control.ts';
import type { createNativeSession } from './webrtc/session';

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
  private mode: 'pending' | 'gateway' | 'trying' | 'webrtc' | 'closed' = 'pending';
  private abort: AbortController | null = null;
  private session: ReturnType<typeof createNativeSession> | null = null;

  constructor(private url: string) {
    // Let the caller provide the connection request without opening a gateway socket.
    queueMicrotask(() => {
      if (this.mode !== 'pending') return;
      this.readyState = WebSocket.OPEN;
      this.onopen?.(new Event('open'));
    });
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
    if (this.mode === 'webrtc') { this.session?.send(message); return; }
    if (message.type !== 'connect') return;
    if (message.mode === 'id' && !message.forceRelay && /^\d{6,16}$/.test(message.peerId ?? '') &&
        typeof RTCPeerConnection !== 'undefined' && globalThis.isSecureContext) {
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
        this.mode = 'webrtc';
        this.session = createNativeSession(conn, selectCodecs(message.codecs),
          value => this.onmessage?.(new MessageEvent('message', { data: value })), () => this.close(), message.codec, message.media, message.trueColor === true);
        this.session.start();
      })().catch(cause => {
        if (abort.signal.aborted || this.mode === 'closed') return;
        const error = readErrorPayload(cause) ? cause : new AppError('WEBRTC_UNAVAILABLE', 'transport', 'WebRTC browser setup failed');
        if (error?.name === 'WebRtcLoginError' || !mayFallbackFromWebRtc(error) || this.mode === 'webrtc') {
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
