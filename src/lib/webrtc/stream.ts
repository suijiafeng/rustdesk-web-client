import { FILE_MAX_QUEUED_FRAMES, MAX_QUEUED_FRAMES } from '../../../shared/framing';
import { FragmentReader, FRAGMENT_PAYLOAD, MAX_MESSAGE_BYTES } from '../../../shared/webrtc';

export const SEND_HIGH_WATER_BYTES = 1024 * 1024;
export const SEND_LOW_WATER_BYTES = 256 * 1024;
const SEND_BACKPRESSURE_TIMEOUT_MS = 5_000;
const SEND_DRAIN_SAFETY_POLL_MS = 250;

export class DataChannelStream {
  readonly reader = new FragmentReader();
  private queue: Uint8Array[] = [];
  private queueBytes = 0;
  readonly receivePeak = { frames: 0, bytes: 0 };
  private waiter: { resolve: (value: Uint8Array | null) => void; reject: (error: Error) => void } | null = null;
  private drainWaiter: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private closed = false;
  private localClosed = false;
  private remoteEof = false;
  private error: Error | null = null;
  private closeError: Error | null = null;
  private sending = Promise.resolve();
  private pendingBytes = 0;

  trackFileProgress = false;

  constructor(private channel: RTCDataChannel) {
    channel.binaryType = 'arraybuffer';
    try {
      channel.bufferedAmountLowThreshold = SEND_LOW_WATER_BYTES;
    } catch {
      // Ignore minimal test doubles with read-only properties.
    }
    channel.onbufferedamountlow = () => this.wakeDrain();
    channel.onmessage = event => {
      if (this.closed || this.closeError) return;
      try {
        if (!(event.data instanceof ArrayBuffer)) throw new Error('Unexpected WebRTC data');
        const message = this.reader.push(new Uint8Array(event.data));
        if (!message) return;
        if (this.waiter) {
          const waiter = this.waiter;
          this.waiter = null;
          waiter.resolve(message);
        } else {
          this.queueBytes += message.length;
          const maxFrames = this.trackFileProgress ? FILE_MAX_QUEUED_FRAMES : MAX_QUEUED_FRAMES;
          if (this.queueBytes > MAX_MESSAGE_BYTES || this.queue.length >= maxFrames) throw new Error('WebRTC receive queue is full');
          this.queue.push(message);
          this.receivePeak.frames = Math.max(this.receivePeak.frames, this.queue.length);
          this.receivePeak.bytes = Math.max(this.receivePeak.bytes, this.queueBytes);
        }
      } catch (error) { this.fail(error); }
    };
    channel.onclose = () => this.handleRemoteClose();
    channel.onerror = () => this.handleRemoteClose(new Error('WebRTC data channel failed'));
  }

  get queuedBytes(): number {
    return this.queueBytes;
  }

  get queuedMessages(): number {
    return this.queue.length;
  }

  get sendQueueBytes(): number {
    return this.pendingBytes + this.channel.bufferedAmount;
  }

  fail(error: unknown): void {
    if (this.closed) return;
    this.error = error instanceof Error ? error : new Error(String(error));
    this.close();
  }

  get remoteClosed(): boolean {
    return this.remoteEof || this.closeError !== null ||
      (!this.localClosed && (this.channel.readyState === 'closing' || this.channel.readyState === 'closed'));
  }

  // A failed peer connection may never fire a DataChannel close event.
  // Let the existing reader consume complete frames, then surface the failure.
  drainAfterPeerFailure(error: Error, settled: boolean): boolean {
    if (this.remoteEof) return true;
    if (!this.queue.length) return false;
    if (settled) {
      this.handleRemoteClose(error);
      this.channel.close();
    } else {
      // A queued login refusal takes precedence over a late ICE failure.
      this.closeError ??= error;
    }
    return true;
  }

  private handleRemoteClose(error?: Error): void {
    if (this.closed) return;
    this.remoteEof = true;
    this.closed = true;
    if (error && !this.closeError) this.closeError = error;
    const waiter = this.waiter;
    this.waiter = null;
    const fatal = this.error ?? this.closeError;
    if (fatal) waiter?.reject(fatal);
    else waiter?.resolve(null);
    const drain = this.drainWaiter;
    this.drainWaiter = null;
    drain?.reject(fatal ?? new Error('WebRTC channel is closed'));
  }

  close(): void {
    this.localClosed = true;
    this.queue = [];
    this.queueBytes = 0;
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiter;
    this.waiter = null;
    if (this.error) waiter?.reject(this.error);
    else waiter?.resolve(null);
    const drain = this.drainWaiter;
    this.drainWaiter = null;
    drain?.reject(this.error ?? new Error('WebRTC channel is closed'));
    this.channel.close();
  }

  private wakeDrain(): void {
    const waiter = this.drainWaiter;
    if (!waiter) return;
    if (this.closed || this.channel.readyState !== 'open') {
      this.drainWaiter = null;
      waiter.reject(this.error ?? new Error('WebRTC channel is closed'));
      return;
    }
    if (this.channel.bufferedAmount <= SEND_HIGH_WATER_BYTES) {
      this.drainWaiter = null;
      waiter.resolve();
    }
  }

  private waitForSendDrain(timeoutMs = SEND_BACKPRESSURE_TIMEOUT_MS): Promise<void> {
    if (this.closed || this.channel.readyState !== 'open') {
      return Promise.reject(this.error ?? new Error('WebRTC channel is closed'));
    }
    if (this.channel.bufferedAmount <= SEND_HIGH_WATER_BYTES) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let buffered = this.channel.bufferedAmount;
      let deadline = Date.now() + timeoutMs;
      let timer: ReturnType<typeof setTimeout>;
      const waiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (error: Error) => { clearTimeout(timer); reject(error); },
      };
      const check = () => {
        if (this.drainWaiter !== waiter) return;
        this.wakeDrain();
        if (this.drainWaiter !== waiter) return;
        const now = Date.now();
        const current = this.channel.bufferedAmount;
        if (this.trackFileProgress && current < buffered) {
          buffered = current;
          deadline = now + timeoutMs;
        }
        if (now >= deadline) {
          this.drainWaiter = null;
          waiter.reject(new Error('WebRTC send timed out'));
          return;
        }
        timer = setTimeout(check, Math.min(SEND_DRAIN_SAFETY_POLL_MS, deadline - now));
      };
      this.drainWaiter = waiter;
      timer = setTimeout(check, Math.min(SEND_DRAIN_SAFETY_POLL_MS, timeoutMs));
    });
  }

  next(timeout = 0): Promise<Uint8Array | null> {
    if (this.error) return Promise.reject(this.error);
    if (this.queue.length) {
      const message = this.queue.shift()!;
      this.queueBytes -= message.length;
      return Promise.resolve(message);
    }
    if (this.closeError) return Promise.reject(this.closeError);
    if (this.closed) return Promise.resolve(null);
    if (this.waiter) return Promise.reject(new Error('Concurrent WebRTC readers'));
    return new Promise((resolve, reject) => {
      const timer = timeout ? setTimeout(() => {
        this.waiter = null;
        reject(new Error('WebRTC peer response timed out'));
      }, timeout) : undefined;
      this.waiter = {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      };
    });
  }

  sendRaw(payload: Uint8Array): Promise<void> {
    if (this.closed || this.pendingBytes + payload.length > 4 * 1024 * 1024) {
      return Promise.reject(new Error('WebRTC send queue is unavailable'));
    }
    this.pendingBytes += payload.length;
    const result = this.sending.then(async () => {
      for (let offset = 0; offset < Math.max(1, payload.length); offset += FRAGMENT_PAYLOAD) {
        if (this.channel.bufferedAmount > SEND_HIGH_WATER_BYTES) {
          await this.waitForSendDrain();
        }
        if (this.closed || this.channel.readyState !== 'open') throw new Error('WebRTC channel is closed');
        const part = payload.subarray(offset, offset + FRAGMENT_PAYLOAD);
        const fragment = new Uint8Array(part.length + 1);
        fragment[0] = offset + part.length < payload.length ? 1 : 0;
        fragment.set(part, 1);
        this.channel.send(fragment);
      }
    }).finally(() => { this.pendingBytes -= payload.length; });
    this.sending = result.catch(error => {
      if (!this.closed && !this.remoteClosed) this.fail(error);
    });
    return result;
  }
}
