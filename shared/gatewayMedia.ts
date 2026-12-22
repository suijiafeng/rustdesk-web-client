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
  private frameSeq = 0;

  fragmentVideo(frame: Uint8Array, isKey: boolean): Uint8Array[] {
    if (frame.byteLength === 0 || frame.byteLength > MAX_MEDIA_FRAME_BYTES) {
      throw new RangeError(`Video frame size ${frame.byteLength} exceeds media chunk limit`);
    }
    if (isKey) {
      this.epoch = (this.epoch + 1) & 0xffff;
    }
    const seq = (this.frameSeq + 1) >>> 0;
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
    this.frameSeq = 0;
  }
}

interface PendingFrame {
  epoch: number;
  seq: number;
  isKey: boolean;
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
 */
export class GatewayMediaReassembler {
  private activeEpoch: number | null = null;
  private lastDeliveredSeq: number | null = null;
  private awaitingKeyframe = false;
  private readonly pending = new Map<number, PendingFrame>();
  droppedStaleChunks = 0;
  droppedIncompleteFrames = 0;

  push(chunk: Uint8Array): ReassembledVideoFrame | null {
    if (chunk.byteLength <= MEDIA_CHUNK_HEADER_LEN) return null;
    if (chunk[0] !== MAGIC_0 || chunk[1] !== MAGIC_1) return null;

    const view = new DataView(chunk.buffer, chunk.byteOffset, MEDIA_CHUNK_HEADER_LEN);
    const isKey = (chunk[2] & 0x01) !== 0;
    const epoch = view.getUint16(4, true);
    const seq = view.getUint32(6, true);
    const partIndex = view.getUint16(10, true);
    const partCount = view.getUint16(12, true);

    if (partCount === 0 || partCount > MAX_MEDIA_PARTS || partIndex >= partCount) return null;

    // Reject stale epochs or out-of-order frames immediately.
    if (this.activeEpoch !== null) {
      if (isEpochNewer(this.activeEpoch, epoch)) {
        this.droppedStaleChunks++;
        return null;
      }
      if (!isKey && epoch === this.activeEpoch) {
        if (this.awaitingKeyframe) {
          this.droppedStaleChunks++;
          return null;
        }
        if (this.lastDeliveredSeq !== null && !isSeqNewer(seq, this.lastDeliveredSeq)) {
          this.droppedStaleChunks++;
          return null;
        }
      }
      if (!isKey && isEpochNewer(epoch, this.activeEpoch)) {
        // A delta from a newer GOP arrived before its keyframe on the reliable channel.
        // Drop it instead of feeding a reference-less delta into WebCodecs.
        this.droppedStaleChunks++;
        return null;
      }
    } else if (!isKey) {
      // Never emit a delta before the first keyframe establishes an epoch.
      this.droppedStaleChunks++;
      return null;
    }

    const payload = chunk.subarray(MEDIA_CHUNK_HEADER_LEN);

    // Fast path: single-chunk frame (zero extra copy).
    if (partCount === 1) {
      return this.completeFrame(payload, isKey, epoch, seq);
    }

    let entry = this.pending.get(seq);
    if (!entry) {
      if (!isKey && this.pending.size >= MAX_INFLIGHT_DELTA_FRAMES) {
        this.evictOldestDelta();
      }
      entry = {
        epoch,
        seq,
        isKey,
        partCount,
        received: 0,
        totalBytes: 0,
        parts: new Array(partCount),
      };
      this.pending.set(seq, entry);
    } else if (entry.partCount !== partCount || entry.epoch !== epoch) {
      this.droppedStaleChunks++;
      return null;
    }

    if (!entry.parts[partIndex]) {
      // Copy slice so retaining the fragment does not pin the underlying transport buffer.
      entry.parts[partIndex] = payload.slice();
      entry.received++;
      entry.totalBytes += payload.byteLength;
    }

    if (entry.received < entry.partCount) return null;

    this.pending.delete(seq);
    const assembled = new Uint8Array(entry.totalBytes);
    let offset = 0;
    for (let i = 0; i < entry.partCount; i++) {
      const part = entry.parts[i]!;
      assembled.set(part, offset);
      offset += part.byteLength;
    }
    return this.completeFrame(assembled, isKey, epoch, seq);
  }

  private completeFrame(
    frame: Uint8Array,
    isKey: boolean,
    epoch: number,
    seq: number,
  ): ReassembledVideoFrame {
    let gapDetected = false;
    if (isKey) {
      this.activeEpoch = epoch;
      this.awaitingKeyframe = false;
      this.pruneOlderThan(seq);
    } else if (this.lastDeliveredSeq !== null) {
      const expectedSeq = (this.lastDeliveredSeq + 1) >>> 0;
      if (seq !== expectedSeq) {
        gapDetected = true;
        // Once a delta is lost in a GOP, subsequent deltas would corrupt the decoder
        // until the next keyframe arrives. Mark awaitingKeyframe and let the caller
        // request a keyframe refresh if desired.
        this.awaitingKeyframe = true;
        this.pruneOlderThan(seq);
        this.lastDeliveredSeq = seq;
        return { frame, isKey, epoch, seq, gapDetected };
      }
      this.pruneOlderThan(seq);
    }
    this.lastDeliveredSeq = seq;
    return { frame, isKey, epoch, seq, gapDetected };
  }

  private pruneOlderThan(seq: number): void {
    for (const [pendingSeq, entry] of this.pending) {
      if (!entry.isKey && !isSeqNewer(pendingSeq, seq)) {
        this.pending.delete(pendingSeq);
        this.droppedIncompleteFrames++;
      }
    }
  }

  private evictOldestDelta(): void {
    for (const [pendingSeq, entry] of this.pending) {
      if (!entry.isKey) {
        this.pending.delete(pendingSeq);
        this.droppedIncompleteFrames++;
        return;
      }
    }
  }

  reset(): void {
    this.activeEpoch = null;
    this.lastDeliveredSeq = null;
    this.awaitingKeyframe = false;
    this.pending.clear();
  }
}
