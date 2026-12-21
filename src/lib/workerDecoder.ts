import { recordIssue } from './errorLog';
import { VIDEO_QUEUE_LIMIT_BYTES } from '../../shared/videoBuffer';
import type { OnCaretBlink } from './caretBlink';
import { CARET_WATCH_MS, CaretWatch } from './caretWatch';
import type { Point } from './mapping';
import {
  checkKeyframeRefresh,
  createRefreshState,
  getResolvedDecoderPrefs,
  getResolvedHardwarePrefs,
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
  redraw(): void;
  checkStall(options?: CheckStallOptions): void;
  watchCaret?(point: Point, onBlink: OnCaretBlink): () => void;
  getMetrics(): DecoderMetrics;
  close(preserveFrame?: boolean): void;
  dispose?(): void;
}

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
  private initialRefresh = createRefreshState();
  private workerFailed = false;
  private generation = 0;
  private sent = 0;
  private pending: { bytes: number; time: number }[] = [];
  private pendingBytes = 0;
  private skipped = 0;
  private gap = false;
  private polling = false;
  private metrics: DecoderMetrics = { ...EMPTY_METRICS };
  private readonly cb: RemoteDecoderCallbacks;
  private readonly preferWebGL: boolean;

  constructor(
    cb: RemoteDecoderCallbacks,
    options?: { preferWebGL?: boolean; disableWorker?: boolean },
  ) {
    this.cb = cb;
    this.preferWebGL = options?.preferWebGL !== false;
    if (options?.disableWorker) this.workerFailed = true;
  }

  getMetrics(): DecoderMetrics {
    if (this.fallback) return this.fallback.getMetrics();
    const oldest = this.pending[0];
    return {
      ...this.metrics,
      inFlightFrames: this.metrics.inFlightFrames + this.pending.length,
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

  checkStall(options?: CheckStallOptions): void {
    if (this.fallback) {
      this.fallback.checkStall(options);
      return;
    }
    if (this.worker) {
      if (this.polling) return;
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
      checkKeyframeRefresh(this.initialRefresh, now, this.cb.onNeedRefresh);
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
      const buffer = data.buffer;
      try {
        // WebCodecs cannot see messages still queued on the Worker port. Keep
        // that queue bounded too, admitting a single oversized key on an empty port.
        const full = this.pending.length >= MAX_DECODE_QUEUE_SIZE ||
          (this.pendingBytes + data.byteLength > VIDEO_QUEUE_LIMIT_BYTES && (this.pending.length > 0 || !packet.key));
        if (full || (this.gap && !packet.key)) {
          this.skipped++;
          if (!this.gap) {
            this.gap = true;
            worker.postMessage({ type: 'gap' } satisfies WorkerInMessage);
          }
          return;
        }
        this.gap = false;
        this.pending.push({ bytes: data.byteLength, time: performance.now() });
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
        // Other subviews, shared buffers and non-transferable stores need a private copy.
        const copy = new Uint8Array(data);
        worker.postMessage({ type: 'push', packet: { ...packet, data: copy } } satisfies WorkerInMessage, [copy.buffer]);
      } catch (error) {
        this.failWorker(worker, error);
      }
      return;
    }

    this.boundCanvas = canvas;
    this.ensureFallback().push(packet, canvas);
  }

  close(preserveFrame = false): void {
    this.caret.cancel();
    this.display = undefined;
    this.pending = [];
    this.sent = this.pendingBytes = this.skipped = 0;
    this.gap = this.polling = false;
    this.initialRefresh = createRefreshState();
    this.metrics = { ...EMPTY_METRICS };
    if (this.fallback) {
      this.fallback.close(preserveFrame);
      return;
    }
    if (this.worker) {
      // Reset codec state inside the worker while keeping the transferred OffscreenCanvas reusable across reconnects.
      this.generation++;
      this.worker.postMessage({ type: 'close', preserveFrame } satisfies WorkerInMessage);
    }
  }

  dispose(): void {
    this.close();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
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
      }, { preferWebGL: this.preferWebGL, initialRefresh: this.initialRefresh });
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
        if (msg.generation !== this.generation) return;
        // Piggyback the cumulative receipt count on existing replies, without
        // adding an acknowledgement message for every video packet.
        while (this.pending.length && this.sent - this.pending.length < msg.received) {
          this.pendingBytes -= this.pending.shift()!.bytes;
        }
        switch (msg.type) {
          case 'caretBlink':
            this.caret.blink(msg.id, msg.location);
            break;
          case 'output':
            this.metrics = msg.metrics;
            // The stats window uses the page's clock. Each worker has its own time origin.
            this.cb.onOutput(msg.width, msg.height, msg.renderedCount, msg.renderedAtEpochMs - performance.timeOrigin);
            break;
          case 'metrics':
            this.polling = false;
            this.metrics = msg.metrics;
            break;
          case 'error':
            this.cb.onError(msg.message);
            break;
          case 'needRefresh':
            this.cb.onNeedRefresh();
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
          initialRefresh: this.initialRefresh,
          timeOrigin: performance.timeOrigin,
          hardwarePrefs: getResolvedHardwarePrefs(),
          decoderPrefs: getResolvedDecoderPrefs(),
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
