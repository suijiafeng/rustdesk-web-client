import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ConnectionPhase } from '../types';
import { isPageZoomed, keyboardInset } from '../lib/gestures';
import {
  DEFAULT_EDGE_PADDING,
  clampPan,
  computeNextScaleState,
  computePinchStep,
  computeViewTransform,
  cursorFollowDelta,
  fitScale,
  mapFromRemote,
  type Point,
  type ViewMode,
  type ViewPan,
  type ViewTransform,
} from '../lib/mapping';
import { NO_INSETS, readSafeArea } from '../lib/safeArea';
import { useKeyboardViewport, type KeyboardLayoutMode } from './useKeyboardViewport';

const PAGE_VIEWPORT = 'width=device-width, initial-scale=1, viewport-fit=cover';
const SESSION_VIEWPORT = `${PAGE_VIEWPORT}, maximum-scale=1, user-scalable=no`;

interface Options {
  initialViewStyle: ViewMode;
  isCoarseDevice: boolean;
  phase: ConnectionPhase;
  allowPageZoom: boolean;
  keyboardMode: KeyboardLayoutMode;
  stageRef: RefObject<HTMLElement | null>;
  sizeRef: RefObject<{ width: number; height: number }>;
  stats: { width: number; height: number };
  cursorRef: RefObject<Point>;
  lastInputPointRef: RefObject<Point | null>;
  followCursorRef: RefObject<(x: number, y: number) => void>;
  onSystemDismiss: () => void;
  onZoomCommitted?: (viewMode: ViewMode, zoom: number) => void;
  onZoomReset?: () => void;
}

export function useViewTransform({
  initialViewStyle,
  isCoarseDevice,
  phase,
  allowPageZoom,
  keyboardMode,
  stageRef,
  sizeRef,
  stats,
  cursorRef,
  lastInputPointRef,
  followCursorRef,
  onSystemDismiss,
  onZoomCommitted,
  onZoomReset,
}: Options) {
  const onZoomCommittedRef = useRef(onZoomCommitted);
  onZoomCommittedRef.current = onZoomCommitted;
  const onZoomResetRef = useRef(onZoomReset);
  onZoomResetRef.current = onZoomReset;
  const [viewMode, setViewMode] = useState<ViewMode>(() => initialViewStyle);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<ViewPan>(null);
  const [box, setBox] = useState({ w: 0, h: 0, safeArea: NO_INSETS });
  const updateBox = (size: typeof box) => {
    const { w, h, safeArea } = size;
    setBox(prev => prev.w === w && prev.h === h &&
      prev.safeArea.top === safeArea.top && prev.safeArea.bottom === safeArea.bottom &&
      prev.safeArea.left === safeArea.left && prev.safeArea.right === safeArea.right ? prev : size);
  };
  const isMobileViewport =
    box.w > 0 ? box.w <= 768 : typeof window !== 'undefined' && window.innerWidth <= 768;
  // A split desktop window still uses the physical mouse and keyboard.
  const isTouchLayout = isCoarseDevice;
  const [visibleViewport, setVisibleViewport] = useState<{ width: number; height: number; left: number; top: number } | null>(null);
  const [pageZoomed, setPageZoomed] = useState(false);
  const [pageZoomResetFailed, setPageZoomResetFailed] = useState(false);
  const [pageZoomDismissed, setPageZoomDismissed] = useState(false);
  const resetZoomTimersRef = useRef<number[]>([]);

  // Orientation change tracking
  const prevLandscapeRef = useRef<boolean | null>(null);

  const remoteW = stats.width > 0 ? stats.width : sizeRef.current.width;
  const remoteH = stats.height > 0 ? stats.height : sizeRef.current.height;
  const viewRef = useRef<ViewTransform>({ scale: 1, panX: 0, panY: 0 });
  const keyboardLayout = useKeyboardViewport({
    enabled: phase === 'live', mode: keyboardMode, stage: stageRef,
    onSystemDismiss,
    onRotateReset: () => onZoomResetRef.current?.(),
    read: () => ({ mode: viewMode, zoom, view: { ...viewRef.current }, remoteW, remoteH,
      anchor: { ...(lastInputPointRef.current ?? cursorRef.current) } }),
    apply: (size, next) => {
      viewRef.current = next.view;
      updateBox(size);
      setViewMode(next.mode);
      setZoom(next.zoom);
      setPan(previous => previous?.panX === next.view.panX && previous.panY === next.view.panY
        ? previous : { panX: next.view.panX, panY: next.view.panY });
    },
  });
  const fullHeight = keyboardLayout.viewport?.fullHeight;
  const fullFit = fullHeight && fullHeight > box.h ? fitScale(box.w, fullHeight, remoteW, remoteH, box.safeArea) : undefined;
  const panClampOptions = useMemo(
    () => ({
      allowEdgePan: true,
      allowPartialPan: isTouchLayout,
      edgePadding: DEFAULT_EDGE_PADDING,
      bottomInset: keyboardLayout.bottomInset,
      safeArea: fullFit === undefined ? box.safeArea : { ...box.safeArea, bottom: 0 },
      fullFit,
    }),
    [isTouchLayout, keyboardLayout.bottomInset, box.safeArea, fullFit],
  );

  const view: ViewTransform = computeViewTransform(
    box.w,
    box.h,
    remoteW,
    remoteH,
    viewMode,
    zoom,
    pan,
    panClampOptions,
  );
  viewRef.current = view;

  // ResizeObserver on stage + orientation flip reset to Fit
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      if (keyboardLayout.pending.current) return;
      const w = el.clientWidth;
      const h = el.clientHeight;
      updateBox({ w, h, safeArea: readSafeArea() });
      if (isCoarseDevice && w > 0 && h > 0) {
        const isLandscape = window.screen.orientation
          ? window.screen.orientation.type.startsWith('landscape') : w > h;
        if (prevLandscapeRef.current !== null && prevLandscapeRef.current !== isLandscape) {
          onZoomResetRef.current?.();
          setViewMode('fit');
          setZoom(1);
          setPan({ panX: 0, panY: 0 });
        }
        prevLandscapeRef.current = isLandscape;
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    // Reversing landscape can swap the cutout side without resizing the content box.
    const orientation = window.screen.orientation;
    orientation?.addEventListener('change', update);
    return () => {
      ro.disconnect();
      orientation?.removeEventListener('change', update);
    };
  }, [isCoarseDevice]);

  const clearResetZoomTimers = useCallback(() => {
    for (const id of resetZoomTimersRef.current) window.clearTimeout(id);
    resetZoomTimersRef.current = [];
  }, []);

  useLayoutEffect(() => {
    if (allowPageZoom) return;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    const pageViewport = meta?.content;
    if (meta) meta.content = SESSION_VIEWPORT;
    return () => {
      clearResetZoomTimers();
      if (meta && pageViewport !== undefined) meta.content = pageViewport;
    };
  }, [allowPageZoom, clearResetZoomTimers]);

  const dismissPageZoomBanner = useCallback(() => {
    setPageZoomDismissed(true);
  }, []);

  const resetPageZoom = useCallback((manual = false) => {
    if (allowPageZoom) return;
    clearResetZoomTimers();
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    window.scrollTo(0, 0);
    const finalize = () => {
      const vv = window.visualViewport;
      const stillZoomed = vv ? isPageZoomed(vv.scale) : false;
      setPageZoomed(stillZoomed);
      if (!stillZoomed) {
        setPageZoomResetFailed(false);
        setPageZoomDismissed(false);
      } else if (manual) {
        setPageZoomResetFailed(true);
      }
    };
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (meta) {
      // Widen maximum-scale briefly before locking back to 1 so WebKit/Blink sees
      // a genuine viewport mutation and re-evaluates scale when allowed.
      meta.content = `${PAGE_VIEWPORT}, maximum-scale=10`;
      const t1 = window.setTimeout(() => {
        meta.content = `${SESSION_VIEWPORT}, minimum-scale=1`;
        window.scrollTo(0, 0);
        const t2 = window.setTimeout(() => {
          meta.content = SESSION_VIEWPORT;
          finalize();
        }, 100);
        resetZoomTimersRef.current.push(t2);
      }, 40);
      resetZoomTimersRef.current.push(t1);
    } else {
      finalize();
    }
  }, [allowPageZoom, clearResetZoomTimers]);

  // visualViewport keyboard inset (--kb) + Step-3 browser-zoom fallback detection
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    let prevZoomed: boolean | undefined;
    let prevInset = -1;
    const syncViewport = () => {
      const nativeZoomed = isPageZoomed(vv.scale);
      const zoomed = nativeZoomed && !allowPageZoom;
      setVisibleViewport(zoomed ? { width: vv.width, height: vv.height, left: vv.offsetLeft, top: vv.offsetTop } : null);
      const inset = nativeZoomed ? 0 : Math.round(keyboardInset(window.innerHeight, vv.height, vv.offsetTop));
      if (inset !== prevInset) {
        prevInset = inset;
        document.documentElement.style.setProperty('--kb', `${inset}px`);
      }
      if (zoomed !== prevZoomed) {
        prevZoomed = zoomed;
        setPageZoomed(zoomed);
        setPageZoomResetFailed(false);
        setPageZoomDismissed(false);
        if (zoomed) {
          // Attempt automatic viewport scale restoration first; keep banner if browser retains zoom
          resetPageZoom(false);
        }
      }
    };
    syncViewport();
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    return () => {
      vv.removeEventListener('resize', syncViewport);
      vv.removeEventListener('scroll', syncViewport);
      document.documentElement.style.setProperty('--kb', '0px');
    };
  }, [allowPageZoom, resetPageZoom]);

  // Scale helper (synchronously updates viewRef so rapid 120Hz pinch/wheel events never read stale state)
  const setScaleAround = useCallback(
    (nextScale: number, anchorX: number, anchorY: number) => {
      const next = computeNextScaleState(
        box.w,
        box.h,
        remoteW,
        remoteH,
        viewRef.current,
        nextScale,
        anchorX,
        anchorY,
        panClampOptions,
      );
      viewRef.current = {
        scale: next.scale,
        panX: next.pan.panX,
        panY: next.pan.panY,
      };
      keyboardLayout.markManual(viewRef.current, next.viewMode, next.zoom);
      setViewMode(next.viewMode);
      setZoom(next.zoom);
      setPan(next.pan);
      if (!keyboardLayout.active.current) {
        onZoomCommittedRef.current?.(next.viewMode, next.zoom);
      }
    },
    [box.w, box.h, remoteW, remoteH, panClampOptions],
  );

  const applyPinchStep = useCallback(
    (
      prevMidX: number,
      prevMidY: number,
      prevDist: number,
      nextMidX: number,
      nextMidY: number,
      nextDist: number,
    ) => {
      const next = computePinchStep(
        box.w,
        box.h,
        remoteW,
        remoteH,
        viewRef.current,
        prevMidX,
        prevMidY,
        prevDist,
        nextMidX,
        nextMidY,
        nextDist,
        panClampOptions,
      );
      viewRef.current = {
        scale: next.scale,
        panX: next.pan.panX,
        panY: next.pan.panY,
      };
      keyboardLayout.markManual(viewRef.current, next.viewMode, next.zoom);
      setViewMode(next.viewMode);
      setZoom(next.zoom);
      setPan(next.pan);
      if (!keyboardLayout.active.current) {
        onZoomCommittedRef.current?.(next.viewMode, next.zoom);
      }
    },
    [box.w, box.h, remoteW, remoteH, panClampOptions],
  );
  const applyPinchStepRef = useRef(applyPinchStep);
  applyPinchStepRef.current = applyPinchStep;

  const panBy = useCallback(
    (dx: number, dy: number, manual = true) => {
      const cur = viewRef.current;
      const curFit = fitScale(box.w, box.h, remoteW, remoteH, panClampOptions.safeArea);
      const nextPan = clampPan(
        box.w,
        box.h,
        remoteW,
        remoteH,
        cur.scale,
        cur.panX + dx,
        cur.panY + dy,
        panClampOptions,
      );
      viewRef.current = { ...cur, panX: nextPan.panX, panY: nextPan.panY };
      if (manual) keyboardLayout.markManual(viewRef.current, 'custom', curFit > 0 ? cur.scale / curFit : 1);
      setPan(nextPan);
      if (viewMode === 'fit') {
        setViewMode('custom');
        setZoom(curFit > 0 ? cur.scale / curFit : 1);
      }
    },
    [box.w, box.h, remoteW, remoteH, viewMode, panClampOptions],
  );

  followCursorRef.current = (x, y) => {
    if (keyboardLayout.active.current) return;
    const view = viewRef.current;
    const point = mapFromRemote(x, y, view);
    const { left, right, top, bottom } = box.safeArea;
    const visibleWidth = box.w - left - right;
    const visibleHeight = Math.min(box.h - bottom, window.visualViewport?.height ?? box.h) - top - panClampOptions.bottomInset;
    if (visibleWidth <= 0 || visibleHeight <= 0) return;
    const dx = cursorFollowDelta(point.x - left, visibleWidth, view.panX - left, remoteW * view.scale);
    const dy = cursorFollowDelta(point.y - top, visibleHeight, view.panY - top, remoteH * view.scale);
    if (dx || dy) panBy(dx, dy, false);
  };

  return {
    viewMode,
    setViewMode,
    zoom,
    setZoom,
    setPan,
    box,
    isMobileViewport,
    isTouchLayout,
    visibleViewport,
    pageZoomed,
    pageZoomResetFailed,
    pageZoomDismissed,
    remoteW,
    remoteH,
    viewRef,
    keyboardLayout,
    view,
    resetPageZoom,
    dismissPageZoomBanner,
    setScaleAround,
    applyPinchStepRef,
    panBy,
  };
}
