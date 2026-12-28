import { HEADER_LEN } from './transportLimits.ts';
import type { VideoPacket } from './video.ts';

export const VIDEO_QUEUE_LIMIT_BYTES = 1024 * 1024;
export const VIDEO_RESUME_BYTES = 256 * 1024;
export const AUDIO_QUEUE_LIMIT_BYTES = 1536 * 1024;
const REFRESH_INTERVAL_MS = 1000;
const RETRY_REFRESH_MS = 2000;
const MAX_REFRESH_ATTEMPTS = 5;
const OVERSIZED_KEY_GRACE_MS = 750;
export const MAX_HELD_KEY_BYTES = 4 * VIDEO_QUEUE_LIMIT_BYTES;
export const MAX_KEY_TAIL_BYTES = VIDEO_RESUME_BYTES;
const MAX_KEY_TAIL_FRAMES = 24;
const DRAIN_SAMPLE_MS = 250;
const QUEUE_BUDGET_MS = 500;
const GROWING_QUEUE_BUDGET_MS = 250;
const MIN_QUEUE_BYTES = 128 * 1024;
const KEY_SIZE_WINDOW_MS = 5000;

export class GatewayVideoBuffer {
  private waitingForKey = new Set<number>();
  private refreshPending = false;
  private lastRefreshAt = -Infinity;
  private refreshAttempts = 0;
  private refreshNotBefore = 0;
  private drainSample?: { start: number; queued: number; bytes: number; growing: boolean };
  private limitBytes = VIDEO_QUEUE_LIMIT_BYTES;
  private lastKey?: { display: number; bytes: number; at: number };
  private paused = false;
  private held?: { packet: VideoPacket; until: number; gap: boolean };
  private tail?: { packets: VideoPacket[]; bytes: number; until: number };
  private retryOnDrain = false;
  private capture = 0;
  private lastReport = { queuedBytes: 0, receiveQueuedBytes: 0, droppedFrames: 0, recovering: false };
  droppedFrames = 0;

  constructor(private readonly queue: 'send' | 'receive' = 'send') {}

  setCaptureActive(active: boolean) {
    this.paused = !active;
    if (!active) this.resetDisplay();
  }

  /** A monitor that is no longer captured cannot supply its missing keyframe. */
  resetDisplay() {
    this.capture++;
    this.held = undefined;
    this.tail = undefined;
    this.retryOnDrain = false;
    this.waitingForKey.clear();
    this.refreshPending = false;
    this.lastRefreshAt = -Infinity;
    this.refreshAttempts = 0;
    this.refreshNotBefore = 0;
    this.drainSample = undefined;
    this.limitBytes = VIDEO_QUEUE_LIMIT_BYTES;
    this.lastKey = undefined;
  }

  /** Frames queued for the previous transport cannot seed a new reference chain. */
  resetTransport(display: number) {
    this.resetDisplay();
    if (this.paused) return;
    this.waitingForKey.add(display);
    this.refreshPending = true;
  }

  canAcknowledge(queued: number): boolean {
    return !this.paused && !this.recovering && !this.tail && queued <= this.resumeBytes;
  }

  get generation(): number {
    return this.capture;
  }

  get resumeBytes(): number {
    return Math.min(VIDEO_RESUME_BYTES, this.limitBytes / 4);
  }

  get recovering(): boolean {
    return this.waitingForKey.size > 0;
  }

  get needsRefresh(): boolean {
    // A static host may send no more deltas to rearm the timer. The transport
    // owns retries for the whole gap, up to the shared refresh limit.
    return !!this.held || !!this.tail ||
      (this.recovering && (this.refreshAttempts < MAX_REFRESH_ATTEMPTS || this.retryOnDrain));
  }

  // Pongs and background updates share a baseline so even a queue seen only
  // by the last diagnostics ping gets a matching update when it drains.
  reportStats(queuedBytes: number, receiveQueuedBytes = queuedBytes) {
    const stats = { queuedBytes, droppedFrames: this.droppedFrames, recovering: this.recovering };
    this.lastReport = { ...stats, receiveQueuedBytes };
    // Native sessions also report outbound control traffic for diagnostics.
    // Only queued inbound data contributes to the video delay estimate.
    return receiveQueuedBytes === queuedBytes ? stats : this.lastReport;
  }

  reportChangedStats(queuedBytes: number, receiveQueuedBytes = queuedBytes) {
    const last = this.lastReport;
    if (last.queuedBytes === queuedBytes && last.receiveQueuedBytes === receiveQueuedBytes &&
        last.droppedFrames === this.droppedFrames &&
        last.recovering === this.recovering) return;
    return this.reportStats(queuedBytes, receiveQueuedBytes);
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
    let growing = false;
    if (sample && now >= sample.start && now - sample.start <= 1000) {
      const drained = this.queue === 'send' ? sample.bytes + sample.queued - queued : sample.bytes;
      // A large keyframe can briefly occupy most of the socket. Breaking
      // its delta chain during a drain would force another large keyframe.
      const draining = !this.recovering && queued < sample.queued;
      // Confirm pressure across two drain windows. Ignore small bursts
      // relative to throughput and never tighten while rebuilding a chain.
      growing = !this.recovering && queued - sample.queued >= Math.max(MIN_QUEUE_BYTES / 4, drained / 8);
      const budgetMs = growing && sample.growing ? GROWING_QUEUE_BUDGET_MS : QUEUE_BUDGET_MS;
      const budget = draining ? VIDEO_QUEUE_LIMIT_BYTES : drained * budgetMs / (now - sample.start);
      this.limitBytes = Math.max(MIN_QUEUE_BYTES, Math.min(VIDEO_QUEUE_LIMIT_BYTES, budget));
    } else if (!this.recovering) {
      this.limitBytes = VIDEO_QUEUE_LIMIT_BYTES;
    }
    this.drainSample = { start: now, queued, bytes: 0, growing };
  }

  private full(queued: number, bytes: number) {
    // Native readers have already removed this packet from queuedBytes.
    return this.queue === 'receive' ? queued >= VIDEO_QUEUE_LIMIT_BYTES
      : queued > 0 && queued + bytes > VIDEO_QUEUE_LIMIT_BYTES;
  }

  private discardTail() {
    this.droppedFrames += this.tail?.packets.length ?? 0;
    this.tail = undefined;
  }

  offer(packet: VideoPacket, queued: number, now = performance.now()): boolean {
    const bytes = HEADER_LEN + packet.data.byteLength;
    if (packet.key) {
      this.discardTail();
      if (this.held) {
        this.droppedFrames++;
        this.held = undefined;
      }
      // A single large key may use an empty socket. While waiting for the
      // last bytes to drain, retain only its payload, never a whole host batch.
      if (!this.paused && this.full(queued, bytes) &&
          bytes > VIDEO_QUEUE_LIMIT_BYTES / 2 && bytes <= MAX_HELD_KEY_BYTES) {
        this.waitingForKey.add(packet.display);
        this.refreshPending = true;
        this.held = { packet: { ...packet, data: new Uint8Array(packet.data) },
          until: now + OVERSIZED_KEY_GRACE_MS, gap: false };
        return false;
      }
    } else if (!this.paused) {
      // Keep a short, contiguous chain locally while the key drains. Never
      // extend the socket limit, the original deadline or a broken chain.
      const key = this.lastKey;
      const draining = !this.recovering && key?.display === packet.display &&
        key.bytes > VIDEO_QUEUE_LIMIT_BYTES / 2 && now - key.at < OVERSIZED_KEY_GRACE_MS &&
        this.full(queued, bytes);
      if (this.queue === 'send' && (this.tail || draining || (this.held && !this.held.gap))) {
        const tail = this.tail ??= { packets: [], bytes: 0, until: now + OVERSIZED_KEY_GRACE_MS };
        if (now < tail.until && tail.packets.length < MAX_KEY_TAIL_FRAMES &&
            tail.bytes + bytes <= MAX_KEY_TAIL_BYTES) {
          tail.packets.push({ ...packet, data: new Uint8Array(packet.data) });
          tail.bytes += bytes;
          return false;
        }
        this.discardTail();
        this.waitingForKey.add(packet.display);
      }
      if (this.held) this.held.gap = true;
    }
    return this.shouldForward(packet.display, packet.key, bytes, queued, now);
  }

  takeDrainedPacket(queued: number, now = performance.now()): VideoPacket | undefined {
    const held = this.held;
    if (!held) {
      const tail = this.tail;
      if (!tail) return;
      const packet = tail.packets[0];
      if (now >= tail.until) {
        this.discardTail();
        this.waitingForKey.add(packet.display);
        this.refreshPending = true;
        return;
      }
      const bytes = HEADER_LEN + packet.data.byteLength;
      if (this.full(queued, bytes)) return;
      tail.packets.shift();
      tail.bytes -= bytes;
      if (!tail.packets.length) this.tail = undefined;
      if (this.shouldForward(packet.display, false, bytes, queued, now)) return packet;
      this.discardTail();
      return;
    }
    if (now >= held.until) {
      this.held = undefined;
      this.discardTail();
      this.droppedFrames++;
      if (this.refreshAttempts === MAX_REFRESH_ATTEMPTS) this.retryOnDrain = true;
      return;
    }
    const bytes = HEADER_LEN + held.packet.data.byteLength;
    if (queued > this.resumeBytes || this.full(queued, bytes)) return;
    this.held = undefined;
    // The key itself can paint, but missing deltas after it still require a
    // new independent frame before the reference chain can resume.
    if (held.gap) {
      if (this.refreshAttempts === MAX_REFRESH_ATTEMPTS) this.retryOnDrain = true;
    } else if (!this.shouldForward(held.packet.display, true, bytes, queued, now)) return;
    return held.packet;
  }

  shouldForward(display: number, key: boolean, frameBytes: number, queuedBytes: number, now = performance.now()): boolean {
    if (this.paused) return false;
    this.observeQueue(queuedBytes, now);
    const waiting = this.waitingForKey.has(display);
    // Keep the hard cap even during warm-up. A mostly drained queue may
    // admit a large recovery frame, including a Retina keyframe.
    const full = this.full(queuedBytes, frameBytes);
    const backedUp = queuedBytes > this.resumeBytes;
    // Replacing a few deltas with a fresh full desktop can cost much more
    // than forwarding them. Allow up to half a recent key's size in deltas.
    const recent = this.lastKey;
    const allowance = !key && recent?.display === display && now - recent.at < KEY_SIZE_WINDOW_MS
      ? Math.min(recent.bytes, VIDEO_QUEUE_LIMIT_BYTES) / 2 : 0;
    const projected = this.queue === 'send' ? queuedBytes + frameBytes : queuedBytes;
    const overBudget = projected > Math.max(this.limitBytes, allowance);
    if (this.drainSample && this.queue === 'receive') this.drainSample.bytes += frameBytes;
    if (full || (backedUp && overBudget) || (waiting && (!key || backedUp))) {
      if (key && this.refreshAttempts === MAX_REFRESH_ATTEMPTS) this.retryOnDrain = true;
      // If the rejected key alone would take over two queue budgets,
      // let the client's bitrate reduction reach the encoder before retrying.
      // Further drops cannot move this deadline.
      if (key && !this.refreshNotBefore && this.limitBytes < VIDEO_QUEUE_LIMIT_BYTES &&
          frameBytes > 2 * this.limitBytes) {
        this.refreshNotBefore = now + OVERSIZED_KEY_GRACE_MS;
      }
      this.waitingForKey.add(display);
      this.refreshPending = true;
      this.droppedFrames++;
      return false;
    }
    if (key) this.lastKey = { display, bytes: frameBytes, at: now };
    if (waiting) {
      this.waitingForKey.delete(display);
      if (!this.recovering) {
        this.refreshPending = false;
        this.refreshNotBefore = 0;
      }
    }
    // An oversized key alone can immediately break the chain again. Only
    // replenish its retry budget once a dependent frame makes progress.
    if (!this.recovering && (key ? frameBytes <= VIDEO_QUEUE_LIMIT_BYTES : recent?.display === display)) {
      this.refreshAttempts = 0;
      this.retryOnDrain = false;
    }
    if (this.drainSample && this.queue === 'send') this.drainSample.bytes += frameBytes;
    return true;
  }

  private allowRefresh(queuedBytes: number, now: number, minInterval: number): boolean {
    // New deltas during a gap are not progress.
    const interval = this.retryOnDrain ? REFRESH_INTERVAL_MS : REFRESH_INTERVAL_MS * 2 ** Math.max(0, this.refreshAttempts - 1);
    if (this.paused || this.held || this.tail || (this.retryOnDrain ? queuedBytes > 0 : this.refreshAttempts >= MAX_REFRESH_ATTEMPTS) ||
        queuedBytes > this.resumeBytes ||
        now < this.refreshNotBefore || now - this.lastRefreshAt < Math.max(minInterval, interval)) return false;
    this.lastRefreshAt = now;
    this.retryOnDrain = false;
    this.refreshAttempts++;
    return true;
  }

  shouldForwardRefresh(queuedBytes: number, now = performance.now()): boolean {
    // While shedding video only the recovery timer can request the next key.
    if (this.recovering) return false;
    // A static desktop may never generate a delta. A completed large key
    // earns fresh retries once per response after a quiet, drained interval.
    const key = this.lastKey;
    if (key && key.bytes > VIDEO_QUEUE_LIMIT_BYTES && key.at >= this.lastRefreshAt &&
        now - key.at >= KEY_SIZE_WINDOW_MS && !this.tail && queuedBytes === 0) {
      this.refreshAttempts = 0;
      this.retryOnDrain = false;
    }
    return this.allowRefresh(queuedBytes, now, REFRESH_INTERVAL_MS);
  }

  shouldRequestRefresh(queuedBytes: number, now: number): boolean {
    if (!this.needsRefresh || !this.allowRefresh(queuedBytes, now,
      this.refreshPending ? REFRESH_INTERVAL_MS : RETRY_REFRESH_MS)) return false;
    this.refreshPending = false;
    this.refreshNotBefore = 0;
    return true;
  }
}
