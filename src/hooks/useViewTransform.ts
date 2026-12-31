import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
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
  const onZoomResetRef = useRef(onZoomReset);
  onZoomResetRef.current = onZoomReset;
  const [viewMode, setViewMode] = useState(initialViewStyle);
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

  const prevLandscapeRef = useRef<boolean | null>(null);

  const remoteW = stats.width > 0 ? stats.width : sizeRef.current.width;
  const remoteH = stats.height > 0 ? stats.height : sizeRef.current.height;
  const viewRef = useRef<ViewTransform>({ scale: 1, panX: 0, panY: 0 });
  const basePanOptions = {
    allowEdgePan: true,
    allowPartialPan: isTouchLayout,
    edgePadding: DEFAULT_EDGE_PADDING,
    safeArea: box.safeArea,
  };
  const keyboardLayout = useKeyboardViewport({
    enabled: phase === 'live', mode: keyboardMode, stage: stageRef,
    onSystemDismiss,
    onRotateReset: landscape => {
      // The stage observer skips IME resizes. Do not replay this rotation when it resumes.
      prevLandscapeRef.current = landscape;
      onZoomResetRef.current?.();
    },
    read: snapshot => ({
      mode: viewMode, zoom, remoteW, remoteH,
      // The first render with the toolbar can already clamp a canvas near the bottom.
      view: snapshot === 'beforeKeyboard'
        ? computeViewTransform(box.w, box.h, remoteW, remoteH, viewMode, zoom, pan, basePanOptions)
        : { ...viewRef.current },
      anchor: { ...(lastInputPointRef.current ?? cursorRef.current) },
    }),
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
  const panClampOptions = {
    ...basePanOptions,
    bottomInset: keyboardLayout.bottomInset,
    safeArea: fullFit === undefined ? box.safeArea : { ...box.safeArea, bottom: 0 },
    fullFit,
  };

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
  }, [isCoarseDevice, keyboardLayout.pending, stageRef]);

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

  function dismissPageZoomBanner() {
    setPageZoomDismissed(true);
  }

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
          resetPageZoom(false);
        }
      }
    };
    let frame = 0;
    const runSync = () => {
      frame = 0;
      syncViewport();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(runSync);
    };
    syncViewport();
    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);
    return () => {
      cancelAnimationFrame(frame);
      vv.removeEventListener('resize', schedule);
      vv.removeEventListener('scroll', schedule);
      document.documentElement.style.setProperty('--kb', '0px');
    };
  }, [allowPageZoom, resetPageZoom]);

  function commitScale(next: ReturnType<typeof computeNextScaleState>) {
    // The next wheel or pinch event can arrive before React commits this frame.
    viewRef.current = { scale: next.scale, ...next.pan };
    keyboardLayout.markManual(viewRef.current, next.viewMode, next.zoom);
    setViewMode(next.viewMode);
    setZoom(next.zoom);
    setPan(next.pan);
    if (!keyboardLayout.active.current) onZoomCommitted?.(next.viewMode, next.zoom);
  }

  function setScaleAround(nextScale: number, anchorX: number, anchorY: number) {
    commitScale(computeNextScaleState(
      box.w, box.h, remoteW, remoteH, viewRef.current,
      nextScale, anchorX, anchorY, panClampOptions,
    ));
  }

  function applyPinchStep(
    prevMidX: number, prevMidY: number, prevDist: number,
    nextMidX: number, nextMidY: number, nextDist: number,
  ) {
    commitScale(computePinchStep(
      box.w, box.h, remoteW, remoteH, viewRef.current,
      prevMidX, prevMidY, prevDist, nextMidX, nextMidY, nextDist, panClampOptions,
    ));
  }

  function panBy(dx: number, dy: number, manual = true) {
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
    const nextZoom = curFit > 0 ? cur.scale / curFit : 1;
    viewRef.current = { ...cur, ...nextPan };
    if (manual) keyboardLayout.markManual(viewRef.current, 'custom', nextZoom);
    setPan(nextPan);
    if (viewMode === 'fit') {
      setViewMode('custom');
      setZoom(nextZoom);
    }
  }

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
    applyPinchStep,
    panBy,
  };
}
