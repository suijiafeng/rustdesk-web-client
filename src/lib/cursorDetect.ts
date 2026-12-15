export interface CursorShape {
  pixels: ImageData;
  hotX: number;
  hotY: number;
}

interface CursorInk {
  left: number;
  top: number;
  right: number;
  bottom: number;
  outline?: 'light' | 'dark';
}

// Cursor images are immutable. Scan once per bitmap, including cached cursor IDs.
const inkCache = new WeakMap<ImageData, CursorInk | null>();

export function cursorInk(pixels: ImageData): CursorInk | null {
  const cached = inkCache.get(pixels);
  if (cached !== undefined) return cached;
  const { width, height, data } = pixels;
  let left = width, top = height, right = 0, bottom = 0;
  let white = true, black = true;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (!data[i + 3]) continue;
      white &&= data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255;
      black &&= data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + 1);
      bottom = y + 1;
    }
  }
  const ink: CursorInk | null = right ? {
    left, top, right, bottom, outline: white ? 'dark' : black ? 'light' : undefined,
  } : null;
  inkCache.set(pixels, ink);
  return ink;
}

/** Keep a visible target when less than half the remote pointer fits on the stage. */
export function needsCursorMarker(
  shape: CursorShape,
  screen: { x: number; y: number },
  box: { w: number; h: number },
  scale: number,
): boolean {
  const bounds = cursorInk(shape.pixels);
  if (!bounds) return true;
  const left = screen.x + (bounds.left - shape.hotX) * scale;
  const top = screen.y + (bounds.top - shape.hotY) * scale;
  const width = (bounds.right - bounds.left) * scale;
  const height = (bounds.bottom - bounds.top) * scale;
  const visibleW = Math.max(0, Math.min(box.w, left + width) - Math.max(0, left));
  const visibleH = Math.max(0, Math.min(box.h, top + height) - Math.max(0, top));
  return visibleW * visibleH < width * height / 2;
}

/**
 * Detects whether a remote cursor bitmap looks like a vertical text I-beam cursor
 * (narrow middle stem with wider top/bottom caps and centered hotspot).
 */
export function isTextBeamCursor(cursorShape: CursorShape | null): boolean {
  if (!cursorShape) return false;
  const { pixels, hotX, hotY } = cursorShape;
  // Ignore transparent padding. An I-beam has narrow middle rows and wider caps.
  const widths: number[] = [];
  let left = pixels.width;
  let right = -1;

  for (let y = 0; y < pixels.height; y++) {
    let first = pixels.width;
    let last = -1;
    for (let x = 0; x < pixels.width; x++) {
      if (pixels.data[(y * pixels.width + x) * 4 + 3] < 96) continue;
      first = Math.min(first, x);
      last = x;
    }
    widths.push(Math.max(0, last - first + 1));
    left = Math.min(left, first);
    right = Math.max(right, last);
  }

  const top = widths.findIndex((w) => w > 0);
  if (top < 0) return false;

  let bottom = widths.length - 1;
  while (!widths[bottom]) bottom--;

  const height = bottom - top + 1;
  const width = right - left + 1;
  const cap = Math.max(1, Math.floor(height / 4));
  const stem = widths.slice(top + cap, bottom - cap + 1);

  return (
    height >= 8 &&
    height >= width * 1.4 &&
    Math.abs(hotX - (left + right) / 2) <= Math.max(1, width / 4) &&
    Math.abs(hotY - (top + bottom) / 2) <= height / 3 &&
    stem.every((w) => w > 0 && w <= width * 0.7) &&
    Math.max(...widths.slice(top, top + cap)) >= width * 0.8 &&
    Math.max(...widths.slice(bottom - cap + 1, bottom + 1)) >= width * 0.8
  );
}
