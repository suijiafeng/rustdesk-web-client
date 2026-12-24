import { clampPan, computeViewTransform, DEFAULT_EDGE_PADDING, mapFromRemote, type Point, type ViewMode, type ViewTransform } from './mapping';
import { NO_INSETS } from './safeArea';

// Five rows of touch targets plus the keyboard's vertical gaps and padding.
const MIN_VIRTUAL_KEYBOARD_HEIGHT = 140;
export const NATIVE_KEYBOARD_VISIBLE_PX = 80;

export function keyboardBarHeight(landscape: boolean): number {
  return landscape ? 44 : 84;
}

interface ViewportSize { width: number; height: number }

/** Recover the full height when a WebView resizes both viewports with the IME. */
export function resizedKeyboardHeight(
  previous: ViewportSize & { nativeShown?: boolean }, visible: ViewportSize, innerHeight: number, mayHaveIme: boolean,
) {
  const layoutHeight = Math.max(visible.height, innerHeight);
  if (!mayHaveIme || layoutHeight - visible.height >= 1) return { height: layoutHeight, estimated: false };

  // A rotation brings the new width closer to the previous height. A small
  // follow-up width correction can arrive while the same IME is still open.
  const widthChange = Math.abs(visible.width - previous.width);
  const swappedHeight = previous.width - Math.max(0, visible.width - previous.height);
  const swapped = Math.abs(visible.width - previous.height) < widthChange &&
    (previous.width > previous.height) !== (visible.width > swappedHeight);
  const correction = previous.nativeShown && widthChange <= NATIVE_KEYBOARD_VISIBLE_PX;
  const candidate = swapped ? swappedHeight : correction ? previous.height : layoutHeight;
  const estimated = candidate - layoutHeight > NATIVE_KEYBOARD_VISIBLE_PX;
  return { height: estimated ? candidate : layoutHeight, estimated };
}

/** Ignore a previous tap or cursor that was already out of view before the IME opened. */
export function visibleKeyboardAnchor(
  width: number, height: number, view: ViewTransform, anchor: Point, safeArea = NO_INSETS,
): Point | null {
  const { x, y } = mapFromRemote(anchor.x, anchor.y, view);
  return x >= safeArea.left && x < width - safeArea.right && y >= safeArea.top && y < height - safeArea.bottom
    ? anchor : null;
}

export function keyboardView(
  width: number, height: number, remoteW: number, remoteH: number,
  mode: ViewMode, previous: ViewTransform, anchor: Point | null, safeArea = NO_INSETS,
): ViewTransform {
  if (mode === 'fit') {
    return computeViewTransform(width, height, remoteW, remoteH, mode, 1, previous, { safeArea });
  }
  if (!anchor) return previous;
  const { x, y } = mapFromRemote(anchor.x, anchor.y, previous);
  const usableHeight = Math.max(1, height - safeArea.top - safeArea.bottom);
  const margin = Math.min(48, usableHeight / 4);
  if (x < safeArea.left || x >= width - safeArea.right ||
      (y >= safeArea.top + margin && y <= height - safeArea.bottom - margin)) {
    return previous;
  }
  const shifted = clampPan(width, height, remoteW, remoteH, previous.scale,
    previous.panX,
    previous.panY + safeArea.top + usableHeight * 0.6 - y,
    { allowEdgePan: true, edgePadding: DEFAULT_EDGE_PADDING, safeArea });
  // Keep horizontal pan intact; the keyboard only reduces vertical space.
  return { scale: previous.scale, panX: previous.panX, panY: shifted.panY };
}

/** In landscape the keyboard overlays the desktop. Reveal only an obscured input point. */
export function landscapeKeyboardView(
  width: number, visibleHeight: number, view: ViewTransform, anchor: Point,
): ViewTransform {
  const { x, y } = mapFromRemote(anchor.x, anchor.y, view);
  if (x < 0 || x >= width || y < visibleHeight) return view;
  const margin = Math.min(32, visibleHeight / 3);
  return { ...view, panY: view.panY - (y - visibleHeight + margin) };
}

export function virtualKeyboardHeight(viewportHeight: number, landscape: boolean, systemHeight?: number): number {
  const fallback = Math.min(320, Math.round(viewportHeight * (landscape ? 0.44 : 0.34)));
  const preferred = systemHeight && systemHeight >= MIN_VIRTUAL_KEYBOARD_HEIGHT ? systemHeight : fallback;
  const available = Math.max(0, viewportHeight - keyboardBarHeight(landscape));
  // Leave 44px for the desktop when it fits, then give the rows priority in short windows.
  return Math.min(available, Math.max(MIN_VIRTUAL_KEYBOARD_HEIGHT, Math.min(preferred, available - 44)));
}

export function keyboardSpaceToReserve(fullHeight: number, visibleHeight: number, keyboardHeight: number): number {
  return Math.max(0, keyboardHeight - Math.max(0, fullHeight - visibleHeight));
}
