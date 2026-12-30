// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

/**
 * Compact framing and GOP-aware reassembly protocol for Gateway WebRTC media
 * DataChannels (`video-key`, `video-delta`, `audio`).
 *
 * Wire layout (14-byte little-endian header + payload slice):
 *   [0..1]   magic 'GM' (0x47, 0x4d)
 *   [2]      flags: bit 0 = isKey
 *   [3]      reserved (0)
 *   [4..5]   epoch (uint16, incremented on every keyframe)
 *   [6..9]   frameSeq (uint32, monotonically increasing per session)
 *   [10..11] partIndex (uint16, 0..partCount-1)
 *   [12..13] partCount (uint16, 1..MAX_MEDIA_PARTS)
 */

const MAGIC_0 = 0x47; // 'G'
const MAGIC_1 = 0x4d; // 'M'
export const MEDIA_CHUNK_HEADER_LEN = 14;
/** Safe SCTP message payload limit across Chrome, Safari/iOS, Firefox, and libdatachannel. */
export const MEDIA_CHUNK_PAYLOAD_BYTES = 14 * 1024;
export const MAX_MEDIA_FRAME_BYTES = 16 * 1024 * 1024;
export const MAX_MEDIA_PARTS = Math.ceil(MAX_MEDIA_FRAME_BYTES / MEDIA_CHUNK_PAYLOAD_BYTES);

export const GATEWAY_MEDIA_CHANNELS = {
  videoKey: 'video-key',
  videoDelta: 'video-delta',
  audio: 'audio',
} as const;

export const VIDEO_DELTA_MAX_PACKET_LIFETIME_MS = 200;

/**
 * Splits a single RDV1 video frame into SCTP-safe chunks stamped with the
 * session's GOP epoch and monotonic frame sequence number.
 */
export class GatewayMediaFramer {
  private epoch = 0;
  private frameSeq: number | undefined;

  get lastSequence(): number | undefined {
    return this.frameSeq;
  }

  fragmentVideo(frame: Uint8Array, isKey: boolean): Uint8Array[] {
    if (frame.byteLength === 0 || frame.byteLength > MAX_MEDIA_FRAME_BYTES) {
      throw new RangeError(`Video frame size ${frame.byteLength} exceeds media chunk limit`);
    }
    if (isKey) {
      this.epoch = (this.epoch + 1) & 0xffff;
    }
    const seq = ((this.frameSeq ?? 0) + 1) >>> 0;
    this.frameSeq = seq;
    const partCount = Math.ceil(frame.byteLength / MEDIA_CHUNK_PAYLOAD_BYTES);
    const flags = isKey ? 0x01 : 0x00;
    const chunks: Uint8Array[] = new Array(partCount);

    for (let partIndex = 0; partIndex < partCount; partIndex++) {
      const start = partIndex * MEDIA_CHUNK_PAYLOAD_BYTES;
      const slice = frame.subarray(start, start + MEDIA_CHUNK_PAYLOAD_BYTES);
      const chunk = new Uint8Array(MEDIA_CHUNK_HEADER_LEN + slice.byteLength);
      const view = new DataView(chunk.buffer, chunk.byteOffset, MEDIA_CHUNK_HEADER_LEN);
      chunk[0] = MAGIC_0;
      chunk[1] = MAGIC_1;
      chunk[2] = flags;
      chunk[3] = 0;
      view.setUint16(4, this.epoch, true);
      view.setUint32(6, seq, true);
      view.setUint16(10, partIndex, true);
      view.setUint16(12, partCount, true);
      chunk.set(slice, MEDIA_CHUNK_HEADER_LEN);
      chunks[partIndex] = chunk;
    }
    return chunks;
  }

  reset(): void {
    this.epoch = 0;
    this.frameSeq = undefined;
  }
}

interface PendingFrame {
  epoch: number;
  seq: number;
  partCount: number;
  received: number;
  totalBytes: number;
  parts: Array<Uint8Array | undefined>;
}

export interface ReassembledVideoFrame {
  frame: Uint8Array;
  isKey: boolean;
  epoch: number;
  seq: number;
  /** True if a gap in delta sequence numbers was observed since the previous frame in this epoch. */
  gapDetected: boolean;
}

const MAX_INFLIGHT_DELTA_FRAMES = 4;
const MAX_EARLY_DELTAS = 4;

/** Signed 16-bit wrap-safe comparison: returns true if `a` is strictly newer than `b`. */
function isEpochNewer(a: number, b: number): boolean {
  const diff = (a - b) & 0xffff;
  return diff > 0 && diff < 0x8000;
}

/** Signed 32-bit wrap-safe comparison: returns true if `a` is strictly newer than `b`. */
function isSeqNewer(a: number, b: number): boolean {
  const diff = (a - b) >>> 0;
  return diff > 0 && diff < 0x80000000;
}

/**
 * Reassembles chunked RDV1 frames arriving across `video-key` (reliable) and
 * `video-delta` (partial-reliable) channels while rejecting stale epochs,
 * out-of-order deltas, and incomplete frames cleanly.
 *
 * Because `video-key` and `video-delta` are independent SCTP streams, a small
 * delta from the next GOP can legitimately arrive before the final chunk of its
 * multi-chunk keyframe. Up to `MAX_EARLY_DELTAS` complete deltas for the next
 * epoch are buffered and drained in order as soon as the keyframe lands.
 */
export class GatewayMediaReassembler {
  private activeEpoch: number | null = null;
  private lastDeliveredSeq: number | null = null;
  private latestSentSeq: number | null = null;
  private awaitingKeyframe = false;
  private readonly pending = new Map<number, PendingFrame>();
  // video-key is reliable and ordered, so at most one key can still finish.
  private pendingKey?: PendingFrame;
  private latestKeySeq: number | null = null;
  private readonly earlyDeltas = new Map<number, Array<{ frame: Uint8Array; seq: number }>>();
  droppedStaleChunks = 0;
  droppedIncompleteFrames = 0;

  // A WS pong can overtake media or arrive late. Never move the high-water mark back.
  observeSentSequence(seq: number): void {
    if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff) return;
    if (this.latestSentSeq === null || isSeqNewer(seq, this.latestSentSeq)) this.latestSentSeq = seq;
  }

  get missingVideo(): boolean {
    return !this.awaitingKeyframe && this.latestSentSeq !== null &&
      (this.lastDeliveredSeq === null || isSeqNewer(this.latestSentSeq, this.lastDeliveredSeq));
  }

  get hasPendingKey(): boolean {
    return this.pendingKey !== undefined;
  }

  discardPendingKey(): void {
    if (!this.pendingKey) return;
    this.earlyDeltas.delete(this.pendingKey.epoch);
    this.pendingKey = undefined;
    this.droppedIncompleteFrames++;
  }

  expireMissingVideo(): boolean {
    if (!this.missingVideo) return false;
    this.droppedIncompleteFrames += this.pending.size;
    this.pending.clear();
    if (!this.pendingKey) this.earlyDeltas.clear();
    this.awaitingKeyframe = true;
    return true;
  }

  // Pass the owned DataChannel buffer only when no caller can reuse it.
  push(chunk: Uint8Array, ownedBuffer?: ArrayBuffer): ReassembledVideoFrame[] {
    if (chunk.byteLength <= MEDIA_CHUNK_HEADER_LEN) return [];
    if (chunk[0] !== MAGIC_0 || chunk[1] !== MAGIC_1) return [];

    const view = new DataView(chunk.buffer, chunk.byteOffset, MEDIA_CHUNK_HEADER_LEN);
    const isKey = (chunk[2] & 0x01) !== 0;
    const epoch = view.getUint16(4, true);
    const seq = view.getUint32(6, true);
    const partIndex = view.getUint16(10, true);
    const partCount = view.getUint16(12, true);

    const payloadBytes = chunk.byteLength - MEDIA_CHUNK_HEADER_LEN;
    if (partCount === 0 || partCount > MAX_MEDIA_PARTS || partIndex >= partCount ||
        payloadBytes > MEDIA_CHUNK_PAYLOAD_BYTES ||
        partIndex * MEDIA_CHUNK_PAYLOAD_BYTES + payloadBytes > MAX_MEDIA_FRAME_BYTES) return [];

    const matchesPendingKey = Boolean(
      this.pendingKey &&
      epoch === this.pendingKey.epoch &&
      (this.activeEpoch === null || isEpochNewer(epoch, this.activeEpoch)),
    );
    const isEarlyDelta =
      !isKey &&
      (this.pendingKey
        ? matchesPendingKey
        : this.activeEpoch === null
          ? epoch === 1
          : ((epoch - this.activeEpoch) & 0xffff) === 1);

    // Reject stale epochs or out-of-order frames immediately.
    if (this.activeEpoch !== null) {
      if (isEpochNewer(this.activeEpoch, epoch)) {
        this.droppedStaleChunks++;
        return [];
      }
      if (!isKey && epoch === this.activeEpoch) {
        if (this.awaitingKeyframe) {
          this.droppedStaleChunks++;
          return [];
        }
        if (this.lastDeliveredSeq !== null && !isSeqNewer(seq, this.lastDeliveredSeq)) {
          this.droppedStaleChunks++;
          return [];
        }
      }
      if (!isKey && isEpochNewer(epoch, this.activeEpoch) && !isEarlyDelta) {
        this.droppedStaleChunks++;
        return [];
      }
    } else if (!isKey && !isEarlyDelta) {
      this.droppedStaleChunks++;
      return [];
    }

    if (isKey && this.pendingKey?.seq !== seq) {
      if (this.latestKeySeq !== null && !isSeqNewer(seq, this.latestKeySeq)) {
        this.droppedStaleChunks++;
        return [];
      }
      this.discardPendingKey();
      this.latestKeySeq = seq;
    }
    let entry = isKey ? this.pendingKey : this.pending.get(seq);
    if (entry && (entry.partCount !== partCount || entry.epoch !== epoch)) {
      this.droppedStaleChunks++;
      return [];
    }
    this.observeSentSequence(seq);
    const payload = chunk.subarray(MEDIA_CHUNK_HEADER_LEN);
    const owned = chunk.buffer === ownedBuffer && chunk.byteLength === ownedBuffer.byteLength;

    // Fast path: single-chunk frame.
    if (partCount === 1) {
      if (isEarlyDelta) {
        this.bufferEarlyDelta(epoch, seq, owned ? payload : new Uint8Array(payload));
        return [];
      }
      return this.completeFrame(payload, isKey, epoch, seq);
    }

    if (!entry) {
      if (!isKey && this.pending.size >= MAX_INFLIGHT_DELTA_FRAMES) {
        this.evictOldestDelta();
      }
      entry = {
        epoch,
        seq,
        partCount,
        received: 0,
        totalBytes: 0,
        parts: new Array(partCount),
      };
      if (isKey) this.pendingKey = entry;
      else this.pending.set(seq, entry);
    }

    if (!entry.parts[partIndex]) {
      // Borrowed views may alias a larger receive pool. Owned RTC chunks only need the final assembly copy.
      entry.parts[partIndex] = owned ? payload : new Uint8Array(payload);
      entry.received++;
      entry.totalBytes += payload.byteLength;
    }

    if (entry.received < entry.partCount) return [];

    if (isKey) this.pendingKey = undefined;
    else this.pending.delete(seq);
    const assembled = new Uint8Array(entry.totalBytes);
    let offset = 0;
    for (let i = 0; i < entry.partCount; i++) {
      const part = entry.parts[i]!;
      assembled.set(part, offset);
      offset += part.byteLength;
    }
    if (isEarlyDelta) {
      this.bufferEarlyDelta(epoch, seq, assembled);
      return [];
    }
    return this.completeFrame(assembled, isKey, epoch, seq);
  }

  private bufferEarlyDelta(epoch: number, seq: number, frame: Uint8Array): void {
    let bucket = this.earlyDeltas.get(epoch);
    if (!bucket) {
      for (const existingEpoch of this.earlyDeltas.keys()) {
        if (isEpochNewer(existingEpoch, epoch)) {
          this.droppedStaleChunks++;
          return;
        }
      }
      // Keep only the most recent upcoming epoch.
      this.earlyDeltas.clear();
      bucket = [];
      this.earlyDeltas.set(epoch, bucket);
    }
    if (bucket.some(item => item.seq === seq)) return;
    if (bucket.length >= MAX_EARLY_DELTAS) {
      this.droppedStaleChunks++;
      return;
    }
    bucket.push({ frame, seq });
  }

  private completeFrame(
    frame: Uint8Array,
    isKey: boolean,
    epoch: number,
    seq: number,
  ): ReassembledVideoFrame[] {
    if (isKey) {
      this.activeEpoch = epoch;
      this.awaitingKeyframe = false;
      this.pruneOlderThan(seq);
      this.lastDeliveredSeq = seq;
      const out: ReassembledVideoFrame[] = [{ frame, isKey: true, epoch, seq, gapDetected: false }];
      const early = this.earlyDeltas.get(epoch);
      this.earlyDeltas.clear();
      if (early?.length) {
        early.sort((a, b) => (isSeqNewer(a.seq, b.seq) ? 1 : -1));
        for (const item of early) {
          if (!isSeqNewer(item.seq, this.lastDeliveredSeq)) continue;
          const expected: number = (this.lastDeliveredSeq + 1) >>> 0;
          if (item.seq !== expected) {
            this.awaitingKeyframe = true;
            this.lastDeliveredSeq = item.seq;
            out.push({ frame: item.frame, isKey: false, epoch, seq: item.seq, gapDetected: true });
            break;
          }
          this.lastDeliveredSeq = item.seq;
          out.push({ frame: item.frame, isKey: false, epoch, seq: item.seq, gapDetected: false });
        }
      }
      return out;
    }

    if (this.lastDeliveredSeq !== null) {
      const expectedSeq = (this.lastDeliveredSeq + 1) >>> 0;
      if (seq !== expectedSeq) {
        this.awaitingKeyframe = true;
        this.pruneOlderThan(seq);
        this.lastDeliveredSeq = seq;
        return [{ frame, isKey: false, epoch, seq, gapDetected: true }];
      }
      this.pruneOlderThan(seq);
    }
    this.lastDeliveredSeq = seq;
    return [{ frame, isKey: false, epoch, seq, gapDetected: false }];
  }

  private pruneOlderThan(seq: number): void {
    for (const pendingSeq of this.pending.keys()) {
      if (!isSeqNewer(pendingSeq, seq)) {
        this.pending.delete(pendingSeq);
        this.droppedIncompleteFrames++;
      }
    }
  }

  private evictOldestDelta(): void {
    const oldest = this.pending.keys().next().value;
    if (oldest === undefined) return;
    this.pending.delete(oldest);
    this.droppedIncompleteFrames++;
  }

  reset(): void {
    this.pendingKey = undefined;
    this.latestKeySeq = null;
    this.activeEpoch = null;
    this.lastDeliveredSeq = null;
    this.latestSentSeq = null;
    this.awaitingKeyframe = false;
    this.pending.clear();
    this.earlyDeltas.clear();
  }
}
