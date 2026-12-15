export const VIDEO_QUEUE_LIMIT_BYTES = 1024 * 1024;
export const VIDEO_RESUME_BYTES = 256 * 1024;
export const AUDIO_QUEUE_LIMIT_BYTES = 1536 * 1024;
const REFRESH_INTERVAL_MS = 1000;

export class GatewayVideoBuffer {
  private waitingForKey = new Set<number>();
  private refreshPending = false;
  private lastRefreshAt = -Infinity;
  private lastReport = { queuedBytes: 0, droppedFrames: 0, recovering: false };
  droppedFrames = 0;

  get recovering(): boolean {
    return this.waitingForKey.size > 0;
  }

  get needsRefresh(): boolean {
    return this.refreshPending && this.recovering;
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

  shouldForward(display: number, key: boolean, frameBytes: number, queuedBytes: number): boolean {
    const waiting = this.waitingForKey.has(display);
    // Allow one large frame when the queue is empty, including high-resolution keyframes.
    const full = queuedBytes > 0 && queuedBytes + frameBytes > VIDEO_QUEUE_LIMIT_BYTES;
    if (full || (waiting && (!key || queuedBytes > VIDEO_RESUME_BYTES))) {
      this.waitingForKey.add(display);
      this.refreshPending = true;
      this.droppedFrames++;
      return false;
    }
    if (waiting) {
      this.waitingForKey.delete(display);
      if (!this.recovering) this.refreshPending = false;
    }
    return true;
  }

  shouldRequestRefresh(queuedBytes: number, now: number): boolean {
    if (!this.needsRefresh || queuedBytes > VIDEO_RESUME_BYTES ||
        now - this.lastRefreshAt < REFRESH_INTERVAL_MS) return false;
    this.refreshPending = false;
    this.lastRefreshAt = now;
    return true;
  }
}
