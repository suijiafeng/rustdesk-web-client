import nacl from 'tweetnacl';
import { AppError } from '../../../shared/errors.ts';
import {
  FILE_MAX_QUEUED_FRAMES,
  MAX_FRAME_LENGTH,
  MAX_QUEUED_FRAMES,
  MAX_RECEIVE_BYTES,
  MAX_SEND_QUEUE_BYTES,
} from '../../../shared/framing.ts';
import { StreamCipher, type KxTranscript } from '../../../shared/streamCipher.ts';
import type { NativeMessageStream } from '../webrtc/session';

const SEND_HIGH_WATER_BYTES = 1024 * 1024;
const SEND_LOW_WATER_BYTES = 256 * 1024;
const SEND_STALL_MS = 5_000;
const DRAIN_POLL_MS = 50;

function socketClosed(event?: CloseEvent): AppError {
  // A policy violation or an application-specific close code may be a refusal.
  if (event && (event.code === 1008 || event.code >= 3000)) {
    return new AppError('UNKNOWN', 'admission', `Direct WebSocket refused (code ${event.code})`);
  }
  return new AppError('CONNECTION_CLOSED', 'transport', 'RustDesk WebSocket is closed');
}

interface PendingSend {
  wire: Uint8Array<ArrayBuffer>;
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * Framed binary WebSocket stream for RustDesk's official WebSocket listeners:
 * - hbbs:21118 (`/ws/id`): one WebSocket binary frame = one RendezvousMessage
 * - hbbr:21119 (`/ws/relay`): one WebSocket binary frame = one raw or NaCl-encrypted peer Message
 * (hbbr keeps the TCP peer leg BytesCodec-framed and strips/adds the prefix itself.)
 */
export class WsEncryptedStream implements NativeMessageStream {
  trackFileProgress = false;
  private queue: Uint8Array[] = [];
  private queueBytes = 0;
  readonly receivePeak = { frames: 0, bytes: 0 };
  private waiter: { resolve: (value: Uint8Array | null) => void; reject: (error: Error) => void } | null = null;
  private closed = false;
  private localClosed = false;
  private error: Error | null = null;
  private closeError: Error | null = null;
  private cipher: StreamCipher | null = null;
  private pendingSends: PendingSend[] = [];
  private pendingBytes = 0;
  private drainTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly ws: WebSocket) {
    ws.binaryType = 'arraybuffer';
    ws.onmessage = event => {
      if (this.closed) return;
      try {
        if (!(event.data instanceof ArrayBuffer)) {
          throw new Error('Unexpected non-binary WebSocket frame');
        }
        let payload: Uint8Array = new Uint8Array(event.data);
        if (payload.byteLength > MAX_FRAME_LENGTH) {
          throw new Error(`RustDesk WebSocket frame overflow: ${payload.byteLength}`);
        }
        if (this.cipher) {
          payload = this.cipher.open(payload);
        }
        if (this.waiter) {
          const waiter = this.waiter;
          this.waiter = null;
          waiter.resolve(payload);
        } else {
          const maxFrames = this.trackFileProgress ? FILE_MAX_QUEUED_FRAMES : MAX_QUEUED_FRAMES;
          if (this.queueBytes + payload.byteLength > MAX_RECEIVE_BYTES || this.queue.length >= maxFrames) {
            throw new Error('RustDesk WebSocket receive queue is full');
          }
          this.queueBytes += payload.byteLength;
          this.queue.push(payload);
          this.receivePeak.frames = Math.max(this.receivePeak.frames, this.queue.length);
          this.receivePeak.bytes = Math.max(this.receivePeak.bytes, this.queueBytes);
        }
      } catch (err) {
        this.fail(err);
      }
    };
    ws.onerror = () => this.handleRemoteClose(
      undefined,
      new AppError('CONNECTION_CLOSED', 'transport', 'RustDesk WebSocket connection error'),
    );
    ws.onclose = event => this.handleRemoteClose(event);
  }

  static connect(url: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<WsEncryptedStream> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Connection cancelled', 'AbortError'));
    }
    return new Promise<WsEncryptedStream>((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };

      const onAbort = () => {
        finish(() => {
          try { ws.close(); } catch { /* ignore */ }
          reject(new DOMException('Connection cancelled', 'AbortError'));
        });
      };

      const timer = setTimeout(() => {
        finish(() => {
          try { ws.close(); } catch { /* ignore */ }
          reject(new AppError('TIMEOUT', 'transport', 'Direct WebSocket connection timed out'));
        });
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, { once: true });

      ws.onopen = () => {
        finish(() => resolve(new WsEncryptedStream(ws)));
      };
      ws.onerror = () => {
        finish(() => {
          try { ws.close(); } catch { /* ignore */ }
          reject(new AppError('UNREACHABLE', 'transport', 'Direct WebSocket endpoint is unavailable'));
        });
      };
      ws.onclose = event => {
        finish(() => reject(socketClosed(event)));
      };
    });
  }

  get queuedBytes(): number {
    return this.queueBytes;
  }

  get sendQueueBytes(): number {
    return this.pendingBytes + (this.ws.bufferedAmount ?? 0);
  }

  setNegotiatedKey(key: Uint8Array, isInitiator: boolean, transcript: KxTranscript): void {
    this.cipher = StreamCipher.fromNegotiated(key, isInitiator, transcript);
  }

  fail(error: unknown): void {
    if (this.closed) return;
    this.error = error instanceof Error ? error : new Error(String(error));
    this.close();
  }

  get remoteClosed(): boolean {
    return this.closeError !== null || (!this.localClosed && (this.ws.readyState === WebSocket.CLOSING || this.ws.readyState === WebSocket.CLOSED));
  }

  private handleRemoteClose(event?: CloseEvent, error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error ?? socketClosed(event);
    clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    for (const send of this.pendingSends) send.reject(this.closeError);
    this.pendingSends = [];
    this.pendingBytes = 0;
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.reject(this.closeError);
  }

  close(): void {
    this.localClosed = true;
    this.queue = [];
    this.queueBytes = 0;
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    const error = this.error ?? this.closeError ?? socketClosed();
    for (const send of this.pendingSends) send.reject(error);
    this.pendingSends = [];
    this.pendingBytes = 0;
    const waiter = this.waiter;
    this.waiter = null;
    if (this.error) waiter?.reject(this.error);
    else waiter?.resolve(null);
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      try { this.ws.close(); } catch { /* ignore */ }
    }
  }

  next(timeout = 0): Promise<Uint8Array | null> {
    if (this.error) return Promise.reject(this.error);
    if (this.queue.length > 0) {
      const msg = this.queue.shift()!;
      this.queueBytes -= msg.byteLength;
      return Promise.resolve(msg);
    }
    if (this.closeError) return Promise.reject(this.closeError);
    if (this.closed) return Promise.resolve(null);
    if (this.waiter) return Promise.reject(new Error('Concurrent WebSocket readers'));
    return new Promise((resolve, reject) => {
      const timer = timeout > 0
        ? setTimeout(() => {
            this.waiter = null;
            reject(new AppError('TIMEOUT', 'transport', 'RustDesk WebSocket response timed out'));
          }, timeout)
        : undefined;
      this.waiter = {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: err => { clearTimeout(timer); reject(err); },
      };
    });
  }

  // Browser WebSockets have no drain event. Poll only while blocked and extend
  // the deadline on progress so a slow, working upload can finish.
  private waitForDrain(buffered: number, target: number): void {
    let deadline = Date.now() + SEND_STALL_MS;
    const check = () => {
      this.drainTimer = undefined;
      if (this.closed) return;
      if (this.ws.readyState !== WebSocket.OPEN) {
        this.handleRemoteClose();
        return;
      }
      const current = this.ws.bufferedAmount;
      if (current <= target) {
        this.flushSends();
        return;
      }
      const now = Date.now();
      if (current < buffered) {
        buffered = current;
        deadline = now + SEND_STALL_MS;
      }
      if (now >= deadline) {
        this.fail(new AppError('TIMEOUT', 'transport', 'RustDesk WebSocket send timed out'));
        return;
      }
      this.drainTimer = setTimeout(check, Math.min(DRAIN_POLL_MS, deadline - now));
    };
    this.drainTimer = setTimeout(check, DRAIN_POLL_MS);
  }

  private flushSends(): void {
    while (this.pendingSends.length) {
      const next = this.pendingSends[0];
      const buffered = this.ws.bufferedAmount ?? 0;
      const room = MAX_SEND_QUEUE_BYTES - next.wire.byteLength;
      if (buffered > SEND_HIGH_WATER_BYTES || buffered > room) {
        this.waitForDrain(buffered, Math.min(SEND_LOW_WATER_BYTES, room));
        return;
      }
      try {
        this.ws.send(next.wire);
      } catch {
        this.handleRemoteClose(undefined, new AppError('CONNECTION_CLOSED', 'transport', 'RustDesk WebSocket send failed'));
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          try { this.ws.close(); } catch { /* ignore */ }
        }
        return;
      }
      this.pendingSends.shift();
      this.pendingBytes -= next.wire.byteLength;
      // File transfers acknowledge a block when sendRaw resolves.
      next.resolve();
    }
  }

  sendRaw(payload: Uint8Array): Promise<void> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(this.error ?? this.closeError ?? socketClosed());
    }
    const wireBytes = payload.byteLength + (this.cipher ? nacl.secretbox.overheadLength : 0);
    if (this.pendingBytes + wireBytes > MAX_SEND_QUEUE_BYTES || this.pendingSends.length >= MAX_QUEUED_FRAMES) {
      this.fail(new Error('RustDesk WebSocket send queue is full'));
      return Promise.reject(this.error!);
    }
    try {
      // Seal exactly once, in call order, even if the channel is currently blocked.
      const sealed = this.cipher?.seal(payload);
      // The cipher owns its result. Snapshot unencrypted input while it awaits a drain.
      const wire = sealed?.buffer instanceof ArrayBuffer
        ? new Uint8Array(sealed.buffer, sealed.byteOffset, sealed.byteLength)
        : new Uint8Array(sealed ?? payload);
      return new Promise<void>((resolve, reject) => {
        this.pendingSends.push({ wire, resolve, reject });
        this.pendingBytes += wire.byteLength;
        if (this.drainTimer === undefined) this.flushSends();
      });
    } catch (err) {
      this.fail(err);
      return Promise.reject(this.error!);
    }
  }
}
