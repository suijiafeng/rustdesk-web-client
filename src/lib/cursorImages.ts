import { MAX_CURSOR_CACHE_BYTES, MAX_CURSOR_CACHE_ENTRIES, MAX_CURSOR_SIDE } from '../../shared/transportLimits';
import type { CursorMessage } from '../../shared/cursor';

export interface CursorImage { pixels: ImageData; hotX: number; hotY: number }

const MAX_CSS_CURSOR_SIDE = 128;
const cssCursorCache = new WeakMap<CursorImage, Map<number, string | null>>();

/**
 * Nearest-neighbor RGBA scaler that preserves crisp 1px cursor outlines when enlarging cursors.
 */
export function scaleCursorImageData(
  pixels: { readonly width: number; readonly height: number; readonly data: Uint8ClampedArray },
  outWidth: number,
  outHeight: number,
): Uint8ClampedArray {
  const { width, height, data } = pixels;
  if (outWidth === width && outHeight === height) {
    return data;
  }
  const scaled = new Uint8ClampedArray(outWidth * outHeight * 4);
  for (let y = 0; y < outHeight; y++) {
    const srcY = Math.min(height - 1, Math.floor((y * height) / outHeight));
    for (let x = 0; x < outWidth; x++) {
      const srcX = Math.min(width - 1, Math.floor((x * width) / outWidth));
      const srcIdx = (srcY * width + srcX) * 4;
      const dstIdx = (y * outWidth + x) * 4;
      scaled[dstIdx] = data[srcIdx];
      scaled[dstIdx + 1] = data[srcIdx + 1];
      scaled[dstIdx + 2] = data[srcIdx + 2];
      scaled[dstIdx + 3] = data[srcIdx + 3];
    }
  }
  return scaled;
}

/**
 * Converts a decoded remote cursor bitmap into a hardware-rendered CSS cursor value.
 * Supports crisp integer/clamped scaling (e.g. 2x for `enlargeCursor`) up to browser CSS cursor limits.
 * Returns null if the source bitmap exceeds browser CSS cursor limits or canvas encoding is unavailable.
 */
export function cursorImageToCss(image: CursorImage | null, scale = 1): string | null {
  if (!image) return null;
  const requestedScale = Number.isFinite(scale) && scale > 1 ? Math.round(scale * 100) / 100 : 1;
  let perScale = cssCursorCache.get(image);
  if (perScale?.has(requestedScale)) return perScale.get(requestedScale) ?? null;
  if (!perScale) {
    perScale = new Map<number, string | null>();
    cssCursorCache.set(image, perScale);
  }
  const { width, height } = image.pixels;
  if (width < 1 || height < 1 || width > MAX_CSS_CURSOR_SIDE || height > MAX_CSS_CURSOR_SIDE ||
      typeof document === 'undefined') {
    perScale.set(requestedScale, null);
    return null;
  }
  const maxFitScale = MAX_CSS_CURSOR_SIDE / Math.max(width, height);
  const effectiveScale = requestedScale > 1 ? Math.max(1, Math.min(requestedScale, maxFitScale)) : 1;
  const outW = Math.min(MAX_CSS_CURSOR_SIDE, Math.max(1, Math.round(width * effectiveScale)));
  const outH = Math.min(MAX_CSS_CURSOR_SIDE, Math.max(1, Math.round(height * effectiveScale)));
  try {
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      perScale.set(requestedScale, null);
      return null;
    }
    const outPixels =
      outW === width && outH === height
        ? image.pixels
        : new ImageData(new Uint8ClampedArray(scaleCursorImageData(image.pixels, outW, outH)), outW, outH);
    ctx.putImageData(outPixels, 0, 0);
    const dataUrl = canvas.toDataURL('image/png');
    const hotX = Math.min(outW - 1, Math.max(0, Math.round(image.hotX * (outW / width))));
    const hotY = Math.min(outH - 1, Math.max(0, Math.round(image.hotY * (outH / height))));
    const value = `url("${dataUrl}") ${hotX} ${hotY}, auto`;
    perScale.set(requestedScale, value);
    return value;
  } catch {
    perScale.set(requestedScale, null);
    return null;
  }
}

/** One cache per socket. Budget by transmitted bitmap size to match the sender. */
export class CursorImages {
  private entries = new Map<string, { image: CursorImage; bytes: number }>();
  private pending = new Set<string>();
  private bytes = 0;

  constructor(private request: (id: string) => void) {}

  receive(message: Extract<CursorMessage, { type: 'cursorShape' }>): CursorImage | null {
    if (Array.isArray(message.evictedIds)) {
      for (const id of message.evictedIds.slice(0, MAX_CURSOR_CACHE_ENTRIES)) if (typeof id === 'string') this.remove(id);
    }
    const id = typeof message.id === 'string' && message.id.length <= 128 ? message.id : undefined;
    if (id !== undefined) { this.pending.delete(id); this.remove(id); }
    const shape = message.shape;
    if (!shape) return null;
    const { width, height, hotX, hotY, rgba } = shape;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
        width > MAX_CURSOR_SIDE || height > MAX_CURSOR_SIDE || typeof rgba !== 'string' ||
        rgba.length !== 4 * Math.ceil(width * height * 4 / 3)) return null;
    try {
      const binary = atob(rgba);
      if (binary.length !== width * height * 4 || !Number.isFinite(hotX) || !Number.isFinite(hotY)) return null;
      const pixels = new Uint8ClampedArray(binary.length);
      for (let i = 0; i < binary.length; i++) {
        pixels[i] = binary.charCodeAt(i);
      }
      const image = { pixels: new ImageData(pixels, width, height), hotX, hotY };
      if (id !== undefined) {
        for (const key of this.entries.keys()) {
          if (this.entries.size < MAX_CURSOR_CACHE_ENTRIES && this.bytes + rgba.length <= MAX_CURSOR_CACHE_BYTES) break;
          this.remove(key);
        }
        this.entries.set(id, { image, bytes: rgba.length });
        this.bytes += rgba.length;
      }
      return image;
    } catch { return null; }
  }

  select(id: string): CursorImage | null {
    if (typeof id !== 'string' || id.length > 128) return null;
    const hit = this.entries.get(id);
    if (hit) {
      this.entries.delete(id);
      this.entries.set(id, hit);
      return hit.image;
    }
    if (!this.pending.has(id)) {
      if (this.pending.size >= MAX_CURSOR_CACHE_ENTRIES) this.pending.delete(this.pending.values().next().value!);
      this.pending.add(id);
      this.request(id);
    }
    return null;
  }

  clear(): void { this.entries.clear(); this.pending.clear(); this.bytes = 0; }

  private remove(id: string): void {
    const entry = this.entries.get(id);
    if (entry) { this.bytes -= entry.bytes; this.entries.delete(id); }
  }
}
