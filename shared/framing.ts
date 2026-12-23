import { Buffer } from 'buffer';

export const MAX_FRAME_LENGTH = 16 * 1024 * 1024;
export const MAX_RECEIVE_BYTES = MAX_FRAME_LENGTH * 2 + 8;
export const MAX_QUEUED_FRAMES = 256;
export const FILE_MAX_QUEUED_FRAMES = 1024;
export const MAX_SEND_QUEUE_BYTES = 4 * 1024 * 1024;
export { SEND_PRESSURE_BYTES } from './transportLimits.ts';
const MAX_BUFFERED_CHUNKS = 32_768;

/**
 * Encodes payload with hbb_common::BytesCodec 1..4 byte little-endian length prefix.
 * Low 2 bits store (header_len - 1), upper bits store payload byte length.
 */
export function encodeBytesFrame(data: Uint8Array): Buffer {
  const len = data.byteLength;
  if (len > MAX_FRAME_LENGTH) {
    throw new Error(`frame length ${len} exceeds MAX_FRAME_LENGTH`);
  }
  const headLen = len <= 0x3f ? 1 : len <= 0x3fff ? 2 : len <= 0x3fffff ? 3 : 4;
  const out = Buffer.allocUnsafe(headLen + len);
  if (headLen === 1) {
    out[0] = (len << 2) & 0xff;
  } else if (headLen === 2) {
    out.writeUInt16LE(((len << 2) | 0x1) & 0xffff, 0);
  } else if (headLen === 3) {
    const h = ((len << 2) | 0x2) >>> 0;
    out.writeUInt16LE(h & 0xffff, 0);
    out[2] = (h >>> 16) & 0xff;
  } else {
    out.writeUInt32LE(((len << 2) | 0x3) >>> 0, 0);
  }
  out.set(data, headLen);
  return out;
}

/**
 * Streaming decoder for hbb_common::BytesCodec frames.
 */
export class BytesFrameDecoder {
  private chunks: Array<Buffer | undefined> = [];
  private headIndex = 0;
  private headOffset = 0;
  private bufferedBytes = 0;

  get pendingBytes(): number { return this.bufferedBytes; }

  clear(): void {
    this.chunks = [];
    this.headIndex = this.headOffset = this.bufferedBytes = 0;
  }

  // Returning false from onFrame stops parsing this batch without discarding its
  // tail, so a slow consumer can backpressure even a batch of tiny frames.
  push(chunk: Uint8Array, onFrame?: (frame: Buffer) => boolean): Buffer[] {
    try {
      return this.decode(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength), onFrame);
    } catch (error) {
      this.clear();
      throw error;
    }
  }

  private decode(chunk: Buffer, onFrame?: (frame: Buffer) => boolean): Buffer[] {
    if (chunk.length > 0) {
      if (this.bufferedBytes + chunk.length > MAX_RECEIVE_BYTES ||
          this.chunks.length - this.headIndex >= MAX_BUFFERED_CHUNKS) {
        throw new Error('RustDesk receive buffer limit exceeded');
      }
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.length;
    }
    const frames: Buffer[] = [];
    while (this.bufferedBytes > 0) {
      const headLen = (this.chunks[this.headIndex]![this.headOffset] & 0x03) + 1;
      if (this.bufferedBytes < headLen) break;

      // A prefix spans at most four bytes, even when every byte arrived separately.
      let n = 0;
      let index = this.headIndex;
      let offset = this.headOffset;
      for (let i = 0; i < headLen; i++) {
        const part = this.chunks[index]!;
        n |= part[offset++] << (8 * i);
        if (offset === part.length) {
          index++;
          offset = 0;
        }
      }
      const payloadLen = n >>> 2;
      if (payloadLen > MAX_FRAME_LENGTH) {
        throw new Error(`frame overflow: ${payloadLen}`);
      }
      if (this.bufferedBytes < headLen + payloadLen) break;
      if (!onFrame && frames.length >= MAX_QUEUED_FRAMES) throw new Error('RustDesk frame batch limit exceeded');

      this.consume(headLen);
      const frame = Buffer.allocUnsafe(payloadLen);
      this.consume(payloadLen, frame);

      if (this.headIndex === this.chunks.length) {
        this.chunks = [];
        this.headIndex = 0;
      } else if (this.headIndex >= 1024 && this.headIndex * 2 >= this.chunks.length) {
        // Amortize queue compaction instead of moving the remaining chunks per frame.
        this.chunks = this.chunks.slice(this.headIndex);
        this.headIndex = 0;
      }
      if (onFrame) {
        if (!onFrame(frame)) break;
      } else frames.push(frame);
    }
    return frames;
  }

  private consume(length: number, target?: Buffer): void {
    let written = 0;
    while (written < length) {
      const part = this.chunks[this.headIndex]!;
      const take = Math.min(length - written, part.length - this.headOffset);
      if (target) part.copy(target, written, this.headOffset, this.headOffset + take);
      this.headOffset += take;
      written += take;
      if (this.headOffset === part.length) {
        // Drop the payload reference immediately; the sparse prefix holds no TCP buffers.
        this.chunks[this.headIndex++] = undefined;
        this.headOffset = 0;
      }
    }
    this.bufferedBytes -= length;
  }
}
