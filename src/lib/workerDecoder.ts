import { recordIssue } from './errorLog';
import { MAX_HELD_KEY_BYTES, MAX_KEY_TAIL_BYTES, VIDEO_QUEUE_LIMIT_BYTES } from '../../shared/videoBuffer';
import type { OnCaretBlink } from './caretBlink';
import { CARET_WATCH_MS, CaretWatch } from './caretWatch';
import type { Point } from './mapping';
import {
  applyHardwareFallbackEntry,
  checkKeyframeRefresh,
  createRefreshState,
  getHardwareFallbackSnapshot,
  getProbedDecoderPrefs,
  getProbedHardwarePrefs,
  MAX_DECODE_QUEUE_SIZE,
  RemoteDecoder,
  type CheckStallOptions,
  type DecoderMetrics,
  type RemoteDecoderCallbacks,
} from './decoder';
import type { VideoPacket } from './protocol';
import type { WorkerInMessage, WorkerReply } from './videoDecoderWorker';

export interface VideoDecoderController {
  /** Pass ownedBuffer only when the entire backing store can be detached. */
  push(packet: VideoPacket, canvas: HTMLCanvasElement | null, ownedBuffer?: ArrayBuffer): void;
  /** Primes the worker or main-thread surface while the connection is still dialing. */
  warmUp?(canvas: HTMLCanvasElement | null): void;
  handlePacketLoss?(): void;
  redraw(): void;
  checkStall(options?: CheckStallOptions): void;
  suspendWatchdog?(): void;
  watchCaret?(point: Point, onBlink: OnCaretBlink): () => void;
  getMetrics(): DecoderMetrics;
  close(preserveFrame?: boolean): void;
  dispose?(): void;
}

const WORKER_TIMEOUT_MS = 5000;
const EMPTY_METRICS: DecoderMetrics = {
  decodedCount: 0,
  renderedCount: 0,
  droppedCount: 0,
  backlogRecoveryCount: 0,
  decodeQueueSize: 0,
  inFlightFrames: 0,
  oldestFrameAgeMs: 0,
  decodeLatencyMs: 0,
  waitingForKey: true,
};

function canUseOffscreenWorker(canvas: HTMLCanvasElement): boolean {
  return (
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined' &&
    typeof canvas.transferControlToOffscreen === 'function'
  );
}

/**
 * Runs WebCodecs decoding and WebGL2/2D rendering inside a dedicated Web Worker
 * via OffscreenCanvas, keeping the main UI thread free for pointer/keyboard input.
 * Automatically falls back to an in-thread RemoteDecoder when Worker/OffscreenCanvas
 * is unavailable or if canvas ownership cannot be transferred.
 */
export class OffscreenRemoteDecoder implements VideoDecoderController {
  private worker: Worker | null = null;
  private readonly caret = new CaretWatch();
  private display?: number;
  private boundCanvas: HTMLCanvasElement | null = null;
  private fallback: RemoteDecoder | null = null;
  private fallbackWarmUp?: number;
  private initialRefresh = createRefreshState();
  private workerFailed = false;
  private generation = 0;
  private sent = 0;
  private pending: { bytes: number; time: number; key: boolean }[] = [];
  private pendingBytes = 0;
  // Keep the last slot on this side of the port so a newer key can replace it.
  private deferred: { packet: VideoPacket; time: number }[] = [];
  private flushScheduled = false;
  private resetting?: 'preserve' | 'clear';
  private waitingSince?: number;
  private skipped = 0;
  private gap = false;
  private polling = false;
  private metrics: DecoderMetrics = { ...EMPTY_METRICS };
  private readonly cb: RemoteDecoderCallbacks;
  private readonly preferWebGL: boolean;
  private readonly lowLatency: boolean;

  constructor(
    cb: RemoteDecoderCallbacks,
    options?: { preferWebGL?: boolean; disableWorker?: boolean; lowLatency?: boolean },
  ) {
    this.cb = cb;
    this.preferWebGL = options?.preferWebGL !== false;
    this.lowLatency = options?.lowLatency === true;
    if (options?.disableWorker) this.workerFailed = true;
  }

  getMetrics(): DecoderMetrics {
    if (this.fallback) return this.fallback.getMetrics();
    const oldest = this.pending[0] ?? this.deferred[0];
    return {
      ...this.metrics,
      inFlightFrames: this.metrics.inFlightFrames + this.pending.length + this.deferred.length,
      oldestFrameAgeMs: Math.max(this.metrics.oldestFrameAgeMs, oldest ? performance.now() - oldest.time : 0),
      droppedCount: this.metrics.droppedCount + this.skipped,
      waitingForKey: this.gap || this.metrics.waitingForKey,
    };
  }

  watchCaret(point: Point, onBlink: OnCaretBlink): () => void {
    if (this.fallback) return this.fallback.watchCaret(point, onBlink);
    const worker = this.worker;
    if (!worker) return () => {};
    const deadline = performance.now() + CARET_WATCH_MS;
    const id = this.caret.start(point, onBlink, deadline);
    try {
      worker.postMessage({ type: 'watchCaret', id, point,
        deadlineEpochMs: performance.timeOrigin + deadline } satisfies WorkerInMessage);
    } catch {
      this.caret.cancel(id);
    }
    return () => this.cancelWorkerCaret(id);
  }

  private cancelWorkerCaret(id?: number): void {
    if (!this.caret.cancel(id)) return;
    try {
      this.worker?.postMessage({ type: 'cancelCaret' } satisfies WorkerInMessage);
    } catch {
      // The worker may already have stopped. Its result is ignored locally.
    }
  }

  redraw(): void {
    if (this.fallback) {
      this.fallback.redraw();
      return;
    }
    if (this.worker) {
      this.worker.postMessage({ type: 'redraw' } satisfies WorkerInMessage);
    }
  }

  suspendWatchdog(): void {
    this.waitingSince = undefined;
  }

  checkStall(options?: CheckStallOptions): void {
    if (this.fallback) {
      this.fallback.checkStall(options);
      return;
    }
    if (this.worker) {
      // The worker cannot run its own stall detector if its event loop hangs.
      // An idle desktop alone is never evidence of a lost decoder.
      const busy = this.resetting || this.pending.length || this.deferred.length || this.metrics.inFlightFrames ||
        this.gap || options?.recovering || (options?.expectFrame && !this.metrics.renderedCount);
      if (!busy) this.suspendWatchdog();
      else {
        const now = performance.now();
        this.waitingSince ??= now;
        if (now - this.waitingSince >= WORKER_TIMEOUT_MS) {
          this.failWorker(this.worker, new Error('Video worker stopped responding'));
          return;
        }
      }
      if (this.polling || this.resetting) return;
      this.polling = true;
      try {
        this.worker.postMessage({ type: 'checkStall', ...options } satisfies WorkerInMessage);
      } catch (error) {
        this.failWorker(this.worker, error);
      }
    } else if (options?.expectFrame || options?.recovering) {
      // Poll before the first packet without allocating a Worker or transferring the canvas.
      const now = performance.now();
      this.initialRefresh.waitingSinceMs ??= now;
      if (!options.deferRefresh) checkKeyframeRefresh(this.initialRefresh, now, this.cb.onNeedRefresh);
    }
  }

  warmUp(canvas: HTMLCanvasElement | null): void {
    if (!canvas || canvas.dataset?.surfaceLost === 'true') return;
    if (!this.worker && !this.workerFailed) {
      this.tryStartWorker(canvas);
      if (this.worker) return; // The init message already primes the surface.
    }
    if (!this.worker) {
      // Context creation can block the main thread. Start dialing first and use
      // the next display tick to prepare browsers without OffscreenCanvas.
      if (canvas.dataset?.offscreenTransferred === 'true' || typeof requestAnimationFrame !== 'function') return;
      this.boundCanvas = canvas;
      this.fallbackWarmUp ??= requestAnimationFrame(() => {
        this.fallbackWarmUp = undefined;
        const surface = this.boundCanvas;
        if (surface && surface.dataset?.surfaceLost !== 'true' && surface.dataset?.offscreenTransferred !== 'true') {
          this.ensureFallback().warmUp(surface);
        }
      });
      return;
    }
    if (this.boundCanvas === canvas) {
      try {
        this.worker.postMessage({ type: 'warmUp' } satisfies WorkerInMessage);
      } catch (error) {
        this.failWorker(this.worker, error);
      }
    }
  }

  push(packet: VideoPacket, canvas: HTMLCanvasElement | null, ownedBuffer?: ArrayBuffer): void {
    if (canvas?.dataset?.surfaceLost === 'true') return;
    if (this.display !== undefined && this.display !== packet.display) this.close(true);
    if (this.fallback) {
      if (canvas) {
        this.boundCanvas = canvas;
        this.fallback.push(packet, canvas);
      } else {
        this.fallback.cancelCaret();
      }
      return;
    }
    if (this.display !== packet.display || canvas !== this.boundCanvas) {
      this.cancelWorkerCaret();
      this.display = packet.display;
    }
    if (!canvas) return;

    if (!this.worker && !this.workerFailed) {
      this.tryStartWorker(canvas);
      if (canvas.dataset?.surfaceLost === 'true') return;
    }

    if (this.worker && this.boundCanvas === canvas) {
      const worker = this.worker;
      const { data } = packet;
      try {
        // Port credit covers transferred bytes. Behind a large key, allow a
        // small local tail until its receipt, still subject to the frame cap.
        const heldBytes = !packet.key && this.deferred.length
          ? this.deferred.reduce((sum, frame) => sum + frame.packet.data.byteLength, 0) : 0;
        const overBudget = this.pendingBytes + heldBytes + data.byteLength > VIDEO_QUEUE_LIMIT_BYTES &&
          (this.pending.length > 0 || !packet.key);
        const full = this.pending.length + this.deferred.length >= MAX_DECODE_QUEUE_SIZE;
        // Transferred bytes cannot be recalled. Reserve at most one replacement
        // key locally and wait for port credit before transferring it.
        const replaceable = packet.key && data.byteLength <= MAX_HELD_KEY_BYTES;
        const keepTail = overBudget && !packet.key && this.canDeferDelta(heldBytes, data.byteLength);
        if ((overBudget && !replaceable && !keepTail) || (!packet.key && (this.gap || full || (this.resetting && !this.deferred.length)))) {
          this.skipped++;
          if (!this.gap && !this.deferred.length && !this.resetting) {
            worker.postMessage({ type: 'gap' } satisfies WorkerInMessage);
          }
          this.gap = true;
          return;
        }
        this.gap = false;
        const time = performance.now();
        const batchKey = replaceable && data.byteLength > VIDEO_QUEUE_LIMIT_BYTES / 2;
        if (this.resetting || this.deferred.length || overBudget || batchKey || this.pending.length >= MAX_DECODE_QUEUE_SIZE - 1) {
          if (packet.key) {
            this.skipped += this.deferred.length;
            this.deferred.length = 0;
          }
          // Borrowed subviews may be reused by the caller before the next receipt.
          const held = data.buffer === ownedBuffer ? packet : { ...packet, data: new Uint8Array(data) };
          this.deferred.push({ packet: held, time });
          // A host message may contain several large keys in the same task.
          // Let the last one replace the others before detaching any buffer.
          if (!this.resetting && !this.flushScheduled && this.pending.length < MAX_DECODE_QUEUE_SIZE - 1 && !overBudget) {
            this.flushScheduled = true;
            queueMicrotask(() => {
              this.flushScheduled = false;
              if (this.worker === worker && !this.resetting && this.deferred.length) this.flushDeferred(worker);
            });
          }
          return;
        }
        this.postPacket(worker, packet, time, ownedBuffer);
      } catch (error) {
        this.failWorker(worker, error);
      }
      return;
    }

    this.boundCanvas = canvas;
    this.ensureFallback().push(packet, canvas);
  }

  private canDeferDelta(heldBytes: number, bytes: number) {
    const first = this.deferred[0]?.packet;
    let keyBytes = first?.key ? first.data.byteLength : 0;
    for (let i = this.pending.length - 1; !keyBytes && i >= 0; i--) {
      if (this.pending[i].key) keyBytes = this.pending[i].bytes;
    }
    const tailBytes = first?.key ? heldBytes - keyBytes : heldBytes;
    return keyBytes > VIDEO_QUEUE_LIMIT_BYTES / 2 && keyBytes <= MAX_HELD_KEY_BYTES &&
      tailBytes + bytes <= MAX_KEY_TAIL_BYTES;
  }

  private flushDeferred(worker: Worker): void {
    try {
      while (this.deferred.length && this.pending.length < MAX_DECODE_QUEUE_SIZE - 1) {
        const { packet, time } = this.deferred[0];
        const deadline = packet.decodeOnlyUntilEpochMs ?? packet.paintByEpochMs;
        if (deadline !== undefined && performance.timeOrigin + performance.now() >= deadline) {
          // Every following delta depends on this packet. New keys replace
          // the entire deferred chain on admission.
          this.skipped += this.deferred.length;
          this.deferred.length = 0;
          this.gap = true;
          break;
        }
        if (this.pending.length && this.pendingBytes + packet.data.byteLength > VIDEO_QUEUE_LIMIT_BYTES) break;
        this.deferred.shift();
        this.postPacket(worker, packet, time, packet.data.buffer);
      }
      // Deltas skipped after the retained key cannot be decoded against it.
      if (this.gap && !this.deferred.length) worker.postMessage({ type: 'gap' } satisfies WorkerInMessage);
    } catch (error) {
      this.failWorker(worker, error);
    }
  }

  private postPacket(worker: Worker, packet: VideoPacket, time: number, ownedBuffer?: ArrayBufferLike): void {
    const { data } = packet;
    const buffer = data.buffer;
    this.pending.push({ bytes: data.byteLength, time, key: packet.key });
    this.pendingBytes += data.byteLength;
    this.sent++;
    // Structured cloning preserves the payload view's offset past the RDV1 header.
    if (buffer instanceof ArrayBuffer && (buffer === ownedBuffer || data.byteLength === buffer.byteLength)) {
      try {
        worker.postMessage({ type: 'push', packet } satisfies WorkerInMessage, [buffer]);
        return;
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'DataCloneError')) throw error;
      }
    }
    const copy = new Uint8Array(data);
    worker.postMessage({ type: 'push', packet: { ...packet, data: copy } } satisfies WorkerInMessage, [copy.buffer]);
  }

  handlePacketLoss(): void {
    if (this.fallback) {
      this.fallback.handlePacketLoss();
      return;
    }
    if (this.worker && !this.gap) {
      this.gap = true;
      try {
        this.worker.postMessage({ type: 'gap' } satisfies WorkerInMessage);
      } catch (error) {
        this.failWorker(this.worker, error);
      }
    }
  }

  close(preserveFrame = false): void {
    if (this.fallbackWarmUp !== undefined) {
      cancelAnimationFrame(this.fallbackWarmUp);
      this.fallbackWarmUp = undefined;
    }
    this.caret.cancel();
    this.display = undefined;
    this.deferred.length = 0;
    this.skipped = 0;
    this.gap = this.polling = false;
    this.initialRefresh = createRefreshState();
    this.metrics = { ...EMPTY_METRICS };
    if (this.fallback) {
      this.fallback.close(preserveFrame);
      return;
    }
    if (this.worker) {
      // A close message is queued behind older frames. Do not return their
      // credits or enqueue another reset until the worker confirms the close.
      if (this.resetting && (preserveFrame || this.resetting === 'clear')) return;
      this.resetting = preserveFrame ? 'preserve' : 'clear';
      this.generation++;
      try {
        this.worker.postMessage({ type: 'close', preserveFrame } satisfies WorkerInMessage);
      } catch (error) {
        this.failWorker(this.worker, error);
      }
    } else {
      this.pending = [];
      this.sent = this.pendingBytes = 0;
      this.resetting = undefined;
      this.suspendWatchdog();
    }
  }

  dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.close();
    this.boundCanvas = null;
  }

  private ensureFallback(): RemoteDecoder {
    if (!this.fallback) {
      this.fallback = new RemoteDecoder({
        ...this.cb,
        onSurfaceLost: (reason) => {
          if (this.boundCanvas) this.boundCanvas.dataset.surfaceLost = 'true';
          this.cb.onSurfaceLost?.(reason);
        },
      }, { preferWebGL: this.preferWebGL, lowLatency: this.lowLatency, initialRefresh: this.initialRefresh });
    }
    return this.fallback;
  }

  private failWorker(worker: Worker, error: unknown): void {
    if (this.worker !== worker) return;
    void recordIssue('logWorker', error);
    this.workerFailed = true;
    this.caret.cancel();
    this.worker = null;
    worker.terminate();
    this.close();
    if (this.boundCanvas) this.boundCanvas.dataset.surfaceLost = 'true';
    this.boundCanvas = null;
    this.cb.onSurfaceLost?.('worker');
  }

  private tryStartWorker(canvas: HTMLCanvasElement): void {
    if (!canUseOffscreenWorker(canvas)) {
      this.workerFailed = true;
      return;
    }
    let pending: Worker | undefined;
    try {
      const worker = new Worker(new URL('./videoDecoderWorker.ts', import.meta.url), {
        type: 'module',
      });
      pending = worker;
      const offscreen = canvas.transferControlToOffscreen();
      canvas.dataset.offscreenTransferred = 'true';
      this.worker = worker;
      this.boundCanvas = canvas;
      worker.onmessage = (event: MessageEvent<WorkerReply>) => {
        if (this.worker !== worker) return;
        const msg = event.data;
        if (msg.type === 'hardwareFallback') {
          applyHardwareFallbackEntry(msg.key, msg.entry);
          return;
        }
        if (msg.generation !== this.generation) return;
        this.suspendWatchdog();
        const reset = this.resetting;
        if (reset) {
          // The first reply of a new generation acknowledges the close.
          this.pending = [];
          this.sent = this.pendingBytes = 0;
          this.resetting = undefined;
        }
        // Piggyback the cumulative receipt count on existing replies, without
        // adding an acknowledgement message for every video packet.
        while (this.pending.length && this.sent - this.pending.length < msg.received) {
          this.pendingBytes -= this.pending.shift()!.bytes;
        }
        if (reset || (this.deferred.length && this.pending.length < MAX_DECODE_QUEUE_SIZE - 1)) {
          this.flushDeferred(worker);
          if (this.worker !== worker) return;
        }
        switch (msg.type) {
          case 'caretBlink':
            this.caret.blink(msg.id, msg.location);
            break;
          case 'output':
            this.metrics = msg.metrics;
            // The stats window uses the page's clock. Each worker has its own time origin.
            this.cb.onOutput(msg.width, msg.height, msg.renderedCount, msg.renderedAtEpochMs - performance.timeOrigin, msg.paintByEpochMs);
            break;
          case 'receipt':
          case 'metrics':
            if (msg.type === 'metrics') this.polling = false;
            this.metrics = msg.metrics;
            break;
          case 'error':
            this.cb.onError(msg.message);
            break;
          case 'needRefresh':
            if (!this.pending.some(frame => frame.key) && !this.deferred[0]?.packet.key) this.cb.onNeedRefresh();
            break;
          case 'surfaceLost':
            if (this.boundCanvas) this.boundCanvas.dataset.surfaceLost = 'true';
            this.cb.onSurfaceLost?.('surface');
            break;
        }
      };
      worker.onerror = (event) => this.failWorker(worker, event.error);
      worker.postMessage(
        {
          type: 'init',
          canvas: offscreen,
          preferWebGL: this.preferWebGL,
          lowLatency: this.lowLatency,
          initialRefresh: this.initialRefresh,
          timeOrigin: performance.timeOrigin,
          hardwarePrefs: getProbedHardwarePrefs(),
          decoderPrefs: getProbedDecoderPrefs(),
          hardwareBackoff: getHardwareFallbackSnapshot(),
        } satisfies WorkerInMessage,
        [offscreen],
      );
    } catch (error) {
      if (this.worker) {
        this.failWorker(this.worker, error);
        return;
      }
      pending?.terminate();
      void recordIssue('logWorker', error, 'warning');
      this.workerFailed = true;
    }
  }
}
