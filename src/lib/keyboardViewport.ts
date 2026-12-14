import { clampPan, DEFAULT_EDGE_PADDING, fitScale, type Point, type ViewMode, type ViewTransform } from './mapping';

// Five rows of touch targets plus the keyboard's vertical gaps and padding.
const MIN_VIRTUAL_KEYBOARD_HEIGHT = 140;

export function keyboardBarHeight(landscape: boolean): number {
  return landscape ? 44 : 84;
}

export function keyboardView(
  width: number, height: number, remoteW: number, remoteH: number,
  mode: ViewMode, previous: ViewTransform, anchor: Point,
): ViewTransform {
  if (mode === 'fit') {
    const scale = fitScale(width, height, remoteW, remoteH);
    return { scale, panX: (width - remoteW * scale) / 2, panY: (height - remoteH * scale) / 2 };
  }
  const x = previous.panX + anchor.x * previous.scale;
  const y = previous.panY + anchor.y * previous.scale;
  const margin = Math.min(48, height / 4);
  const panX = x < 16 || x > width - 16 ? width / 2 - anchor.x * previous.scale : previous.panX;
  const panY = y < margin || y > height - margin ? height * 0.6 - anchor.y * previous.scale : previous.panY;
  return { scale: previous.scale, ...clampPan(width, height, remoteW, remoteH, previous.scale, panX, panY,
    { allowEdgePan: true, edgePadding: DEFAULT_EDGE_PADDING }) };
}

/** In landscape the keyboard overlays the desktop. Reveal only an obscured input point. */
export function landscapeKeyboardView(
  width: number, visibleHeight: number, view: ViewTransform, anchor: Point,
): ViewTransform {
  const x = view.panX + anchor.x * view.scale;
  const y = view.panY + anchor.y * view.scale;
  if (x < 0 || x > width || y < visibleHeight) return view;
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
