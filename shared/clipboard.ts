import { Buffer } from 'buffer';
import { decompress } from 'fzstd';
import {
  MAX_CLIPBOARD_BYTES,
  MAX_CLIPBOARD_IMAGE_BYTES,
  MAX_CLIPBOARD_IMAGE_SIDE,
  MAX_CLIPBOARD_RGBA_BYTES,
} from './clipboardLimits.ts';
import { zstdFrameSize } from './compression.ts';
import { ClipboardFormatValues } from './protos.ts';

export {
  MAX_CLIPBOARD_BYTES,
  MAX_CLIPBOARD_IMAGE_BYTES,
  MAX_CLIPBOARD_IMAGE_SIDE,
  MAX_CLIPBOARD_RGBA_BYTES,
};

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_BASE64_IMAGE_CHARS = Math.ceil(MAX_CLIPBOARD_IMAGE_BYTES / 3) * 4 + 4;

export interface ClipboardData {
  format?: number;
  compress?: boolean;
  content?: Uint8Array;
  width?: number;
  height?: number;
}

export type ClipboardPayload =
  | { kind: 'text'; text: string }
  | { kind: 'image'; image: string; width: number; height: number };

export type DeflateFn = (data: Uint8Array) => Uint8Array;

let crcTable: Uint32Array | null = null;
function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  crcTable = table;
  return table;
}

function crc32(type: Uint8Array, data: Uint8Array): number {
  const table = getCrcTable();
  let c = 0xffffffff;
  for (let i = 0; i < type.length; i++) c = table[(c ^ type[i]) & 0xff] ^ (c >>> 8);
  for (let i = 0; i < data.length; i++) c = table[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(data: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < data.length; i++) {
    s1 = (s1 + data[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function zlibStore(raw: Uint8Array): Uint8Array {
  const maxBlock = 65535;
  const blockCount = Math.max(1, Math.ceil(raw.byteLength / maxBlock));
  const out = new Uint8Array(2 + raw.byteLength + blockCount * 5 + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let inPos = 0;
  let outPos = 2;
  for (let b = 0; b < blockCount; b++) {
    const len = Math.min(maxBlock, raw.byteLength - inPos);
    const isFinal = b === blockCount - 1 ? 1 : 0;
    out[outPos++] = isFinal;
    out[outPos++] = len & 0xff;
    out[outPos++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    out[outPos++] = nlen & 0xff;
    out[outPos++] = (nlen >>> 8) & 0xff;
    out.set(raw.subarray(inPos, inPos + len), outPos);
    inPos += len;
    outPos += len;
  }
  const checksum = adler32(raw);
  out[outPos++] = (checksum >>> 24) & 0xff;
  out[outPos++] = (checksum >>> 16) & 0xff;
  out[outPos++] = (checksum >>> 8) & 0xff;
  out[outPos++] = checksum & 0xff;
  return out;
}

function makePngChunk(typeStr: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  const type = chunk.subarray(4, 8);
  for (let i = 0; i < 4; i++) type[i] = typeStr.charCodeAt(i);
  chunk.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(type, data), false);
  return chunk;
}

export function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 33) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ihdrLen = view.getUint32(8, false);
  if (ihdrLen !== 13) return null;
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null;
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width < 1 || width > MAX_CLIPBOARD_IMAGE_SIDE || height < 1 || height > MAX_CLIPBOARD_IMAGE_SIDE) {
    return null;
  }
  return { width, height };
}

export function encodeRgbaToPng(
  rgba: Uint8Array,
  width: number,
  height: number,
  deflate?: DeflateFn,
): Uint8Array | null {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    width > MAX_CLIPBOARD_IMAGE_SIDE ||
    height < 1 ||
    height > MAX_CLIPBOARD_IMAGE_SIDE
  ) {
    return null;
  }
  const expected = width * height * 4;
  if (expected > MAX_CLIPBOARD_RGBA_BYTES || rgba.byteLength !== expected) return null;

  const rowBytes = width * 4;
  const raw = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (rowBytes + 1);
    raw[rowStart] = 0;
    raw.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), rowStart + 1);
  }

  let compressed: Uint8Array;
  try {
    compressed = deflate ? deflate(raw) : zlibStore(raw);
  } catch {
    return null;
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const ihdrChunk = makePngChunk('IHDR', ihdr);
  const idatChunk = makePngChunk('IDAT', compressed);
  const iendChunk = makePngChunk('IEND', new Uint8Array(0));
  const totalLen = PNG_SIGNATURE.byteLength + ihdrChunk.byteLength + idatChunk.byteLength + iendChunk.byteLength;
  if (totalLen > MAX_CLIPBOARD_IMAGE_BYTES) return null;

  const png = new Uint8Array(totalLen);
  let offset = 0;
  png.set(PNG_SIGNATURE, offset);
  offset += PNG_SIGNATURE.byteLength;
  png.set(ihdrChunk, offset);
  offset += ihdrChunk.byteLength;
  png.set(idatChunk, offset);
  offset += idatChunk.byteLength;
  png.set(iendChunk, offset);
  return png;
}

export function decodeClipboard(clip: ClipboardData | undefined): string | null {
  if (!clip?.content || Number(clip.format ?? 0) !== ClipboardFormatValues.Text || clip.content.byteLength > MAX_CLIPBOARD_BYTES) {
    return null;
  }
  try {
    let bytes = clip.content;
    if (clip.compress) {
      const size = zstdFrameSize(bytes, MAX_CLIPBOARD_BYTES);
      if (size === null) return null;
      bytes = decompress(bytes, new Uint8Array(size));
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function decodeClipboardPayload(
  clip: ClipboardData | undefined,
  deflate?: DeflateFn,
): ClipboardPayload | null {
  if (!clip?.content) return null;
  const format = Number(clip.format ?? ClipboardFormatValues.Text);

  if (format === ClipboardFormatValues.Text) {
    const text = decodeClipboard(clip);
    return text !== null ? { kind: 'text', text } : null;
  }

  if (format === ClipboardFormatValues.ImagePng) {
    if (clip.content.byteLength === 0 || clip.content.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) return null;
    try {
      let bytes = clip.content;
      if (clip.compress) {
        const size = zstdFrameSize(bytes, MAX_CLIPBOARD_IMAGE_BYTES);
        if (size === null || size === 0) return null;
        bytes = decompress(bytes, new Uint8Array(size));
      }
      if (bytes.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) return null;
      const dims = parsePngDimensions(bytes);
      if (!dims) return null;
      return {
        kind: 'image',
        image: Buffer.from(bytes).toString('base64'),
        width: dims.width,
        height: dims.height,
      };
    } catch {
      return null;
    }
  }

  if (format === ClipboardFormatValues.ImageRgba) {
    const width = Number(clip.width ?? 0);
    const height = Number(clip.height ?? 0);
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      width > MAX_CLIPBOARD_IMAGE_SIDE ||
      height < 1 ||
      height > MAX_CLIPBOARD_IMAGE_SIDE
    ) {
      return null;
    }
    const expectedBytes = width * height * 4;
    if (expectedBytes > MAX_CLIPBOARD_RGBA_BYTES) return null;
    if (clip.content.byteLength === 0 || clip.content.byteLength > MAX_CLIPBOARD_RGBA_BYTES) return null;
    try {
      let bytes = clip.content;
      if (clip.compress) {
        if (zstdFrameSize(bytes, expectedBytes) !== expectedBytes) return null;
        bytes = decompress(bytes, new Uint8Array(expectedBytes));
      }
      if (bytes.byteLength !== expectedBytes) return null;
      const png = encodeRgbaToPng(bytes, width, height, deflate);
      if (!png) return null;
      return {
        kind: 'image',
        image: Buffer.from(png).toString('base64'),
        width,
        height,
      };
    } catch {
      return null;
    }
  }

  return null;
}

export function selectClipboardPayload(
  clips: readonly ClipboardData[],
  deflate?: DeflateFn,
): ClipboardPayload | null {
  let emptyText: ClipboardPayload | null = null;
  let pngClip: ClipboardData | null = null;
  let rgbaClip: ClipboardData | null = null;

  for (const clip of clips) {
    const format = Number(clip.format ?? ClipboardFormatValues.Text);
    if (format === ClipboardFormatValues.Text) {
      const text = decodeClipboard(clip);
      if (text !== null) {
        if (text.length > 0) return { kind: 'text', text };
        if (!emptyText) emptyText = { kind: 'text', text };
      }
    } else if (format === ClipboardFormatValues.ImagePng) {
      if (!pngClip) pngClip = clip;
    } else if (format === ClipboardFormatValues.ImageRgba) {
      if (!rgbaClip) rgbaClip = clip;
    }
  }

  if (pngClip) {
    const decoded = decodeClipboardPayload(pngClip, deflate);
    if (decoded) return decoded;
  }
  if (rgbaClip) {
    const decoded = decodeClipboardPayload(rgbaClip, deflate);
    if (decoded) return decoded;
  }
  return emptyText;
}

export function decodeClipboardImageBase64(
  base64: string,
): { bytes: Buffer; width: number; height: number } | null {
  if (!base64 || base64.length > MAX_BASE64_IMAGE_CHARS) return null;
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) return null;
  const dims = parsePngDimensions(bytes);
  if (!dims) return null;
  return { bytes, width: dims.width, height: dims.height };
}
