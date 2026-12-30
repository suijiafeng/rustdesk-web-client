import dns from 'node:dns/promises';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import {
  BytesFrameDecoder,
  encodeBytesFrame,
  MAX_FRAME_LENGTH,
  MAX_QUEUED_FRAMES,
  MAX_RECEIVE_BYTES,
  MAX_SEND_QUEUE_BYTES,
  SEND_PRESSURE_BYTES,
} from '../shared/framing.ts';
import {
  deriveSplitKeys,
  detectNonRustDeskProtocol,
  KX_PARAMS_DOMAIN,
  KX_VERSION_LATEST,
  kxVersionFor,
  StreamCipher,
  type KxTranscript,
} from '../shared/streamCipher.ts';
import { targetAddressAllowed, targetHostAllowed, targetPortAllowed } from './security.ts';
import { getRuntimeConfig } from './config.ts';

export {
  BytesFrameDecoder,
  deriveSplitKeys,
  detectNonRustDeskProtocol,
  encodeBytesFrame,
  KX_PARAMS_DOMAIN,
  KX_VERSION_LATEST,
  kxVersionFor,
  MAX_FRAME_LENGTH,
  MAX_QUEUED_FRAMES,
  MAX_RECEIVE_BYTES,
  MAX_SEND_QUEUE_BYTES,
  SEND_PRESSURE_BYTES,
  StreamCipher,
  type KxTranscript,
};

const RECEIVE_HIGH_BYTES = MAX_FRAME_LENGTH;
const RECEIVE_LOW_BYTES = RECEIVE_HIGH_BYTES / 2;
const RECEIVE_HIGH_FRAMES = MAX_QUEUED_FRAMES / 2;
const RECEIVE_LOW_FRAMES = RECEIVE_HIGH_FRAMES / 2;
export const HAPPY_EYEBALLS_STAGGER_MS = 250;
const MAX_DIAL_TARGETS = 16;
const MAX_PARALLEL_DIALS = 4;

/**
 * The TCP socket and the KCP bridge carry the same RustDesk byte stream.
 */
export class EncryptedFramedStream {
  private readonly socket: Duplex;
  readonly remoteAddress?: string;
  readonly connectRttMs: number;
  private readonly decoder = new BytesFrameDecoder();
  private readonly queue: Buffer[] = [];
  private queuedBytes = 0;
  private receivePaused = false;
  private waiters: Array<{
    resolve: (frame: Buffer | null) => void;
    reject: (err: Error) => void;
  }> = [];
  private closed = false;
  private localClosed = false;
  private remoteEof = false;
  private fatalErr: Error | null = null;
  private closeErr: Error | null = null;
  private cipher: StreamCipher | null = null;
  private checkedInitialProtocol = false;

  constructor(socket: Duplex, connectRttMs = 0, peerAddress?: string) {
    this.socket = socket;
    this.connectRttMs = connectRttMs;
    if (socket instanceof net.Socket) socket.setNoDelay(true);
    this.remoteAddress = peerAddress ?? (socket instanceof net.Socket ? socket.remoteAddress : undefined);

    socket.on('data', (chunk: Buffer) => {
      if (this.closed) return;
      try {
        if (this.queuedBytes + this.decoder.pendingBytes + chunk.length > MAX_RECEIVE_BYTES) {
          throw new Error('RustDesk receive buffer limit exceeded');
        }
        if (!this.checkedInitialProtocol && !this.cipher && chunk.length > 0) {
          this.checkedInitialProtocol = true;
          const foreign = detectNonRustDeskProtocol(chunk);
          if (foreign === 'http') {
            this.fail(
              new Error(
                'Not a RustDesk server: received an HTTP response instead of RustDesk protocol data.',
              ),
            );
            return;
          }
          if (foreign === 'tls') {
            this.fail(
              new Error(
                'Not a RustDesk server: received a TLS/HTTPS response instead of RustDesk protocol data.',
              ),
            );
            return;
          }
          if (foreign === 'ssh') {
            this.fail(
              new Error(
                'Not a RustDesk server: target is an SSH service instead of RustDesk.',
              ),
            );
            return;
          }
        }
        this.decodeIncoming(chunk);
      } catch (err) {
        this.fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    socket.on('end', () => {
      if (!this.localClosed) this.remoteEof = true;
    });

    socket.on('error', (err) => {
      if (this.queue.length > 0) {
        if (!this.closeErr) this.closeErr = err;
        if (!this.localClosed) this.remoteEof = true;
        this.closed = true;
        if (!this.receivePaused) this.decoder.clear();
        this.socket.destroy();
        while (this.waiters.length > 0) {
          this.waiters.shift()!.reject(this.fatalErr ?? this.closeErr);
        }
        return;
      }
      this.fail(err);
    });

    socket.on('close', () => {
      if (!this.localClosed) this.remoteEof = true;
      this.closed = true;
      // Complete frames already queued remain readable after a remote FIN.
      // A partial frame can never be completed once the socket is closed.
      if (!this.receivePaused) this.decoder.clear();
      while (this.waiters.length > 0) {
        const waiter = this.waiters.shift()!;
        const err = this.fatalErr ?? this.closeErr;
        if (err) waiter.reject(err);
        else waiter.resolve(null);
      }
    });
  }

  static async connect(
    host: string,
    port: number,
    timeoutMs: number,
    { signal, peerConnection = false }: { signal?: AbortSignal; peerConnection?: boolean } = {},
  ): Promise<EncryptedFramedStream> {
    const config = getRuntimeConfig();
    const cleanHost = host.trim();
    if (!targetHostAllowed(cleanHost)) {
      throw new Error('That target address is not allowed.');
    }
    if (!targetPortAllowed(port, peerConnection, config)) {
      throw new Error('That target port is not allowed.');
    }

    signal?.throwIfAborted();
    const resolved = await resolveDialTargets(cleanHost, Math.min(timeoutMs, 5_000));
    signal?.throwIfAborted();
    const targets = resolved.filter(({ address }) => targetAddressAllowed(address, config.allowPrivateTargets));
    if (targets.length === 0) throw new Error('That target address is not allowed.');

    return await dialTargetsHappyEyeballs(
      targets,
      cleanHost,
      port,
      timeoutMs,
      signal,
    );
  }

  get isClosed(): boolean {
    return this.closed || this.socket.destroyed;
  }

  get remoteClosed(): boolean {
    return this.remoteEof || (!this.localClosed && (this.socket.readableEnded || this.socket.destroyed));
  }

  private fail(err: Error) {
    if (!this.fatalErr) this.fatalErr = err;
    this.closed = true;
    this.clearReceived();
    this.socket.destroy();
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
  }

  private clearReceived(): void {
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.decoder.clear();
    this.receivePaused = false;
  }

  private openFrame(frame: Buffer): Buffer {
    if (!this.cipher) return frame;
    const plain = this.cipher.open(frame);
    return Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength);
  }

  private decodeIncoming(chunk: Buffer): void {
    this.decoder.push(chunk, frame => {
      if (this.waiters.length) {
        // Keep the waiter registered until decryption succeeds, so fail() also
        // rejects it when a corrupted encrypted frame arrives.
        const decrypted = this.openFrame(frame);
        this.waiters.shift()!.resolve(decrypted);
      } else {
        if (this.queue.length >= MAX_QUEUED_FRAMES || this.queuedBytes + frame.length > MAX_RECEIVE_BYTES) {
          throw new Error('RustDesk receive queue limit exceeded');
        }
        this.queue.push(frame);
        this.queuedBytes += frame.length;
      }
      if (this.queue.length >= RECEIVE_HIGH_FRAMES || this.queuedBytes >= RECEIVE_HIGH_BYTES) {
        this.receivePaused = true;
        this.socket.pause();
        return false;
      }
      return true;
    });
  }

  private resumeReceiving(): void {
    if (!this.receivePaused || this.queue.length > RECEIVE_LOW_FRAMES || this.queuedBytes > RECEIVE_LOW_BYTES) return;
    this.receivePaused = false;
    this.decodeIncoming(Buffer.alloc(0));
    if (this.closed && !this.receivePaused) this.decoder.clear();
    if (!this.receivePaused && !this.closed) this.socket.resume();
  }

  isSecured(): boolean {
    return this.cipher !== null;
  }

  setNegotiatedKey(key: Uint8Array, isInitiator: boolean, transcript: KxTranscript): void {
    this.cipher = StreamCipher.fromNegotiated(key, isInitiator, transcript);
  }

  get sendQueueBytes(): number {
    return this.socket.writableLength;
  }

  sendRaw(payload: Uint8Array): Promise<void> {
    if (this.closed || this.socket.destroyed) {
      return Promise.reject(this.fatalErr ?? new Error('host closed the connection'));
    }
    if (this.socket.writableLength + payload.byteLength > MAX_SEND_QUEUE_BYTES) {
      const err = new Error('RustDesk send queue limit exceeded');
      this.fail(err);
      return Promise.reject(err);
    }
    const body = this.cipher ? this.cipher.seal(payload) : payload;
    const framed = encodeBytesFrame(body);
    return new Promise((resolve, reject) => {
      this.socket.write(framed, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  next(timeoutMs?: number): Promise<Buffer | null> {
    if (this.fatalErr) return Promise.reject(this.fatalErr);
    if (this.queue.length > 0) {
      const raw = this.queue.shift()!;
      this.queuedBytes -= raw.length;
      try {
        const decrypted = this.openFrame(raw);
        this.resumeReceiving();
        return Promise.resolve(decrypted);
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        this.fail(e);
        return Promise.reject(e);
      }
    }
    if (this.closeErr) return Promise.reject(this.closeErr);
    if (this.closed) {
      return Promise.resolve(null);
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve: (val: Buffer | null) => {
          if (timer) clearTimeout(timer);
          resolve(val);
        },
        reject: (err: Error) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      };
      const timer =
        timeoutMs && timeoutMs > 0
          ? setTimeout(() => {
              const idx = this.waiters.indexOf(entry);
              if (idx !== -1) this.waiters.splice(idx, 1);
              reject(new Error('timed out waiting for host response'));
            }, timeoutMs)
          : null;
      this.waiters.push(entry);
    });
  }

  close(): void {
    this.localClosed = true;
    this.closed = true;
    this.clearReceived();
    while (this.waiters.length) {
      const waiter = this.waiters.shift()!;
      if (this.fatalErr) waiter.reject(this.fatalErr);
      else waiter.resolve(null);
    }
    this.socket.destroy();
  }
}

export function formatNetError(err: unknown): string {
  if (err && typeof err === 'object' && 'errors' in err && Array.isArray((err as AggregateError).errors)) {
    const inner = (err as AggregateError).errors
      .map((item) => formatNetError(item))
      .filter(Boolean);
    if (inner.length > 0) {
      return inner[0];
    }
  }
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    if (err.message) return err.message;
    if (code) return code;
  }
  return String(err ?? 'unknown network error');
}

export async function resolveDialTargets(
  host: string,
  timeoutMs: number,
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const ipFamily = net.isIP(host);
  if (ipFamily === 4 || ipFamily === 6) {
    return [{ address: host, family: ipFamily }];
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const records = await Promise.race([
      dns.lookup(host, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error(`DNS lookup timed out for "${host}" (EAI_AGAIN)`) as NodeJS.ErrnoException;
          timeoutErr.code = 'EAI_AGAIN';
          reject(timeoutErr);
        }, Math.max(1_000, timeoutMs));
      }),
    ]);

    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`DNS lookup failed for "${host}" (ENOTFOUND)`);
    }

    // Prefer IPv4 records first, then IPv6, deduplicated to prevent dead IPv6 routes from breaking connections
    const seen = new Set<string>();
    const v4: Array<{ address: string; family: 4 | 6 }> = [];
    const v6: Array<{ address: string; family: 4 | 6 }> = [];
    for (const rec of records) {
      if (!rec.address || seen.has(rec.address)) continue;
      seen.add(rec.address);
      if (rec.family === 4) v4.push({ address: rec.address, family: 4 });
      else if (rec.family === 6) v6.push({ address: rec.address, family: 6 });
    }
    const ordered = [...v4, ...v6];
    if (ordered.length === 0) {
      throw new Error(`DNS lookup failed for "${host}" (ENOTFOUND)`);
    }
    return ordered;
  } catch (err) {
    const msg = formatNetError(err);
    if (msg.startsWith('DNS lookup')) {
      throw err instanceof Error ? err : new Error(msg);
    }
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? 'ENOTFOUND';
    throw new Error(`DNS lookup failed for "${host}" (${code})`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type DialTarget = { address: string; family: 4 | 6 };

/**
 * Staggered parallel TCP dialing (RFC 8305 Happy Eyeballs) so a blackholed
 * primary DNS record never blocks fallback to a reachable address.
 */
export function dialTargetsHappyEyeballs(
  addresses: readonly DialTarget[],
  displayHost: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
  dial: typeof dialSingleAddress = dialSingleAddress,
  staggerMs = HAPPY_EYEBALLS_STAGGER_MS,
): Promise<EncryptedFramedStream> {
  signal?.throwIfAborted();
  if (!addresses.length) return Promise.reject(new Error('No dial targets available'));
  if (addresses.length === 1) {
    return dial(addresses[0].address, addresses[0].family, displayHost, port, timeoutMs, signal);
  }
  // Apply the budget after access checks, preserving DNS order within each family.
  const v4: DialTarget[] = [];
  const v6: DialTarget[] = [];
  for (const target of addresses) {
    const family = target.family === 4 ? v4 : v6;
    if (family.length < MAX_DIAL_TARGETS) family.push(target);
  }
  const targets: DialTarget[] = [];
  for (let i = 0; targets.length < MAX_DIAL_TARGETS && (v4[i] || v6[i]); i++) {
    if (v4[i]) targets.push(v4[i]);
    if (v6[i] && targets.length < MAX_DIAL_TARGETS) targets.push(v6[i]);
  }

  return new Promise((resolve, reject) => {
    const controllers = new Set<AbortController>();
    const deadline = Date.now() + timeoutMs;
    let settled = false;
    let nextIndex = 0;
    let lastError: Error | null = null;
    let staggerTimer: ReturnType<typeof setTimeout> | null = null;

    const abortOthers = (winner?: AbortController) => {
      for (const controller of controllers) {
        if (controller !== winner) controller.abort();
      }
      controllers.clear();
    };

    const cleanup = () => {
      if (staggerTimer) {
        clearTimeout(staggerTimer);
        staggerTimer = null;
      }
      clearTimeout(deadlineTimer);
      signal?.removeEventListener('abort', onExternalAbort);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      abortOthers();
      reject(err);
    };

    const onExternalAbort = () => {
      fail(signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    const deadlineTimer = setTimeout(() => {
      fail(lastError ?? new Error(`timed out connecting to ${displayHost}:${port}`));
    }, timeoutMs);
    deadlineTimer.unref?.();

    const launchNext = () => {
      if (settled || nextIndex >= targets.length || controllers.size >= MAX_PARALLEL_DIALS) return;
      // Leave time for later addresses even when every active socket stalls.
      const waves = Math.ceil((targets.length - nextIndex) / MAX_PARALLEL_DIALS);
      const remaining = Math.max(50, Math.ceil((deadline - Date.now()) / waves));
      const target = targets[nextIndex++];
      const attemptAbort = new AbortController();
      controllers.add(attemptAbort);
      const attemptSignal = signal ? AbortSignal.any([signal, attemptAbort.signal]) : attemptAbort.signal;

      if (nextIndex < targets.length && controllers.size < MAX_PARALLEL_DIALS) {
        staggerTimer = setTimeout(() => {
          staggerTimer = null;
          launchNext();
        }, staggerMs);
        staggerTimer.unref?.();
      }

      void dial(target.address, target.family, displayHost, port, remaining, attemptSignal).then(
        (stream) => {
          if (settled) {
            stream.close();
            return;
          }
          settled = true;
          cleanup();
          abortOthers(attemptAbort);
          resolve(stream);
        },
        (err) => {
          controllers.delete(attemptAbort);
          if (settled) return;
          if (!attemptSignal.aborted) {
            lastError = err instanceof Error ? err : new Error(String(err));
          }
          if (nextIndex < targets.length) {
            if (staggerTimer) {
              clearTimeout(staggerTimer);
              staggerTimer = null;
            }
            launchNext();
          } else if (controllers.size === 0) {
            fail(lastError ?? new Error(`timed out connecting to ${displayHost}:${port}`));
          }
        },
      );
    };

    launchNext();
  });
}

function dialSingleAddress(
  address: string,
  family: 4 | 6,
  displayHost: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<EncryptedFramedStream> {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const socket = net.createConnection({ host: address, port, family, signal });
    let settled = false;

    const onError = (err: Error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(`failed to connect to ${displayHost}:${port}: ${formatNetError(err)}`));
      }
    };

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error(`timed out connecting to ${displayHost}:${port}`));
      }
    }, timeoutMs);

    socket.on('error', onError);

    socket.once('connect', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const stream = new EncryptedFramedStream(socket, Math.max(0, performance.now() - startedAt));
        // Remove dial error listener AFTER EncryptedFramedStream attaches its own error listener
        socket.off('error', onError);
        resolve(stream);
      }
    });
  });
}
