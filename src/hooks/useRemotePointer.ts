import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type PointerEvent, type RefObject, type SetStateAction } from 'react';
import { applyMouseButtonSwap, type DisplayPrefs } from '../lib/displayPrefs';
import {
  canUseTwoFingerScroll,
  createTouchGestureState,
  gestureLongPressTimeout,
  gesturePointerDown,
  gesturePointerMove,
  gesturePointerUpOrCancel,
  LONG_PRESS_MS,
  resetTouchGestureState,
  retainTrackpadMotion,
  shouldCancelLongPress,
  trackpadGain,
  type PinchGestureData,
  type TouchGestureEffect,
  type TouchGestureState,
} from '../lib/gestures';
import { mapToRemote, mapToRemoteClamped, type Point, type ViewTransform } from '../lib/mapping';
import { isStageSurfaceTarget } from '../lib/inputScope';
import { NO_INSETS, type SafeAreaInsets } from '../lib/safeArea';
import type { ClientMessage } from '../lib/protocol';
import type { VideoDecoderController } from '../lib/workerDecoder';
import { useMousePanel } from './useMousePanel';
import { useTouchButtons } from './useTouchButtons';
import { useRemoteCursor } from './useRemoteCursor';
import { useStageNativeEvents } from './useStageNativeEvents';

function isTouchGeneratedMouse(event: PointerEvent<HTMLElement>) {
  const source = event.nativeEvent as { sourceCapabilities?: { firesTouchEvents: boolean } | null };
  return event.pointerType === 'mouse' && source.sourceCapabilities?.firesTouchEvents === true;
}

interface Options {
  isCoarseDevice: boolean;
  touchMode: boolean;
  setTouchMode: Dispatch<SetStateAction<boolean>>;
  isMobileViewport: boolean;
  isTouchLayout: boolean;
  remoteInput: boolean;
  allowPageZoom?: boolean;
  send: (message: ClientMessage) => void;
  cancelPendingMove?: () => void;
  awaitingFreshFrame?: boolean;
  displayPrefsRef: RefObject<DisplayPrefs>;
  stageRef: RefObject<HTMLElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  cursorElRef: RefObject<HTMLDivElement | null>;
  cursorCanvasRef: RefObject<HTMLCanvasElement | null>;
  cursorShape: { pixels: ImageData; hotX: number; hotY: number } | null;
  sizeRef: RefObject<{ width: number; height: number }>;
  cursorRef: RefObject<Point>;
  lastInputPointRef: RefObject<Point | null>;
  followCursorRef: RefObject<(x: number, y: number) => void>;
  viewRef: RefObject<ViewTransform>;
  view: ViewTransform;
  box: { w: number; h: number; safeArea?: SafeAreaInsets };
  keyboardLayout: { bottomInset: number };
  remoteW: number;
  remoteH: number;
  panBy: (dx: number, dy: number, manual?: boolean) => void;
  setScaleAround: (nextScale: number, anchorX: number, anchorY: number) => void;
  applyPinchStepRef: RefObject<(
    prevMidX: number, prevMidY: number, prevDist: number,
    nextMidX: number, nextMidY: number, nextDist: number,
  ) => void>;
  openSoftKeyboard: (source: 'auto') => void;
  decoderRef?: RefObject<Pick<VideoDecoderController, 'watchCaret'> | null>;
  softKeys: boolean;
  textCursor: boolean;
  chromeRef: RefObject<{ menu: boolean; submenu: boolean; dialog: boolean }>;
  closeChrome: () => void;
  captureComposingRef: RefObject<boolean>;
  focusDesktopCapture: (force?: boolean, anchor?: { x: number; y: number }) => void;
  toolbarExpanded: boolean;
  toolbarPinned: boolean;
  setToolbarExpanded: Dispatch<SetStateAction<boolean>>;
  onInputBlocked?: (reason: 'viewOnlyActive' | 'softFinishComposition') => void;
}

export function useRemotePointer({
  cancelPendingMove,
  awaitingFreshFrame = false,
  isCoarseDevice,
  touchMode,
  setTouchMode,
  isMobileViewport,
  isTouchLayout,
  remoteInput,
  allowPageZoom = false,
  send,
  displayPrefsRef,
  stageRef,
  canvasRef,
  cursorElRef,
  cursorCanvasRef,
  cursorShape,
  sizeRef,
  cursorRef,
  lastInputPointRef,
  followCursorRef,
  viewRef,
  view,
  box,
  keyboardLayout,
  remoteW,
  remoteH,
  panBy,
  setScaleAround,
  applyPinchStepRef,
  openSoftKeyboard,
  decoderRef,
  softKeys,
  textCursor,
  chromeRef,
  closeChrome,
  captureComposingRef,
  focusDesktopCapture,
  toolbarExpanded,
  toolbarPinned,
  setToolbarExpanded,
  onInputBlocked,
}: Options) {
  const [virtualCursorVisible, setVirtualCursorVisible] = useState(false);
  const softKeyboardComposingRef = useRef(false);

  const touchGestureRef = useRef<TouchGestureState>(createTouchGestureState());
  const nativeScrollRef = useRef<{ y: number; remainder: number; count: number; x: number; anchorY: number; scrolled: boolean } | null>(null);
  const nativePinchRef = useRef<PinchGestureData | null>(null);
  const nativeTouchInfoRef = useRef<{ count: number; updatedAt: number; interrupted?: boolean }>({ count: 0, updatedAt: 0 });
  const zeroTouchTimerRef = useRef<number | null>(null);
  const wheelAccumRef = useRef({ x: 0, y: 0 });
  const lastTouchAtRef = useRef(0);
  const gestureTimerRef = useRef<number | null>(null);
  const touchModeRef = useRef(touchMode);
  touchModeRef.current = touchMode;
  // The keyboard temporarily covers the panel without changing the session's toolbar choice.
  const [mousePanelEnabled, setMousePanelEnabled] = useState(false);
  const mousePanelOpen = mousePanelEnabled && !softKeys && !awaitingFreshFrame;

  // Desktop pointer state
  const desktopDragRef = useRef<{
    pointerId: number;
    mode: 'remote' | 'pan';
    button: 'left' | 'right' | 'middle';
    lastX: number;
    lastY: number;
  } | null>(null);

  const remoteInputRef = useRef(remoteInput);
  remoteInputRef.current = remoteInput;
  // Direct touch moves the mouse with the click. Its new shape can arrive several frames later.
  const textCursorRef = useRef(textCursor);
  textCursorRef.current = textCursor;
  // A text-shaped mouse also appears over read-only pages. Wait for the caret
  // in the video, and stop watching as soon as another action supersedes the tap.
  const caretWatch = useRef<(() => void) | undefined>(undefined);
  const cancelCaretWatch = useCallback(() => {
    caretWatch.current?.();
    caretWatch.current = undefined;
  }, []);
  const autoKeyboard = displayPrefsRef.current.autoKeyboard;
  useEffect(() => {
    if (!remoteInput || softKeys || !autoKeyboard) return;
    const events = ['pointerdown', 'keydown', 'wheel', 'blur', 'pagehide'] as const;
    for (const event of events) window.addEventListener(event, cancelCaretWatch, true);
    document.addEventListener('visibilitychange', cancelCaretWatch);
    return () => {
      cancelCaretWatch();
      for (const event of events) window.removeEventListener(event, cancelCaretWatch, true);
      document.removeEventListener('visibilitychange', cancelCaretWatch);
    };
  }, [remoteInput, softKeys, autoKeyboard, cancelCaretWatch]);
  const {
    localCursorActiveUntilRef,
    cancelQueuedMove,
    flushMove,
    queueMove,
    cursorPoint,
    placeCursor,
    placeLocalCursor,
  } = useRemoteCursor({
    send,
    remoteInputRef,
    displayPrefsRef,
    sizeRef,
    cursorRef,
    cursorElRef,
    cursorCanvasRef,
    cursorShape,
    followCursorRef,
    viewRef,
    view,
    box,
    remoteW,
    remoteH,
    mousePanelOpen,
    virtualCursorVisible,
  });

  const canTwoFingerScrollRef = useRef<() => boolean>(() => false);
  canTwoFingerScrollRef.current = () => {
    if (!remoteInputRef.current || displayPrefsRef.current.viewOnly) return false;
    const stage = stageRef.current?.getBoundingClientRect();
    if (!stage) return false;
    const stageW = stage.width > 0 ? stage.width : box.w;
    const stageH = stage.height > 0 ? stage.height : box.h;
    const safe = box.safeArea ?? NO_INSETS;
    const { panX, panY, scale } = viewRef.current;
    const viewport = window.visualViewport;
    const left = viewport ? viewport.offsetLeft - stage.left : 0;
    const top = viewport ? viewport.offsetTop - stage.top : 0;
    const right = Math.min(stageW - safe.right, viewport ? left + viewport.width : stageW);
    const bottom = Math.min(stageH - Math.max(keyboardLayout.bottomInset, safe.bottom), viewport ? top + viewport.height : stageH);
    return canUseTwoFingerScroll({
      remoteW,
      remoteH,
      scale,
      panX,
      panY,
      visibleLeft: Math.max(safe.left, left),
      visibleTop: Math.max(safe.top, top),
      visibleRight: right,
      visibleBottom: bottom,
    });
  };

  const buttons = useTouchButtons({
    send, displayPrefsRef, remoteInputRef, lastInputPointRef, cursorPoint, cancelQueuedMove, flushMove,
  });

  const { press, release, finishClick, wheel, drag: touchDrag, feedback, setFeedback } = buttons;

  const clearGestureTimer = useCallback(() => {
    if (gestureTimerRef.current !== null) {
      window.clearTimeout(gestureTimerRef.current);
      gestureTimerRef.current = null;
    }
  }, []);

  const { contact, hold, bind, layoutRef, layout, beginLayout, endLayout } = useMousePanel(buttons, cursorPoint, local => {
    const { pointers, single } = touchGestureRef.current;
    if (!remoteInputRef.current || displayPrefsRef.current.viewOnly || touchMode || desktopDragRef.current ||
        nativePinchRef.current || nativeScrollRef.current || pointers.size > 1) return false;
    // A committed swipe or long press takes priority over layout adjustments.
    if (local && single && (single.longFired || shouldCancelLongPress(single.maxMoved, single.mode))) return false;
    clearGestureTimer();
    finishClick();
    wheelAccumRef.current = { x: 0, y: 0 };
    if (local) {
      // A resting finger on the stage must not become a click when it lifts.
      cancelQueuedMove();
      touchGestureRef.current = createTouchGestureState();
    } else {
      touchGestureRef.current = retainTrackpadMotion(touchGestureRef.current);
    }
    return true;
  }, (dx, dy, elapsedMs) => {
    // With two fingers, only the one on the desktop steers the cursor.
    if (touchGestureRef.current.pointers.size || touchDrag.current?.owner !== 'press') return;
    runTouchEffects([{ type: 'cursor-move', dx, dy, elapsedMs }]);
  }, point => watchAfterTap(point));

  const panelDragging = () => touchDrag.current?.owner === 'press' || touchDrag.current?.owner === 'lock';
  const panelOwnsInput = useCallback(() =>
    layoutRef.current !== null || contact.current !== null || panelDragging(),
  [layoutRef, contact, touchDrag]);

  const watchAfterTap = useCallback((pos: Point) => {
    const { autoKeyboard, swapMouseButtons, viewOnly } = displayPrefsRef.current;
    if (!autoKeyboard || swapMouseButtons || viewOnly || softKeys || !remoteInputRef.current ||
        touchGestureRef.current.pointers.size || panelOwnsInput()) return;
    cancelCaretWatch();
    caretWatch.current = decoderRef?.current?.watchCaret?.(pos, location => {
      caretWatch.current = undefined;
      const prefs = displayPrefsRef.current;
      if (!remoteInputRef.current || !prefs.autoKeyboard || prefs.viewOnly || document.hidden ||
          chromeRef.current.menu || chromeRef.current.dialog || panelOwnsInput() ||
          touchGestureRef.current.pointers.size || desktopDragRef.current) return;
      if (Math.hypot(pos.x - cursorRef.current.x, pos.y - cursorRef.current.y) > 8) return;
      // A distant blink might belong to a different field. Require a text pointer at the tap too.
      if (location === 'same-row' && !textCursorRef.current) return;
      openSoftKeyboard('auto');
    });
  }, [cancelCaretWatch, chromeRef, cursorRef, decoderRef, displayPrefsRef, openSoftKeyboard, panelOwnsInput, softKeys]);

  const blockMultiTouch = useCallback(() =>
    !!desktopDragRef.current || panelOwnsInput() || touchGestureRef.current.single?.intent === 'move-only', [panelOwnsInput]);

  // A physical mouse/pen cannot release a button held by a touch gesture or
  // reposition a wheel event. The same rule applies in the opposite direction.
  const touchOwnsInput = () => Boolean(
    layoutRef.current || contact.current || touchDrag.current || touchGestureRef.current.pointers.size ||
    nativePinchRef.current || nativeScrollRef.current,
  );

  const prepareDesktopInput = () => {
    if (desktopDragRef.current || touchOwnsInput()) return false;
    finishClick();
    if (touchGestureRef.current.lastTapUpAt !== null) touchGestureRef.current = createTouchGestureState();
    return true;
  };

  const syncPhysicalCursor = (pos: Point) => {
    if (isTouchLayout) placeLocalCursor(pos.x, pos.y);
  };

  const clickButton = useCallback((button: 'left' | 'right', x: number, y: number) => {
    if (touchModeRef.current) placeLocalCursor(x, y);
    press(button, { x, y });
  }, [placeLocalCursor, press]);

  // Helper: map stage client coords to remote coords
  const stageLocalPoint = useCallback((clientX: number, clientY: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: clientX, y: clientY };

    return { x: clientX - rect.left, y: clientY - rect.top };
  }, []);

  const remoteFromLocal = useCallback(
    (localX: number, localY: number) =>
      mapToRemote(localX, localY, remoteW, remoteH, viewRef.current),
    [remoteW, remoteH],
  );

  const remoteFromLocalClamped = useCallback(
    (localX: number, localY: number) =>
      mapToRemoteClamped(localX, localY, remoteW, remoteH, viewRef.current),
    [remoteW, remoteH],
  );

  const getGestureDiagnostics = useCallback(() => {
    const count = nativeTouchInfoRef.current.count;
    if (nativeScrollRef.current) return { phase: count >= 3 ? 'three-finger' : 'cooldown', count };
    if (nativePinchRef.current) return { phase: count === 2 ? 'pinch' : 'cooldown', count };
    const state = touchGestureRef.current;
    return { phase: state.phase, count: state.pointers.size };
  }, []);

  const runTouchEffectsRef = useRef<(effects: TouchGestureEffect[]) => void>(() => {});

  const runTouchEffects = useCallback(
    (effects: TouchGestureEffect[]) => {
      for (const ef of effects) {
        if (panelOwnsInput() && ef.type !== 'cursor-move' && ef.type !== 'cancel-gesture-timer') continue;
        // Moving the viewport is safe while choosing a word. A click could redirect it to a different field.
        if ((softKeyboardComposingRef.current || captureComposingRef.current) &&
            (ef.type === 'tap-click' || ef.type === 'long-press' ||
            ef.type === 'two-finger-tap' || ef.type === 'start-touch-drag' || ef.type === 'start-trackpad-drag')) {
          if (ef.type === 'tap-click') touchGestureRef.current = createTouchGestureState();
          onInputBlocked?.('softFinishComposition');
          continue;
        }
        switch (ef.type) {
          case 'cancel-gesture-timer':
            clearGestureTimer();
            break;
          case 'arm-drag':
          case 'arm-long-press': {
            clearGestureTimer();
            const targetId = ef.pointerId;
            gestureTimerRef.current = window.setTimeout(() => {
              gestureTimerRef.current = null;
              const state = touchGestureRef.current;
              const finger = state.single;
              if (!finger || finger.pointerId !== targetId) return;
              const next = ef.type === 'arm-long-press'
                ? gestureLongPressTimeout(state, targetId)
                : gesturePointerMove(state, targetId, finger.lastX, finger.lastY,
                  { mode: finger.mode, now: Date.now(), confirmDrag: true });
              touchGestureRef.current = next.state;
              runTouchEffectsRef.current(next.effects);
            }, ef.type === 'arm-long-press' ? LONG_PRESS_MS : ef.delay);
            break;
          }
          case 'long-press': {
            if (!remoteInputRef.current) break;
            if (isTouchLayout && chromeRef.current.menu) {
              const dismissOnly = chromeRef.current.submenu;
              closeChrome();
              if (dismissOnly) {
                touchGestureRef.current = createTouchGestureState();
                break;
              }
            }
            if (displayPrefsRef.current.viewOnly) break;
            const pos = touchModeRef.current
              ? remoteFromLocal(ef.x, ef.y)
              : cursorPoint();
            if (pos) {
              clickButton('right', pos.x, pos.y);
            }
            break;
          }
          case 'start-trackpad-drag':
            press('left', cursorPoint(), 'gesture');
            break;
          case 'start-touch-drag': {
            if (!remoteInputRef.current || displayPrefsRef.current.viewOnly) break;
            const startPos = remoteFromLocal(ef.x, ef.y);
            if (startPos) {
              placeLocalCursor(startPos.x, startPos.y);
              press('left', startPos, 'gesture');
            }
            break;
          }
          case 'move-touch-drag': {
            if (!remoteInputRef.current || displayPrefsRef.current.viewOnly || touchDrag.current?.owner !== 'gesture') break;
            const curPos = remoteFromLocalClamped(ef.x, ef.y);
            if (curPos) {
              placeLocalCursor(curPos.x, curPos.y);
              queueMove(curPos);
            }
            break;
          }
          case 'end-drag':
          case 'release-stuck-drag': {
            const point = touchModeRef.current ? remoteFromLocalClamped(ef.x, ef.y) : null;
            release('gesture', point ?? cursorPoint(), ef.type === 'end-drag');
            break;
          }
          case 'cursor-move': {
            const action = contact.current?.action;
            if (action === 'wheel' || action === 'up' || action === 'down') break;
            if (contact.current?.action === 'left') contact.current.moved = true;
            finishClick();
            const { trackpadSensitivity, trackpadAcceleration } = displayPrefsRef.current;
            const gain = trackpadGain(ef.dx, ef.dy, ef.elapsedMs, trackpadSensitivity, trackpadAcceleration);
            const factor = gain / Math.max(0.01, viewRef.current.scale);
            placeLocalCursor(cursorRef.current.x + ef.dx * factor, cursorRef.current.y + ef.dy * factor);
            if (remoteInputRef.current && !displayPrefsRef.current.viewOnly) {
              queueMove(cursorPoint());
            }
            break;
          }
          case 'tap-click': {
            if (!remoteInputRef.current) break;
            if (isTouchLayout && chromeRef.current.menu) {
              const dismissOnly = chromeRef.current.submenu;
              closeChrome();
              if (dismissOnly) {
                // Dismissing a panel must not arm a double tap or drag on the desktop.
                touchGestureRef.current = createTouchGestureState();
                break;
              }
            }
            if (displayPrefsRef.current.viewOnly) break;
            const pos = touchModeRef.current
              ? remoteFromLocal(ef.x, ef.y)
              : cursorPoint();
            if (pos) {
              clickButton('left', pos.x, pos.y);
              watchAfterTap(pos);
            }
            break;
          }
          case 'two-finger-tap': {
            if (!remoteInputRef.current) break;
            if (isTouchLayout && chromeRef.current.menu) {
              const dismissOnly = chromeRef.current.submenu;
              closeChrome();
              if (dismissOnly) {
                touchGestureRef.current = createTouchGestureState();
                break;
              }
            }
            if (displayPrefsRef.current.viewOnly) break;
            const pos = touchModeRef.current
              ? remoteFromLocal(ef.x, ef.y)
              : cursorPoint();
            if (pos) {
              clickButton('right', pos.x, pos.y);
            }
            break;
          }
          case 'pinch':
            applyPinchStepRef.current(
              ef.prevMidX,
              ef.prevMidY,
              ef.prevDist,
              ef.nextMidX,
              ef.nextMidY,
              ef.nextDist,
            );
            break;
          case 'two-finger-scroll':
          case 'three-finger-scroll': {
            const point = touchModeRef.current
              ? remoteFromLocal(ef.anchor.x, ef.anchor.y)
                ?? lastInputPointRef.current
                ?? (remoteW > 0 && remoteH > 0 ? { x: Math.floor(remoteW / 2), y: Math.floor(remoteH / 2) } : null)
              : cursorPoint();
            if (point) wheel(ef.ticks, point);
            break;
          }
        }
      }
    },
    [
      watchAfterTap,
      captureComposingRef,
      onInputBlocked,
      clearGestureTimer,
      clickButton,
      closeChrome,
      cursorPoint,
      finishClick,
      press,
      release,
      contact,
      touchDrag,
      panelOwnsInput,
      wheel,
      isTouchLayout,
      placeLocalCursor,
      queueMove,
      remoteFromLocal,
      remoteFromLocalClamped,
      remoteW,
      remoteH,
    ],
  );
  runTouchEffectsRef.current = runTouchEffects;

  const resetAllGestures = useCallback(() => {
    if (zeroTouchTimerRef.current !== null) {
      window.clearTimeout(zeroTouchTimerRef.current);
      zeroTouchTimerRef.current = null;
    }
    nativeScrollRef.current = null;
    nativePinchRef.current = null;
    wheelAccumRef.current = { x: 0, y: 0 };

    const next = resetTouchGestureState(touchGestureRef.current);
    touchGestureRef.current = next.state;
    runTouchEffectsRef.current(next.effects);

    const drag = desktopDragRef.current;
    if (drag) {
      desktopDragRef.current = null;
      if (drag.mode === 'remote' && !displayPrefsRef.current.viewOnly) {
        cancelQueuedMove();
        const pos = remoteFromLocalClamped(drag.lastX, drag.lastY);
        if (pos) {
          send({ type: 'mouse', action: 'up', button: drag.button, x: pos.x, y: pos.y });
        }
      }
    }
  }, [cancelQueuedMove, remoteFromLocalClamped, send]);

  const resetAllGesturesRef = useRef(resetAllGestures);
  resetAllGesturesRef.current = resetAllGestures;

  // Native pinch handoff only resets stage gestures. Session interruptions also
  // release panel buttons, even if the controlling finger never reports an up.
  const resetSessionPointer = useCallback(() => {
    cancelPendingMove?.();
    cancelCaretWatch();
    if (nativeTouchInfoRef.current.count) nativeTouchInfoRef.current.interrupted = true;
    endLayout();
    contact.current = null;
    resetAllGesturesRef.current();
    finishClick();
    release();
    setFeedback(null);
    cancelQueuedMove();
  }, [contact, finishClick, release, cancelQueuedMove, setFeedback, endLayout, cancelCaretWatch, cancelPendingMove]);

  const viewOnly = displayPrefsRef.current.viewOnly;
  const pointerInitialized = useRef(false);
  useEffect(() => {
    // The initial state is already idle. Only reset on subsequent session or layout changes.
    if (!pointerInitialized.current) {
      pointerInitialized.current = true;
      return;
    }
    // The video overlay already hides the panel during a temporary resize.
    // Release pressed buttons without changing the user's selected input mode.
    if ((!remoteInput && !awaitingFreshFrame) || !isTouchLayout || viewOnly || touchMode) setMousePanelEnabled(false);
    resetSessionPointer();
  }, [remoteInput, awaitingFreshFrame, isTouchLayout, viewOnly, touchMode, resetSessionPointer, remoteW, remoteH]);

  const releasePanelInput = useCallback(() => {
    endLayout();
    contact.current = null;
    release('press');
    release('lock');
  }, [release, contact, endLayout]);

  useLayoutEffect(() => {
    // An intervening toolbar action breaks a double tap, but must not interrupt
    // an active stage swipe, pinch, long press or physical mouse drag.
    const gesture = touchGestureRef.current;
    if (gesture.phase === 'idle' && gesture.lastTapUpAt !== null) {
      touchGestureRef.current = createTouchGestureState();
    }
    if (!mousePanelOpen && panelOwnsInput()) releasePanelInput();
  }, [mousePanelOpen, softKeys, panelOwnsInput, releasePanelInput]);

  // The palm moves the pointer from its current hotspot, never from the finger's
  // absolute position (the mouse may be parked in a letterbox bar).
  const movePanelPointer = (dx: number, dy: number) => {
    if (layoutRef.current !== 'move' || !remoteInputRef.current || displayPrefsRef.current.viewOnly || (!dx && !dy)) return;
    const { scale } = viewRef.current;
    if (scale <= 0) return;
    const { x, y } = cursorRef.current;
    placeLocalCursor(x + dx / scale, y + dy / scale);
    queueMove(cursorPoint());
  };

  const mousePanel = {
    open: mousePanelOpen,
    toggle: () => setMousePanelEnabled(enabled => !enabled),
    hide: () => setMousePanelEnabled(false),
    releaseInput: releasePanelInput,
    hold, bind, layout, beginLayout, endLayout, movePointer: movePanelPointer,
  };

  // Pointer handlers on stage
  const handlePointerDown = (e: PointerEvent<HTMLElement>) => {
    if (!remoteInput || layoutRef.current) return;
    // Ignore events originating from interactive overlays/chrome inside the stage
    if (!isStageSurfaceTarget(e.target, stageRef.current, canvasRef.current)) return;

    if (toolbarExpanded && !toolbarPinned) {
      setToolbarExpanded(false);
    }

    const isTouch = e.pointerType === 'touch';
    if (isTouchGeneratedMouse(e)) return;
    if (isTouch && !e.isPrimary && nativeTouchInfoRef.current.interrupted) return;

    if (isTouch && (desktopDragRef.current || nativeScrollRef.current || nativePinchRef.current)) return;
    const local = stageLocalPoint(e.clientX, e.clientY);

    if (!isTouch) {
      if (isTouchLayout && chromeRef.current.submenu) {
        e.preventDefault();
        closeChrome();
        return;
      }
      // Browser Back/Forward side buttons (3/4) have no remote equivalent. Without this guard
      // they fell through to the "left" mapping below and produced phantom left clicks.
      if (e.button > 2 || !prepareDesktopInput()) return;
      setVirtualCursorVisible(false);

      // Alt+LeftDrag pans only when the picture is larger than the stage. Otherwise Alt+click
      // (VS Code multi-cursor, Linux window move, design tools) must reach the remote host.
      // Middle-drag in view-only mode always pans.
      const stage = stageRef.current;
      const safe = box.safeArea ?? NO_INSETS;
      const canPan = Boolean(stage) && (
        remoteW * viewRef.current.scale > stage!.clientWidth - safe.left - safe.right + 1 ||
        remoteH * viewRef.current.scale > stage!.clientHeight - safe.top - safe.bottom + 1);
      const shouldPan = (e.button === 0 && e.altKey && canPan) || (e.button === 1 && displayPrefsRef.current.viewOnly);
      if (shouldPan) {
        e.preventDefault();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Ignore NotFoundError on synthetic or already-lifted pointers
        }
        desktopDragRef.current = {
          pointerId: e.pointerId,
          mode: 'pan',
          button: 'left',
          lastX: local.x,
          lastY: local.y,
        };
        return;
      }

      if (softKeyboardComposingRef.current || captureComposingRef.current) {
        e.preventDefault();
        onInputBlocked?.('softFinishComposition');
        return;
      }
      if (displayPrefsRef.current.viewOnly) {
        onInputBlocked?.('viewOnlyActive');
        return;
      }

      const pos = remoteFromLocal(local.x, local.y);
      if (!pos) return;
      const rawBtn = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
      const btn = applyMouseButtonSwap(rawBtn, displayPrefsRef.current.swapMouseButtons);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore NotFoundError on synthetic or already-lifted pointers
      }
      desktopDragRef.current = {
        pointerId: e.pointerId,
        mode: 'remote',
        button: btn,
        lastX: local.x,
        lastY: local.y,
      };
      // Prevent the follow-up mousedown default action from blurring the hidden IME capture input.
      e.preventDefault();
      // Arm hidden capture input on desktop clicks and anchor it near the pointer so OS IME candidates follow the cursor
      focusDesktopCapture(e.pointerType === 'mouse', local);
      // Always cancel stale rAF moves and sync cursor position BEFORE mouse down so window drags hit the exact titlebar
      cancelQueuedMove();
      syncPhysicalCursor(pos);
      send({ type: 'mouse', action: 'move', x: pos.x, y: pos.y });
      send({ type: 'mouse', action: 'down', button: btn, x: pos.x, y: pos.y });
      return;
    }

    // Touch interaction driven strictly by deterministic TouchGestureState FSM
    e.preventDefault();
    if (blockMultiTouch() && touchGestureRef.current.pointers.size > 0) return;
    finishClick();
    const now = Date.now();
    lastTouchAtRef.current = now;
    if (zeroTouchTimerRef.current !== null) {
      window.clearTimeout(zeroTouchTimerRef.current);
      zeroTouchTimerRef.current = null;
    }
    if (!touchMode) {
      setVirtualCursorVisible(true);
    }

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore NotFoundError on synthetic or rapid multi-touch pointers
    }

    // A secondary pointerdown often precedes its touchstart; the previous native count is still one.
    const liveTouchCount =
      e.isPrimary && now - nativeTouchInfoRef.current.updatedAt <= 120
        ? nativeTouchInfoRef.current.count
        : null;

    const next = gesturePointerDown(touchGestureRef.current, e.pointerId, local.x, local.y, {
      mode: touchMode ? 'touch' : 'mouse',
      moveOnly: panelOwnsInput(),
      twoFingerScrollEnabled: touchGestureRef.current.pointers.size === 1 && canTwoFingerScrollRef.current(),
      now,
      isPrimary: e.isPrimary,
      liveTouchCount,
    });
    touchGestureRef.current = next.state;
    runTouchEffects(next.effects);
  };

  const handlePointerMove = (e: PointerEvent<HTMLElement>) => {
    if (!remoteInput) return;

    const isTouch = e.pointerType === 'touch';
    if (isTouchGeneratedMouse(e)) return;

    if (isTouch && (nativeScrollRef.current || nativePinchRef.current)) return;
    const local = stageLocalPoint(e.clientX, e.clientY);

    if (!isTouch) {
      const drag = desktopDragRef.current;
      if (touchOwnsInput() || (drag && drag.pointerId !== e.pointerId)) return;
      if (!drag && !isStageSurfaceTarget(e.target, stageRef.current, canvasRef.current)) return;
      if (drag && drag.pointerId === e.pointerId && drag.mode === 'pan') {
        const dx = local.x - drag.lastX;
        const dy = local.y - drag.lastY;
        drag.lastX = local.x;
        drag.lastY = local.y;
        panBy(dx, dy);
        return;
      }

      if (displayPrefsRef.current.viewOnly) return;
      const isRemoteDrag = drag?.mode === 'remote';
      if (isRemoteDrag && drag) {
        drag.lastX = local.x;
        drag.lastY = local.y;
      }
      const pos = isRemoteDrag
        ? remoteFromLocalClamped(local.x, local.y)
        : remoteFromLocal(local.x, local.y);
      if (pos) {
        finishClick();
        syncPhysicalCursor(pos);
        if (isRemoteDrag) {
          cancelQueuedMove();
          send({ type: 'mouse', action: 'move', x: pos.x, y: pos.y });
        } else {
          queueMove(pos);
        }
      }
      return;
    }

    if (!touchGestureRef.current.pointers.has(e.pointerId)) return;
    const now = Date.now();
    lastTouchAtRef.current = now;

    const next = gesturePointerMove(touchGestureRef.current, e.pointerId, local.x, local.y, {
      mode: touchMode ? 'touch' : 'mouse',
      panelDrag: panelDragging(),
      now,
    });
    touchGestureRef.current = next.state;
    runTouchEffects(next.effects);
  };

  const handlePointerUpOrCancel = (e: PointerEvent<HTMLElement>) => {
    const isTouch = e.pointerType === 'touch';
    // Always honor the captured pointer's release, even after a recent touch.
    if (isTouch && (nativeScrollRef.current || nativePinchRef.current)) return;
    const local = stageLocalPoint(e.clientX, e.clientY);

    if (!isTouch) {
      const drag = desktopDragRef.current;
      if (drag && drag.pointerId === e.pointerId) {
        desktopDragRef.current = null;
        if (drag.mode === 'remote' && !displayPrefsRef.current.viewOnly) {
          cancelQueuedMove();
          const pos = e.type === 'pointercancel'
            ? remoteFromLocalClamped(drag.lastX, drag.lastY)
            : remoteFromLocalClamped(local.x, local.y);
          if (pos) {
            syncPhysicalCursor(pos);
            if (e.type === 'pointerup' && drag.button === 'left') lastInputPointRef.current = pos;
            send({ type: 'mouse', action: 'move', x: pos.x, y: pos.y });
            send({ type: 'mouse', action: 'up', button: drag.button, x: pos.x, y: pos.y });
          }
        }
      }
      return;
    }

    // Untracked pointer IDs (e.g. pointerup bubbling from MobileDock / SessionHandle / SoftKeyboardBar) are ignored
    if (!touchGestureRef.current.pointers.has(e.pointerId)) return;

    const now = Date.now();
    lastTouchAtRef.current = now;
    const kind: 'up' | 'cancel' = e.type === 'pointerup' ? 'up' : 'cancel';

    const next = gesturePointerUpOrCancel(
      touchGestureRef.current,
      e.pointerId,
      local.x,
      local.y,
      kind,
      { now, panelDrag: panelDragging() },
    );
    touchGestureRef.current = next.state;
    runTouchEffects(next.effects);
  };

  const handleLostPointerCapture = (e: PointerEvent<HTMLElement>) => {
    if (e.pointerType === 'touch') {
      if (!touchGestureRef.current.pointers.has(e.pointerId)) return;
      const local = stageLocalPoint(e.clientX, e.clientY);
      const next = gesturePointerUpOrCancel(
        touchGestureRef.current,
        e.pointerId,
        local.x,
        local.y,
        'cancel',
        { now: Date.now() },
      );
      touchGestureRef.current = next.state;
      runTouchEffects(next.effects);
      return;
    }

    const drag = desktopDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      desktopDragRef.current = null;
      if (drag.mode === 'remote' && !displayPrefsRef.current.viewOnly) {
        cancelQueuedMove();
        const pos = remoteFromLocalClamped(drag.lastX, drag.lastY);
        if (pos) {
          send({ type: 'mouse', action: 'up', button: drag.button, x: pos.x, y: pos.y });
        }
      }
    }
  };

  useStageNativeEvents({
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
    canTwoFingerScrollRef,
    blockMultiTouch,
    prepareDesktopInput,
    nativeTouchInfoRef,
    zeroTouchTimerRef,
    wheelAccumRef,
    resetAllGesturesRef,
    resetSessionPointer,
    runTouchEffectsRef,
    stageLocalPoint,
    remoteFromLocal,
    syncPhysicalCursor,
    cancelQueuedMove,
    setScaleAround,
    send,
  });

  const handleToggleTouchMode = () => {
    resetSessionPointer();
    setVirtualCursorVisible(touchMode && (isCoarseDevice || isMobileViewport || Date.now() - lastTouchAtRef.current < 60_000));
    setTouchMode(!touchMode);
  };

  return {
    touchMode,
    softKeyboardComposingRef,
    virtualCursorVisible,
    getGestureDiagnostics,
    localCursorActiveUntilRef,
    isMousePanelDragging: panelDragging,
    placeCursor,
    resetSessionPointer,
    mousePanel,
    feedback,
    clearFeedback: () => setFeedback(null),
    handlePointerDown,
    handlePointerMove,
    handlePointerUpOrCancel,
    handleLostPointerCapture,
    handleToggleTouchMode,
  };
}
