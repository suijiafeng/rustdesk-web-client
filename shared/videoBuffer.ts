export const VIDEO_QUEUE_LIMIT_BYTES = 1024 * 1024;
export const VIDEO_RESUME_BYTES = 256 * 1024;
export const AUDIO_QUEUE_LIMIT_BYTES = 1536 * 1024;
const REFRESH_INTERVAL_MS = 1000;
const RETRY_REFRESH_MS = 2000;
const DRAIN_SAMPLE_MS = 250;
const QUEUE_BUDGET_MS = 500;
const MIN_QUEUE_BYTES = 128 * 1024;

export class GatewayVideoBuffer {
  private waitingForKey = new Set<number>();
  private refreshPending = false;
  private retryPending = false;
  private lastRefreshAt = -Infinity;
  private drainSample?: { start: number; queued: number; bytes: number };
  private limitBytes = VIDEO_QUEUE_LIMIT_BYTES;
  private paused = false;
  private lastReport = { queuedBytes: 0, droppedFrames: 0, recovering: false };
  droppedFrames = 0;

  constructor(private readonly queue: 'send' | 'receive' = 'send') {}

  setCaptureActive(active: boolean) {
    this.paused = !active;
    if (active) return;
    this.waitingForKey.clear();
    this.refreshPending = this.retryPending = false;
    this.drainSample = undefined;
    this.limitBytes = VIDEO_QUEUE_LIMIT_BYTES;
  }

  canAcknowledge(queued: number): boolean {
    return !this.paused && !this.recovering && queued <= this.resumeBytes;
  }

  get resumeBytes(): number {
    return Math.min(VIDEO_RESUME_BYTES, this.limitBytes / 4);
  }

  get recovering(): boolean {
    return this.waitingForKey.size > 0;
  }

  get needsRefresh(): boolean {
    return (this.refreshPending || this.retryPending) && this.recovering;
  }

  // Pongs and background updates share a baseline so even a queue seen only
  // by the last diagnostics ping gets a matching update when it drains.
  reportStats(queuedBytes: number) {
    this.lastReport = { queuedBytes, droppedFrames: this.droppedFrames, recovering: this.recovering };
    return this.lastReport;
  }

  reportChangedStats(queuedBytes: number) {
    const last = this.lastReport;
    if (last.queuedBytes === queuedBytes && last.droppedFrames === this.droppedFrames &&
        last.recovering === this.recovering) return;
    return this.reportStats(queuedBytes);
  }

  // Sample only a sustained backlog. On a gateway, bytes drained are the
  // writes plus the decrease in socket backlog. A direct client instead
  // measures how much video it has consumed from its receive queue.
  private observeQueue(queued: number, now: number) {
    if (queued <= MIN_QUEUE_BYTES / 4) {
      this.drainSample = undefined;
      this.limitBytes = VIDEO_QUEUE_LIMIT_BYTES;
      return;
    }
    const sample = this.drainSample;
    if (sample && now >= sample.start && now - sample.start < DRAIN_SAMPLE_MS) return;
    if (sample && now >= sample.start && now - sample.start <= 1000) {
      const drained = this.queue === 'send' ? sample.bytes + sample.queued - queued : sample.bytes;
      const budget = drained * QUEUE_BUDGET_MS / (now - sample.start);
      this.limitBytes = Math.max(MIN_QUEUE_BYTES, Math.min(VIDEO_QUEUE_LIMIT_BYTES, budget));
    } else if (!this.recovering) {
      this.limitBytes = VIDEO_QUEUE_LIMIT_BYTES;
    }
    this.drainSample = { start: now, queued, bytes: 0 };
  }

  shouldForward(display: number, key: boolean, frameBytes: number, queuedBytes: number, now = performance.now()): boolean {
    if (this.paused) return false;
    this.observeQueue(queuedBytes, now);
    const waiting = this.waitingForKey.has(display);
    // Keep the hard cap even during warm-up. A mostly drained queue may
    // admit a large recovery frame, including a Retina keyframe.
    const full = queuedBytes > 0 && queuedBytes + frameBytes > VIDEO_QUEUE_LIMIT_BYTES;
    const backedUp = queuedBytes > this.resumeBytes;
    if (this.drainSample && this.queue === 'receive') this.drainSample.bytes += frameBytes;
    if (full || (backedUp && queuedBytes + frameBytes > this.limitBytes) || (waiting && (!key || backedUp))) {
      this.waitingForKey.add(display);
      this.refreshPending = true;
      this.droppedFrames++;
      return false;
    }
    if (waiting) {
      this.waitingForKey.delete(display);
      if (!this.recovering) this.refreshPending = this.retryPending = false;
    }
    if (this.drainSample && this.queue === 'send') this.drainSample.bytes += frameBytes;
    return true;
  }

  shouldRequestRefresh(queuedBytes: number, now: number): boolean {
    if (!this.needsRefresh || queuedBytes > this.resumeBytes ||
        now - this.lastRefreshAt < (this.refreshPending ? REFRESH_INTERVAL_MS : RETRY_REFRESH_MS)) return false;
    // A static host may never send another delta to trigger recovery.
    // Retry once if the first request produced no usable keyframe.
    this.retryPending = this.refreshPending;
    this.refreshPending = false;
    this.lastRefreshAt = now;
    return true;
  }
}
