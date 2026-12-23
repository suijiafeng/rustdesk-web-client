import { NO_INSETS, type SafeAreaInsets } from './safeArea';

export type ViewMode = 'fit' | 'original' | 'custom';

export interface ViewTransform {
  scale: number;
  panX: number;
  panY: number;
}

/** null centers the current frame until a gesture or another explicit pan positions it. */
export type ViewPan = Pick<ViewTransform, 'panX' | 'panY'> | null;

export interface Point {
  x: number;
  y: number;
}

export interface PanClampOptions {
  safeArea?: SafeAreaInsets;
  /**
   * When true, allows dragging a smaller-than-viewport canvas freely from the very top/left edge
   * to the very bottom/right edge instead of locking it rigidly in the center.
   */
  allowEdgePan?: boolean;
  /** Allow the user to drag part of the image outside the viewport. */
  allowPartialPan?: boolean;
  /**
   * Extra top/bottom/side clearance (in CSS px) when zoomed larger than the viewport so remote
   * top menu bars, close buttons, and bottom taskbars can be dragged clear of floating controls.
   */
  edgePadding?: number;
  /**
   * Extra bottom viewport inset (in CSS px, e.g., when SoftKeyboardBar is visible) so the
   * bottom of the remote desktop can be dragged above the on-screen keyboard bar.
   */
  bottomInset?: number;
}

interface ViewClampOptions extends PanClampOptions {
  /** Keep the zoom ceiling relative to the whole screen while the keyboard reduces the fit area. */
  fullFit?: number;
}

export const DEFAULT_EDGE_PADDING = 48;
const MIN_PAN_VISIBLE_PX = 64;
export const MAX_ZOOM_MULTIPLIER = 4;

export function fitScale(
  boxW: number,
  boxH: number,
  remoteW: number,
  remoteH: number,
  safeArea = NO_INSETS,
): number {
  if (boxW <= 0 || boxH <= 0 || remoteW <= 0 || remoteH <= 0) return 1;
  const width = Math.max(1, boxW - safeArea.left - safeArea.right);
  const height = Math.max(1, boxH - safeArea.top - safeArea.bottom);
  return Math.min(width / remoteW, height / remoteH);
}

/** Keep pan in stage coordinates so canvas, cursor and input share one origin. */
function centeredPan(boxW: number, boxH: number, imageW: number, imageH: number, safeArea = NO_INSETS) {
  return {
    panX: (boxW + safeArea.left - safeArea.right - imageW) / 2,
    panY: (boxH + safeArea.top - safeArea.bottom - imageH) / 2,
  };
}

/** Limit zoom to four times the fitted view, keeping the original 1:1 size reachable. */
export function computeScaleBounds(fit: number, fullFit = fit): { minScale: number; maxScale: number } {
  return {
    minScale: Math.min(fit, 1),
    maxScale: Math.max(fullFit * MAX_ZOOM_MULTIPLIER, 1),
  };
}

export function clampPan(
  stageW: number,
  stageH: number,
  remoteW: number,
  remoteH: number,
  scale: number,
  stagePanX: number,
  stagePanY: number,
  options?: PanClampOptions,
): { panX: number; panY: number } {
  // Clamp in the safe rectangle, then return to the stage's coordinate system.
  const { left, top, right, bottom } = options?.safeArea ?? NO_INSETS;
  const boxW = Math.max(0, stageW - left - right);
  const boxH = Math.max(0, stageH - top - bottom);
  const panX = stagePanX - left;
  const panY = stagePanY - top;
  const imgW = remoteW * scale;
  const imgH = remoteH * scale;
  const bottomInset = Math.max(0, (options?.bottomInset ?? 0) - bottom);

  if (options?.allowPartialPan) {
    const usableH = Math.max(0, boxH - bottomInset);
    const visibleW = Math.min(MIN_PAN_VISIBLE_PX, imgW / 2, boxW / 2);
    const visibleH = Math.min(MIN_PAN_VISIBLE_PX, imgH / 2, usableH / 2);
    return {
      panX: left + Math.min(boxW - visibleW, Math.max(visibleW - imgW, panX)),
      panY: top + Math.min(usableH - visibleH, Math.max(visibleH - imgH, panY)),
    };
  }

  const allowEdgePan = Boolean(options?.allowEdgePan);
  const edgePad = Math.max(0, options?.edgePadding ?? 0);
  const padX = Math.min(edgePad, 32);

  let nextX: number;
  if (imgW <= boxW) {
    if (allowEdgePan) {
      nextX = Math.min(boxW - imgW, Math.max(0, panX));
    } else {
      nextX = (boxW - imgW) / 2;
    }
  } else {
    nextX = Math.min(padX, Math.max(boxW - imgW - padX, panX));
  }

  let nextY: number;
  if (imgH <= boxH) {
    if (allowEdgePan) {
      const usableH = Math.max(1, boxH - bottomInset);
      const minY = Math.min(0, usableH - imgH);
      const maxY = Math.max(0, boxH - imgH);
      nextY = Math.min(maxY, Math.max(minY, panY));
    } else {
      nextY = (boxH - imgH) / 2;
    }
  } else {
    nextY = Math.min(edgePad, Math.max(boxH - imgH - edgePad - bottomInset, panY));
  }

  return { panX: left + nextX, panY: top + nextY };
}

export function zoomAround(
  anchorX: number,
  anchorY: number,
  oldScale: number,
  newScale: number,
  panX: number,
  panY: number,
): { panX: number; panY: number } {
  const s0 = oldScale === 0 ? 1 : oldScale;
  const rx = (anchorX - panX) / s0;
  const ry = (anchorY - panY) / s0;
  return {
    panX: anchorX - rx * newScale,
    panY: anchorY - ry * newScale,
  };
}

function remotePixel(value: number, length: number): number {
  // Fractional fit scales can turn a pixel boundary into e.g. 399.99999999999994.
  const pixel = Math.floor(value + Number.EPSILON * length);
  return Math.min(length - 1, Math.max(0, pixel));
}

export function mapToRemote(
  localX: number,
  localY: number,
  remoteW: number,
  remoteH: number,
  transform: ViewTransform,
): Point | null {
  if (remoteW <= 0 || remoteH <= 0 || transform.scale <= 0) return null;
  const x = (localX - transform.panX) / transform.scale;
  const y = (localY - transform.panY) / transform.scale;
  if (x < 0 || y < 0 || x > remoteW || y > remoteH) return null;
  return { x: remotePixel(x, remoteW), y: remotePixel(y, remoteH) };
}

export function mapToRemoteClamped(
  localX: number,
  localY: number,
  remoteW: number,
  remoteH: number,
  transform: ViewTransform,
): Point | null {
  if (remoteW <= 0 || remoteH <= 0 || transform.scale <= 0) return null;
  const x = (localX - transform.panX) / transform.scale;
  const y = (localY - transform.panY) / transform.scale;
  return { x: remotePixel(x, remoteW), y: remotePixel(y, remoteH) };
}

export function mapFromRemote(
  remoteX: number,
  remoteY: number,
  transform: ViewTransform,
): Point {
  return {
    x: transform.panX + (remoteX + 0.5) * transform.scale,
    y: transform.panY + (remoteY + 0.5) * transform.scale,
  };
}

/** Follow a cursor on one axis without moving a fitted desktop until the cursor leaves the screen. */
export function cursorFollowDelta(point: number, viewport: number, origin: number, length: number): number {
  const margin = Math.min(32, viewport / 4);
  // Multiplying the fit ratio back by the remote width can overshoot by a fraction of a pixel.
  if (length > viewport + 1e-6) return Math.min(viewport - margin, Math.max(margin, point)) - point;
  // A manually panned desktop can be clipped even at fit. Stop once the entire axis is visible.
  if (point < 0) return Math.min(-origin, margin - point);
  if (point >= viewport) return Math.max(viewport - origin - length, viewport - margin - point);
  return 0;
}

/**
 * Computes the effective ViewTransform consistently across fit, original (1:1), and custom modes.
 * Fixes Appendix B #5 by allowing consistent scale bounds between setScale and currentView.
 */
export function computeViewTransform(
  boxW: number,
  boxH: number,
  remoteW: number,
  remoteH: number,
  viewMode: ViewMode,
  zoom: number,
  pan: ViewPan,
  panOptions?: ViewClampOptions,
): ViewTransform {
  const fit = fitScale(boxW, boxH, remoteW, remoteH, panOptions?.safeArea);
  let scale = fit;
  if (viewMode === 'original') {
    scale = 1;
  } else if (viewMode === 'custom') {
    const { minScale, maxScale } = computeScaleBounds(fit, panOptions?.fullFit);
    scale = Math.min(maxScale, Math.max(minScale, fit * zoom));
  }
  if (viewMode === 'fit' || pan === null) {
    return { scale, ...centeredPan(boxW, boxH, remoteW * scale, remoteH * scale, panOptions?.safeArea) };
  }
  return {
    scale,
    ...clampPan(boxW, boxH, remoteW, remoteH, scale, pan.panX, pan.panY, { ...panOptions, allowEdgePan: true }),
  };
}

export function computeNextScaleState(
  boxW: number,
  boxH: number,
  remoteW: number,
  remoteH: number,
  current: ViewTransform,
  nextScale: number,
  anchorX: number,
  anchorY: number,
  panOptions?: ViewClampOptions,
): { viewMode: ViewMode; zoom: number; pan: { panX: number; panY: number }; scale: number } {
  const fit = fitScale(boxW, boxH, remoteW, remoteH, panOptions?.safeArea);
  const { minScale, maxScale } = computeScaleBounds(fit, panOptions?.fullFit);
  const clampedScale = Math.min(maxScale, Math.max(minScale, nextScale));
  if (Math.abs(clampedScale - fit) < 0.01) {
    const pan = centeredPan(boxW, boxH, remoteW * fit, remoteH * fit, panOptions?.safeArea);
    return { viewMode: 'fit', zoom: 1, pan, scale: fit };
  }
  const shifted = zoomAround(
    anchorX,
    anchorY,
    current.scale,
    clampedScale,
    current.panX,
    current.panY,
  );
  const pan = clampPan(boxW, boxH, remoteW, remoteH, clampedScale, shifted.panX, shifted.panY, {
    allowEdgePan: true,
    edgePadding: panOptions?.edgePadding,
    bottomInset: panOptions?.bottomInset,
    safeArea: panOptions?.safeArea,
  });
  const viewMode = clampedScale === 1 ? 'original' : 'custom';
  const zoom = fit === 0 ? 1 : clampedScale / fit;
  return { viewMode, zoom, pan, scale: clampedScale };
}

/**
 * Computes a single smooth pinch-zoom + two-finger pan step without destructive deadzones,
 * keeping the remote point under the finger midpoint anchored across 60/120Hz touch frames.
 */
export function computePinchStep(
  boxW: number,
  boxH: number,
  remoteW: number,
  remoteH: number,
  current: ViewTransform,
  prevMidX: number,
  prevMidY: number,
  prevDist: number,
  nextMidX: number,
  nextMidY: number,
  nextDist: number,
  panOptions?: ViewClampOptions,
): { viewMode: ViewMode; zoom: number; pan: { panX: number; panY: number }; scale: number } {
  const factor = prevDist > 4 && nextDist > 4 ? nextDist / prevDist : 1;
  const dx = nextMidX - prevMidX;
  const dy = nextMidY - prevMidY;
  const fit = fitScale(boxW, boxH, remoteW, remoteH, panOptions?.safeArea);
  const { minScale, maxScale } = computeScaleBounds(fit, panOptions?.fullFit);
  const nextScale = Math.min(maxScale, Math.max(minScale, current.scale * factor));
  const shifted = zoomAround(
    prevMidX,
    prevMidY,
    current.scale,
    nextScale,
    current.panX,
    current.panY,
  );
  const pan = clampPan(
    boxW,
    boxH,
    remoteW,
    remoteH,
    nextScale,
    shifted.panX + dx,
    shifted.panY + dy,
    { ...panOptions, allowEdgePan: true },
  );
  const center = centeredPan(boxW, boxH, remoteW * nextScale, remoteH * nextScale, panOptions?.safeArea);
  const isCentered = Math.abs(pan.panX - center.panX) < 1 && Math.abs(pan.panY - center.panY) < 1;
  // Preserve magnification while panning. Only snap to 1:1 exactly, so a slow
  // reverse pinch can immediately leave the native-size zoom limit.
  const fitTolerance = panOptions?.allowPartialPan && nextScale === current.scale ? Number.EPSILON : 0.01;
  const viewMode: ViewMode =
    Math.abs(nextScale - fit) < fitTolerance && isCentered
      ? 'fit'
      : nextScale === 1
        ? 'original'
        : 'custom';
  const zoom = fit === 0 ? 1 : nextScale / fit;
  return { viewMode, zoom, pan, scale: nextScale };
}
