import { useEffect, useRef } from 'react';
import type { RefObject, MutableRefObject } from 'react';
import type { Point } from '../lib/mapping';
import type { DisplayPrefs } from '../lib/displayPrefs';
import {
  accumulateWheelTicks,
  canStartTwoFingerTap,
  consumeTouchScroll,
  finishPinchGesture,
  makePinchSnapshot,
  movePinchGesture,
  TAP_SLOP_PX,
  type PinchGestureData,
  type TouchGestureEffect,
  type TouchGestureState,
} from '../lib/gestures';
import {
  isBrowserNavOrAuxButton,
  shouldPreventStageTouch,
  shouldPreventWindowWheel,
} from '../lib/inputIsolation';
import type { ClientMessage } from '../lib/protocol';

interface UseStageNativeEventsOptions {
  stageRef: RefObject<HTMLElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  remoteInput: boolean;
  remoteInputRef: MutableRefObject<boolean>;
  allowPageZoom: boolean;
  displayPrefsRef: RefObject<DisplayPrefs>;
  viewRef: RefObject<{ scale: number }>;
  touchGestureRef: MutableRefObject<TouchGestureState>;
  touchModeRef: RefObject<boolean>;
  nativeScrollRef: MutableRefObject<{ y: number; remainder: number; count: number; x: number; anchorY: number; scrolled: boolean } | null>;
  nativePinchRef: MutableRefObject<PinchGestureData | null>;
  blockMultiTouch: () => boolean;
  prepareDesktopInput: () => boolean;
  canTwoFingerScrollRef: MutableRefObject<() => boolean>;
  nativeTouchInfoRef: MutableRefObject<{ count: number; updatedAt: number; interrupted?: boolean }>;
  zeroTouchTimerRef: MutableRefObject<number | null>;
  wheelAccumRef: MutableRefObject<{ x: number; y: number }>;
  resetSessionPointer: () => void;
  resetAllGesturesRef: MutableRefObject<() => void>;
  runTouchEffectsRef: MutableRefObject<(effects: TouchGestureEffect[]) => void>;
  stageLocalPoint: (clientX: number, clientY: number) => { x: number; y: number };
  remoteFromLocal: (localX: number, localY: number) => { x: number; y: number } | null;
  syncPhysicalCursor: (pos: Point) => void;
  cancelQueuedMove: () => void;
  setScaleAround: (nextScale: number, anchorX: number, anchorY: number) => void;
  send: (msg: ClientMessage) => void;
}

/**
 * Registers non-passive stage wheel, iOS gesture, native multi-touch,
 * and window-level input isolation listeners for the remote desktop stage.
 */
export function useStageNativeEvents({
  stageRef,
  canvasRef,
  remoteInput,
  remoteInputRef,
  allowPageZoom,
  displayPrefsRef,
  viewRef,
  touchGestureRef,
  touchModeRef,
  nativeScrollRef,
  nativePinchRef,
  blockMultiTouch,
  prepareDesktopInput,
  canTwoFingerScrollRef,
  nativeTouchInfoRef,
  zeroTouchTimerRef,
  wheelAccumRef,
  resetSessionPointer,
  resetAllGesturesRef,
  runTouchEffectsRef,
  stageLocalPoint,
  remoteFromLocal,
  syncPhysicalCursor,
  cancelQueuedMove,
  setScaleAround,
  send,
}: UseStageNativeEventsOptions): void {
  const allowPageZoomRef = useRef(allowPageZoom);
  allowPageZoomRef.current = allowPageZoom;
  const wheelHandlerRef = useRef<(e: WheelEvent) => void>(() => {});
  wheelHandlerRef.current = (e: WheelEvent) => {
    if (!remoteInput) return;
    e.preventDefault();
    if (!prepareDesktopInput()) return;
    const local = stageLocalPoint(e.clientX, e.clientY);

    if (e.altKey) {
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      setScaleAround(viewRef.current.scale * factor, local.x, local.y);
      return;
    }

    if (displayPrefsRef.current.viewOnly) return;

    const pos = remoteFromLocal(local.x, local.y);
    if (!pos) {
      // A wheel packet has no position and would scroll at the last remote cursor.
      wheelAccumRef.current = { x: 0, y: 0 };
      return;
    }
    cancelQueuedMove();
    syncPhysicalCursor(pos);
    send({ type: 'mouse', action: 'move', x: pos.x, y: pos.y });

    const { tx, ty, nextAccumX, nextAccumY } = accumulateWheelTicks(
      e.deltaX,
      e.deltaY,
      e.deltaMode,
      wheelAccumRef.current.x,
      wheelAccumRef.current.y,
      displayPrefsRef.current.reverseMouseWheel,
    );
    wheelAccumRef.current = { x: nextAccumX, y: nextAccumY };

    if (tx !== 0 || ty !== 0) {
      send({ type: 'mouse', action: 'wheel', x: tx, y: ty });
    }
  };

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const isStageSurface = (target: EventTarget | null): boolean =>
      target === el || target === canvasRef.current;

    const isInsideScrollableChrome = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false;
      return Boolean(
        target.closest('[data-testid="connection-panel"]') ||
          target.closest('[data-testid="session-menu"]') ||
          target.closest('[data-session-toolbar]') ||
          target.closest('[data-testid="softbar"]') ||
          target.closest('[data-testid="diagnostic-overlay"]') ||
          target.closest('.remote-tools, .remote-capsule, .mouse-panel-area, [data-adaptive-select], [data-session-notice]'),
      );
    };

    const onGesture = (e: Event) => {
      if (!allowPageZoomRef.current) {
        e.preventDefault();
      }
    };

    const stageTouch = (touch: Touch) => ({ id: touch.identifier, ...stageLocalPoint(touch.clientX, touch.clientY) });
    // TouchEvents can continue after a blur or mode change has cleared the
    // pointer state. Only a fresh set of fingers can begin another gesture.
    const trackTouches = (e: TouchEvent, touches: Touch[], now: number) => {
      const fresh = e.type === 'touchstart' && touches.length ===
        Array.from(e.changedTouches).filter(touch => isStageSurface(touch.target)).length;
      const interrupted = touches.length > 0 && !fresh && nativeTouchInfoRef.current.interrupted;
      nativeTouchInfoRef.current = { count: touches.length, updatedAt: now, interrupted };
      return interrupted;
    };
    const beginNativePinch = (touches: Touch[], now: number, atTouchStart: boolean) => {
      // TouchList reports both final positions even if the stationary finger's pointerup arrives first.
      const state = touchGestureRef.current;
      const mode = touchModeRef.current ? 'touch' : 'mouse';
      const canTap = atTouchStart && !nativePinchRef.current && (state.pinch?.canTap ?? canStartTwoFingerTap(state, mode));
      resetAllGesturesRef.current();
      nativePinchRef.current = makePinchSnapshot(stageTouch(touches[0]), stageTouch(touches[1]), now, {
        canTap, twoFingerScrollEnabled: canTwoFingerScrollRef.current(),
      });
    };

    // TouchList remains authoritative when a browser omits one of the pointer events.
    // Once three fingers take over, suppress pointer gestures until every finger lifts.
    const handleNativeScroll = (points: Touch[], moving: boolean) => {
      if (!nativeScrollRef.current && points.length < 3) return false;
      const x = points.reduce((sum, point) => sum + point.clientX, 0) / points.length;
      const y = points.reduce((sum, point) => sum + point.clientY, 0) / points.length;
      let scroll = nativeScrollRef.current;
      if (!scroll) {
        resetAllGesturesRef.current();
        scroll = { x, anchorY: y, y, remainder: 0, count: points.length, scrolled: false };
        nativeScrollRef.current = scroll;
      }
      if (moving && points.length >= 3 && scroll.count === points.length) {
        const { ticks, remainder } = consumeTouchScroll(scroll.remainder + y - scroll.y);
        scroll.remainder = remainder;
        if (ticks) {
          scroll.scrolled = true;
          const anchor = stageLocalPoint(scroll.x, scroll.anchorY);
          runTouchEffectsRef.current([{ type: 'three-finger-scroll', ticks, anchor }]);
        }
      } else {
        scroll.remainder = 0;
      }
      scroll.y = y;
      scroll.count = points.length;
      return true;
    };

    const onTouchStart = (e: TouchEvent) => {
      if (!allowPageZoomRef.current && !remoteInputRef.current && e.touches.length > 1) e.preventDefault();
      if (!Array.from(e.changedTouches).some((touch) => isStageSurface(touch.target))) return;
      const touches = Array.from(e.touches).filter((touch) => isStageSurface(touch.target));
      const now = Date.now();
      const interrupted = trackTouches(e, touches, now);
      if (zeroTouchTimerRef.current !== null) {
        window.clearTimeout(zeroTouchTimerRef.current);
        zeroTouchTimerRef.current = null;
      }

      if (shouldPreventStageTouch(remoteInputRef.current, isStageSurface(e.target))) {
        e.preventDefault();
        if (interrupted || blockMultiTouch()) return;
        if (handleNativeScroll(touches, false)) return;
        if (touches.length === 2) beginNativePinch(touches, now, true);
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!allowPageZoomRef.current && !remoteInputRef.current && e.touches.length > 1) e.preventDefault();
      if (!Array.from(e.changedTouches).some((touch) => isStageSurface(touch.target))) return;
      const touches = Array.from(e.touches).filter((touch) => isStageSurface(touch.target));
      const now = Date.now();
      const interrupted = trackTouches(e, touches, now);
      if (shouldPreventStageTouch(remoteInputRef.current, isStageSurface(e.target))) {
        e.preventDefault();
        if (interrupted || blockMultiTouch()) return;
        if (!nativeScrollRef.current && !nativePinchRef.current && !touchGestureRef.current.pointers.size) return;
        if (handleNativeScroll(touches, true)) return;
        if (touches.length !== 2) return;
        const pinch = nativePinchRef.current;
        if (!pinch) {
          beginNativePinch(touches, now, false);
          return;
        }
        const first = touches.find((touch) => touch.identifier === pinch.ids[0]);
        const second = touches.find((touch) => touch.identifier === pinch.ids[1]);
        if (!first || !second) {
          beginNativePinch(touches, now, false);
          return;
        }
        const next = movePinchGesture(pinch, stageTouch(first), stageTouch(second), now);
        nativePinchRef.current = next.pinch;
        runTouchEffectsRef.current(next.effects);
      }
    };

    const onTouchEndOrCancel = (e: TouchEvent) => {
      if (!Array.from(e.changedTouches).some((touch) => isStageSurface(touch.target))) return;
      const touches = Array.from(e.touches).filter((touch) => isStageSurface(touch.target));
      const now = Date.now();
      const previousCount = nativeTouchInfoRef.current.count;
      trackTouches(e, touches, now);
      const scroll = nativeScrollRef.current;
      if (scroll) {
        if (e.type === 'touchend' && previousCount >= 3 && touches.length < 3 && !scroll.scrolled && Math.abs(scroll.remainder) > TAP_SLOP_PX) {
          scroll.scrolled = true;
          const anchor = stageLocalPoint(scroll.x, scroll.anchorY);
          runTouchEffectsRef.current([{ type: 'three-finger-scroll', ticks: Math.sign(scroll.remainder), anchor }]);
        }
        if (touches.length === 0) resetAllGesturesRef.current();
        else handleNativeScroll(touches, false);
        return;
      }
      const pinch = nativePinchRef.current;
      if (pinch) {
        if (previousCount === 2 && touches.length < 2 && e.type === 'touchend') {
          const finalTouches = [...touches, ...Array.from(e.changedTouches)];
          const first = finalTouches.find(touch => touch.identifier === pinch.ids[0]);
          const second = finalTouches.find(touch => touch.identifier === pinch.ids[1]);
          if (first && second) {
            runTouchEffectsRef.current(finishPinchGesture(pinch, stageTouch(first), stageTouch(second), now));
          }
        }
        if (touches.length === 0) nativePinchRef.current = null;
        return;
      }
      // Authoritative zombie-pointer recovery: if OS reports 0 fingers on screen while
      // tracked pointers remain (missed pointerup/pointercancel), sweep back to 'idle' safely.
      if (touches.length === 0 && touchGestureRef.current.pointers.size > 0) {
        if (zeroTouchTimerRef.current !== null) {
          window.clearTimeout(zeroTouchTimerRef.current);
        }
        const delay = e.type === 'touchcancel' ? 0 : 60;
        zeroTouchTimerRef.current = window.setTimeout(() => {
          zeroTouchTimerRef.current = null;
          if (
            nativeTouchInfoRef.current.count === 0 &&
            touchGestureRef.current.pointers.size > 0
          ) {
            resetAllGesturesRef.current();
          }
        }, delay);
      }
    };

    const onWindowBlur = resetSessionPointer;

    const onVisibilityChange = () => {
      if (document.hidden) {
        resetSessionPointer();
      }
    };

    const onWheelNative = (e: WheelEvent) => {
      if (remoteInputRef.current && isStageSurface(e.target)) {
        wheelHandlerRef.current(e);
      }
    };

    const onWindowWheel = (e: WheelEvent) => {
      if (shouldPreventWindowWheel(remoteInputRef.current, isInsideScrollableChrome(e.target))) {
        e.preventDefault();
      }
    };

    const onWindowAuxOrNavMouse = (e: MouseEvent) => {
      if (
        remoteInputRef.current &&
        isBrowserNavOrAuxButton(e.button) &&
        !isInsideScrollableChrome(e.target)
      ) {
        e.preventDefault();
      }
    };

    const onWindowDragOrSelect = (e: Event) => {
      if (remoteInputRef.current && !isInsideScrollableChrome(e.target)) {
        e.preventDefault();
      }
    };

    el.addEventListener('gesturestart', onGesture, { passive: false });
    el.addEventListener('gesturechange', onGesture, { passive: false });
    el.addEventListener('gestureend', onGesture, { passive: false });
    el.addEventListener('touchstart', onTouchStart, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEndOrCancel, { passive: true });
    el.addEventListener('touchcancel', onTouchEndOrCancel, { passive: true });
    el.addEventListener('wheel', onWheelNative, { passive: false });
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('pagehide', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('wheel', onWindowWheel, { passive: false, capture: true });
    window.addEventListener('mousedown', onWindowAuxOrNavMouse, true);
    window.addEventListener('mouseup', onWindowAuxOrNavMouse, true);
    window.addEventListener('auxclick', onWindowAuxOrNavMouse, true);
    window.addEventListener('dragstart', onWindowDragOrSelect, true);
    window.addEventListener('selectstart', onWindowDragOrSelect, true);

    return () => {
      if (zeroTouchTimerRef.current !== null) {
        window.clearTimeout(zeroTouchTimerRef.current);
        zeroTouchTimerRef.current = null;
      }
      el.removeEventListener('gesturestart', onGesture);
      el.removeEventListener('gesturechange', onGesture);
      el.removeEventListener('gestureend', onGesture);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEndOrCancel);
      el.removeEventListener('touchcancel', onTouchEndOrCancel);
      el.removeEventListener('wheel', onWheelNative);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('pagehide', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('wheel', onWindowWheel, { capture: true });
      window.removeEventListener('mousedown', onWindowAuxOrNavMouse, true);
      window.removeEventListener('mouseup', onWindowAuxOrNavMouse, true);
      window.removeEventListener('auxclick', onWindowAuxOrNavMouse, true);
      window.removeEventListener('dragstart', onWindowDragOrSelect, true);
      window.removeEventListener('selectstart', onWindowDragOrSelect, true);
    };
  }, []);
}
