import { Decompress } from 'fzstd';

const MAX_ZSTD_BLOCK_SIZE = 128 * 1024;
// Window_Descriptor for 128 KiB (2 ** (10 + 7) * (1 + 0 / 8)).
const WIDENED_WINDOW_DESCRIPTOR = 0x38;

function zstdWindowSize(descriptor: number): number {
  const base = 2 ** (10 + (descriptor >> 3));
  return base + (base / 8) * (descriptor & 7);
}

// RustDesk encodes a single zstd frame with its original size. Check that frame
// before decoding into a bounded buffer, including rejecting concatenated frames.
export function zstdFrameSize(data: Uint8Array, maxBytes: number): number | null {
  if (data.length < 6 || data[0] !== 0x28 || data[1] !== 0xb5 || data[2] !== 0x2f || data[3] !== 0xfd) return null;
  const flag = data[4];
  if (flag & 8) return null;
  const single = (flag >> 5) & 1;
  if (!single) {
    const windowSize = zstdWindowSize(data[5]);
    if (!Number.isSafeInteger(windowSize) || windowSize > maxBytes) return null;
  }
  const dict = flag & 3;
  const sizeFlag = flag >> 6;
  const sizeBytes = sizeFlag ? 2 ** sizeFlag : single;
  if (!sizeBytes) return null;
  let offset = 6 - single + (dict === 3 ? 4 : dict);
  if (offset + sizeBytes > data.length) return null;
  let size = sizeFlag === 1 ? 256 : 0;
  for (let i = 0; i < sizeBytes; i++) size += data[offset++] * 2 ** (8 * i);
  if (!Number.isSafeInteger(size) || size > maxBytes) return null;
  let last = false;
  let decodedFloor = 0;
  while (!last) {
    if (offset + 3 > data.length) return null;
    const header = data[offset] | data[offset + 1] << 8 | data[offset + 2] << 16;
    offset += 3;
    last = Boolean(header & 1);
    const type = (header >> 1) & 3;
    if (type === 3) return null;
    const blockSize = header >> 3;
    if (blockSize > MAX_ZSTD_BLOCK_SIZE) return null;
    if (type === 0 || type === 1) {
      decodedFloor += blockSize;
      if (decodedFloor > size) return null;
    }
    offset += type === 1 ? 1 : blockSize;
    if (offset > data.length) return null;
  }
  if (flag & 4) offset += 4;
  return offset === data.length ? size : null;
}

// fzstd caps each compressed block buffer to min(128 KiB, windowSize), where
// windowSize equals FCS for single-segment frames. Widen small windows to 128 KiB
// so an oversized block overflows past `size` instead of being silently clamped.
function widenZstdWindow(data: Uint8Array, size: number): Uint8Array {
  const flag = data[4];
  const single = (flag >> 5) & 1;
  if (single) {
    if (size >= MAX_ZSTD_BLOCK_SIZE) return data;
    const dict = flag & 3;
    const dictBytes = dict === 3 ? 4 : dict;
    const sizeFlag = flag >> 6;
    const sizeBytes = sizeFlag ? 2 ** sizeFlag : 1;
    const bodyOffset = 5 + dictBytes + sizeBytes;
    const widened = new Uint8Array(6 + dictBytes + (data.length - bodyOffset));
    widened.set(data.subarray(0, 4), 0);
    widened[4] = flag & 0x1f;
    widened[5] = WIDENED_WINDOW_DESCRIPTOR;
    if (dictBytes) widened.set(data.subarray(5, 5 + dictBytes), 6);
    widened.set(data.subarray(bodyOffset), 6 + dictBytes);
    return widened;
  }
  if (zstdWindowSize(data[5]) >= MAX_ZSTD_BLOCK_SIZE) return data;
  // Buffer.slice() aliases the caller's bytes on Node.
  const widened = new Uint8Array(data);
  widened[5] = WIDENED_WINDOW_DESCRIPTOR;
  return widened;
}

export function decompressZstdExact(data: Uint8Array, maxBytes: number): Uint8Array | null {
  const size = zstdFrameSize(data, maxBytes);
  if (size === null) return null;
  try {
    const out = new Uint8Array(size);
    let written = 0;
    const decompressor = new Decompress(chunk => {
      if (written + chunk.length > size) throw new Error('Zstd frame exceeded declared size');
      out.set(chunk, written);
      written += chunk.length;
    });
    decompressor.push(widenZstdWindow(data, size), true);
    return written === size ? out : null;
  } catch {
    return null;
  }
}
