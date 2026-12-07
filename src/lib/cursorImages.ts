import { MAX_CURSOR_CACHE_BYTES, MAX_CURSOR_CACHE_ENTRIES, MAX_CURSOR_SIDE, type CursorMessage } from '../../shared/cursor';

export interface CursorImage { pixels: ImageData; hotX: number; hotY: number }

const MAX_CSS_CURSOR_SIDE = 128;
const cssCursorCache = new WeakMap<CursorImage, string | null>();

/**
 * Converts a decoded remote cursor bitmap into a hardware-rendered CSS cursor value.
 * Returns null if the bitmap exceeds browser CSS cursor limits or canvas encoding is unavailable.
 */
export function cursorImageToCss(image: CursorImage | null): string | null {
  if (!image) return null;
  if (cssCursorCache.has(image)) return cssCursorCache.get(image) ?? null;
  const { width, height } = image.pixels;
  if (width < 1 || height < 1 || width > MAX_CSS_CURSOR_SIDE || height > MAX_CSS_CURSOR_SIDE ||
      typeof document === 'undefined') {
    cssCursorCache.set(image, null);
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      cssCursorCache.set(image, null);
      return null;
    }
    ctx.putImageData(image.pixels, 0, 0);
    const dataUrl = canvas.toDataURL('image/png');
    const hotX = Math.min(width - 1, Math.max(0, Math.round(image.hotX)));
    const hotY = Math.min(height - 1, Math.max(0, Math.round(image.hotY)));
    const value = `url("${dataUrl}") ${hotX} ${hotY}, auto`;
    cssCursorCache.set(image, value);
    return value;
  } catch {
    cssCursorCache.set(image, null);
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
    const image = this.entries.get(id)?.image;
    if (image) return image;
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
