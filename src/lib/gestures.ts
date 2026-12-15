export const TAP_SLOP_PX = 10;
export const TRACKPAD_TAP_SLOP_PX = 5;
const PANEL_TAP_SLOP_PX = 3;
export const LONG_PRESS_MS = 500;
export const DOUBLE_TAP_MS = 280;
const DRAG_JOIN_MS = 60;
export const TOUCH_SCROLL_STEP_PX = 24;
export const TWO_FINGER_TAP_MAX_MS = 350;
export const TWO_FINGER_TAP_MAX_MOVE_PX = 12;
export const STALE_POINTER_MS = 650;

export type InputPointerMode = 'touch' | 'mouse';

// Measure speed in CSS px/ms before applying viewport zoom. Ignore very short
// timestamp gaps (batched events) and cap fast swipes at twice the base gain.
export function trackpadGain(dx: number, dy: number, elapsedMs: number, sensitivity: number, accelerate: boolean) {
  const base = sensitivity / 100;
  if (!accelerate) return base;
  const speed = Math.hypot(dx, dy) / Math.max(8, elapsedMs);
  return base * Math.min(2, 0.6 + speed);
}

// Only send motion beyond the tap radius when the left-button drag begins.
export function initialPanelDrag(dx: number, dy: number) {
  const distance = Math.hypot(dx, dy);
  if (distance <= PANEL_TAP_SLOP_PX) return { dx: 0, dy: 0 };
  const scale = (distance - PANEL_TAP_SLOP_PX) / distance;
  return { dx: dx * scale, dy: dy * scale };
}

export function keyboardInset(
  innerHeight: number,
  viewportHeight: number,
  offsetTop: number,
): number {
  const inset = innerHeight - viewportHeight - offsetTop;
  if (!Number.isFinite(inset) || inset <= 0) return 0;
  return inset;
}

export function fingerDown(
  mode: InputPointerMode,
  msSinceLastTap: number | null,
): 'second-tap' | 'normal' {
  if (
    mode === 'mouse' &&
    msSinceLastTap !== null &&
    msSinceLastTap >= 0 &&
    msSinceLastTap < DOUBLE_TAP_MS
  ) {
    return 'second-tap';
  }
  return 'normal';
}

export function fingerUp(state: {
  moved: number;
  longFired: boolean;
  dragging: boolean;
  heldTooLong?: boolean;
}): 'none' | 'end-drag' | 'left-click' {
  if (state.longFired) return 'none';
  if (state.dragging) return 'end-drag';
  if (state.heldTooLong || state.moved > TAP_SLOP_PX) return 'none';
  return 'left-click';
}

export function isTwoFingerTap(midShift: number, distDelta: number): boolean {
  return midShift < TWO_FINGER_TAP_MAX_MOVE_PX && Math.abs(distDelta) < TWO_FINGER_TAP_MAX_MOVE_PX;
}

export function shouldCancelLongPress(movedPx: number, mode: InputPointerMode = 'touch'): boolean {
  return movedPx > (mode === 'mouse' ? TRACKPAD_TAP_SLOP_PX : TAP_SLOP_PX);
}

export const PAGE_ZOOM_THRESHOLD = 1.02;

/**
 * Fallback detector for iOS Safari / mobile browsers that ignore user-scalable=no.
 */
export function isPageZoomed(scale: number): boolean {
  return Number.isFinite(scale) && scale > PAGE_ZOOM_THRESHOLD;
}

/**
 * Converts accumulated vertical finger movement into discrete wheel ticks
 * and returns the remaining unconsumed pixel delta.
 */
export function consumeTouchScroll(accumulatedDy: number): {
  ticks: number;
  remainder: number;
} {
  if (Math.abs(accumulatedDy) < TOUCH_SCROLL_STEP_PX) {
    return { ticks: 0, remainder: accumulatedDy };
  }
  const steps = Math.trunc(accumulatedDy / TOUCH_SCROLL_STEP_PX);
  return {
    ticks: steps,
    remainder: accumulatedDy - steps * TOUCH_SCROLL_STEP_PX,
  };
}

export const WHEEL_PIXELS_PER_TICK = 36;
export const MAX_WHEEL_TICKS_PER_EVENT = 6;

/**
 * Converts browser WheelEvent deltas (DOM_DELTA_PIXEL / LINE / PAGE) into RustDesk wheel ticks.
 * A standard desktop mouse wheel detent (deltaY ≈ 100..120px) emits ±3 ticks for responsive scrolling,
 * while smooth trackpad gestures accumulate sub-tick deltas cleanly without being dropped.
 */
export function accumulateWheelTicks(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
  accumX: number,
  accumY: number,
  reverseVertical: boolean,
): { tx: number; ty: number; nextAccumX: number; nextAccumY: number } {
  const clampTicks = (n: number) =>
    Math.max(-MAX_WHEEL_TICKS_PER_EVENT, Math.min(MAX_WHEEL_TICKS_PER_EVENT, n));

  let rawTx = 0;
  let rawTy = 0;
  let nextAccumX = accumX;
  let nextAccumY = accumY;

  if (deltaMode === 1) {
    // DOM_DELTA_LINE (e.g. Firefox mouse wheel typically sends ±3 lines)
    rawTx = deltaX !== 0 ? Math.trunc(deltaX) || Math.sign(deltaX) : 0;
    rawTy = deltaY !== 0 ? Math.trunc(deltaY) || Math.sign(deltaY) : 0;
    nextAccumX = 0;
    nextAccumY = 0;
  } else if (deltaMode === 2) {
    // DOM_DELTA_PAGE
    rawTx = Math.sign(deltaX) * 6;
    rawTy = Math.sign(deltaY) * 6;
    nextAccumX = 0;
    nextAccumY = 0;
  } else {
    // DOM_DELTA_PIXEL: reset accumulator if scroll direction reverses
    if (deltaX !== 0 && nextAccumX !== 0 && Math.sign(deltaX) !== Math.sign(nextAccumX)) {
      nextAccumX = 0;
    }
    if (deltaY !== 0 && nextAccumY !== 0 && Math.sign(deltaY) !== Math.sign(nextAccumY)) {
      nextAccumY = 0;
    }
    nextAccumX += deltaX;
    nextAccumY += deltaY;

    if (Math.abs(nextAccumX) >= WHEEL_PIXELS_PER_TICK) {
      rawTx = Math.trunc(nextAccumX / WHEEL_PIXELS_PER_TICK);
      nextAccumX -= rawTx * WHEEL_PIXELS_PER_TICK;
    } else if (Math.abs(deltaX) >= 8 && Math.abs(nextAccumX) >= 16) {
      rawTx = Math.sign(nextAccumX);
      nextAccumX = 0;
    }

    if (Math.abs(nextAccumY) >= WHEEL_PIXELS_PER_TICK) {
      rawTy = Math.trunc(nextAccumY / WHEEL_PIXELS_PER_TICK);
      nextAccumY -= rawTy * WHEEL_PIXELS_PER_TICK;
    } else if (Math.abs(deltaY) >= 8 && Math.abs(nextAccumY) >= 16) {
      rawTy = Math.sign(nextAccumY);
      nextAccumY = 0;
    }
  }

  // RustDesk positive Y scrolls up, negative Y scrolls down (opposite of DOM deltaY)
  const rawClampedX = clampTicks(rawTx);
  const verticalDir = -rawTy;
  const rawClampedY = clampTicks(reverseVertical ? -verticalDir : verticalDir);
  const tx = rawClampedX === 0 ? 0 : rawClampedX;
  const ty = rawClampedY === 0 ? 0 : rawClampedY;
  return { tx, ty, nextAccumX, nextAccumY };
}

export const TWO_FINGER_SCROLL_EDGE_TOLERANCE_PX = 24;

export function canUseTwoFingerScroll(params: {
  remoteW: number;
  remoteH: number;
  scale: number;
  panX: number;
  panY: number;
  visibleLeft: number;
  visibleTop: number;
  visibleRight: number;
  visibleBottom: number;
}): boolean {
  const { remoteW, remoteH, scale, panX, panY, visibleLeft, visibleTop, visibleRight, visibleBottom } = params;
  const availW = visibleRight - visibleLeft;
  const availH = visibleBottom - visibleTop;
  if (remoteW <= 0 || remoteH <= 0 || scale <= 0 || availW <= 0 || availH <= 0) return false;
  const imgW = remoteW * scale;
  const imgH = remoteH * scale;
  // Enable two-finger scroll whenever the desktop is not zoomed beyond fit and
  // stays within a small pan drift of the visible viewport edges.
  return (
    imgW <= availW * 1.02 + 2 &&
    imgH <= availH * 1.02 + 2 &&
    panX >= visibleLeft - TWO_FINGER_SCROLL_EDGE_TOLERANCE_PX &&
    panY >= visibleTop - TWO_FINGER_SCROLL_EDGE_TOLERANCE_PX &&
    panX + imgW <= visibleRight + TWO_FINGER_SCROLL_EDGE_TOLERANCE_PX &&
    panY + imgH <= visibleBottom + TWO_FINGER_SCROLL_EDGE_TOLERANCE_PX
  );
}

/* -------------------------------------------------------------------------- */
/*  Deterministic Touch Gesture State Machine                                 */
/* -------------------------------------------------------------------------- */

export type TouchGesturePhase =
  | 'idle'
  | 'single'
  | 'pinch'
  | 'three-finger'
  | 'cooldown';

export interface TrackedPointer {
  id: number;
  x: number;
  y: number;
  updatedAt: number;
}

type Point = Pick<TrackedPointer, 'x' | 'y'>;
type PairAction =
  | { kind: 'viewport' }
  | { kind: 'pending'; firstMotionAt: number | null }
  | { kind: 'scroll'; remainder: number; scrolled: boolean };

export interface PinchGestureData {
  action: PairAction;
  canTap: boolean;
  ids: [number, number];
  origins: [Point, Point];
  lastPoints: [Point, Point];
  startedAt: number;
  originX: number;
  originY: number;
  originDist: number;
  prevX: number;
  prevY: number;
  prevDist: number;
  maxMidShift: number;
  maxDistDelta: number;
  maxFingerTravel: number;
}

export interface SingleTouchData {
  mode: InputPointerMode;
  intent: 'normal' | 'second-tap' | 'move-only';
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  startedAt: number;
  dragging: boolean;
  tracking: boolean;
  longFired: boolean;
  maxMoved: number;
}

export interface ThreeFingerData {
  anchor: Point;
  lastAvgY: number;
  accumY: number;
  scrolled: boolean;
}

export interface TouchGestureState {
  phase: TouchGesturePhase;
  pointers: Map<number, TrackedPointer>;
  single: SingleTouchData | null;
  pinch: PinchGestureData | null;
  threeFinger: ThreeFingerData | null;
  lastTapUpAt: number | null;
}

export type TouchGestureEffect =
  | { type: 'arm-long-press'; pointerId: number; x: number; y: number }
  | { type: 'arm-drag'; pointerId: number; delay: number }
  | { type: 'cancel-gesture-timer' }
  | { type: 'start-trackpad-drag' }
  | { type: 'start-touch-drag'; x: number; y: number }
  | { type: 'move-touch-drag'; x: number; y: number }
  | { type: 'end-drag'; x: number; y: number }
  | { type: 'release-stuck-drag'; x: number; y: number }
  | { type: 'cursor-move'; dx: number; dy: number; elapsedMs: number }
  | { type: 'tap-click'; x: number; y: number }
  | { type: 'two-finger-tap'; x: number; y: number }
  | { type: 'long-press'; x: number; y: number }
  | {
      type: 'pinch';
      prevMidX: number;
      prevMidY: number;
      prevDist: number;
      nextMidX: number;
      nextMidY: number;
      nextDist: number;
    }
  | { type: 'three-finger-scroll' | 'two-finger-scroll'; ticks: number; anchor: Point };

export interface TouchGestureTransition {
  state: TouchGestureState;
  effects: TouchGestureEffect[];
}

export interface TouchGestureDownOptions {
  mode: InputPointerMode;
  moveOnly?: boolean;
  now: number;
  isPrimary?: boolean;
  twoFingerScrollEnabled?: boolean;
  /** Physical touch count reported by native TouchEvent if recently observed, else null. */
  liveTouchCount?: number | null;
}

export interface TouchGestureMoveOptions {
  mode: InputPointerMode;
  now: number;
  confirmDrag?: boolean;
  panelDrag?: boolean;
}

export interface TouchGestureUpOptions {
  now: number;
  panelDrag?: boolean;
}

export function createTouchGestureState(lastTapUpAt: number | null = null): TouchGestureState {
  return {
    phase: 'idle',
    pointers: new Map(),
    single: null,
    pinch: null,
    threeFinger: null,
    lastTapUpAt,
  };
}

export function canStartTwoFingerTap(state: TouchGestureState, mode: InputPointerMode = 'mouse'): boolean {
  if (mode !== 'mouse' || state.phase === 'cooldown') return false;
  const single = state.single;
  if (!single) return true;
  if (single.intent === 'move-only' || single.longFired || single.dragging) return false;
  return single.intent === 'second-tap' ? single.maxMoved <= TAP_SLOP_PX : !hasMoved(single);
}

// The panel owns the buttons until the current stage finger lifts. Keep that
// finger's position, but don't replay jitter accumulated before the button press.
export function retainTrackpadMotion(state: TouchGestureState): TouchGestureState {
  const { single } = state;
  if (!single || single.mode !== 'mouse' || single.dragging) return { ...state, lastTapUpAt: null };
  return {
    ...state,
    lastTapUpAt: null,
    single: {
      ...single, intent: 'move-only', longFired: false,
      startX: single.lastX, startY: single.lastY,
      startedAt: state.pointers.get(single.pointerId)?.updatedAt ?? single.startedAt,
    },
  };
}

function hasMoved(single: SingleTouchData): boolean {
  return shouldCancelLongPress(single.maxMoved, single.mode);
}

export function makePinchSnapshot(
  p0: Point & { id: number }, p1: Point & { id: number }, now: number,
  options: { canTap: boolean; twoFingerScrollEnabled?: boolean },
): PinchGestureData {
  const midX = (p0.x + p1.x) / 2;
  const midY = (p0.y + p1.y) / 2;
  const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  return {
    canTap: options.canTap,
    action: options.twoFingerScrollEnabled
      ? { kind: 'pending', firstMotionAt: null }
      : { kind: 'viewport' },
    ids: [p0.id, p1.id],
    origins: [p0, p1],
    lastPoints: [p0, p1],
    startedAt: now,
    originX: midX,
    originY: midY,
    originDist: dist,
    prevX: midX,
    prevY: midY,
    prevDist: dist,
    maxMidShift: 0,
    maxDistDelta: 0,
    maxFingerTravel: 0,
  };
}

function withinTwoFingerTapSlop(pinch: PinchGestureData): boolean {
  return pinch.maxFingerTravel < TWO_FINGER_TAP_MAX_MOVE_PX && isTwoFingerTap(pinch.maxMidShift, pinch.maxDistDelta);
}

const PAIR_JOIN_MS = 80;
const PAIR_PARTNER_MIN_PX = 6;
const PAIR_PINCH_DELTA_PX = 14;
const PAIR_VIEWPORT_MAX_PX = 24;

function classifyPairMotion(
  pending: Extract<PairAction, { kind: 'pending' }>, dx0: number, dy0: number,
  dx1: number, dy1: number, distDelta: number, now: number,
): PairAction {
  const move0 = Math.hypot(dx0, dy0);
  const move1 = Math.hypot(dx1, dy1);
  if (Math.max(move0, move1) <= TAP_SLOP_PX) return pending;

  const firstMotionAt = pending.firstMotionAt ?? now;
  const elapsed = now - firstMotionAt;
  const midDx = Math.abs(dx0 + dx1) / 2;
  const midDy = Math.abs(dy0 + dy1) / 2;
  const sameVertical = Math.sign(dy0) !== 0 && Math.sign(dy0) === Math.sign(dy1);
  if (
    sameVertical &&
    Math.min(Math.abs(dy0), Math.abs(dy1)) >= PAIR_PARTNER_MIN_PX &&
    midDy > TAP_SLOP_PX &&
    midDy > midDx &&
    distDelta <= Math.max(PAIR_PINCH_DELTA_PX, midDy * 0.65)
  ) {
    return { kind: 'scroll', remainder: 0, scrolled: false };
  }

  // PointerEvents deliver each finger separately and human fingers often start moving
  // slightly out of sync. Wait for the partner finger before deciding to zoom or pan.
  if (
    (Math.min(move0, move1) < TWO_FINGER_TAP_MAX_MOVE_PX || (sameVertical && midDy > midDx)) &&
    elapsed < PAIR_JOIN_MS
  ) {
    return { ...pending, firstMotionAt };
  }

  if (
    distDelta > PAIR_PINCH_DELTA_PX ||
    (midDx > TAP_SLOP_PX && midDx >= midDy) ||
    Math.max(move0, move1) >= PAIR_VIEWPORT_MAX_PX ||
    elapsed >= PAIR_JOIN_MS
  ) {
    return { kind: 'viewport' };
  }
  return { ...pending, firstMotionAt };
}

export function movePinchGesture(pinch: PinchGestureData, p0: Point, p1: Point, now: number): {
  pinch: PinchGestureData; effects: TouchGestureEffect[];
} {
  const midX = (p0.x + p1.x) / 2;
  const midY = (p0.y + p1.y) / 2;
  const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  const distDelta = Math.abs(dist - pinch.originDist);
  const dx0 = p0.x - pinch.origins[0].x;
  const dy0 = p0.y - pinch.origins[0].y;
  const dx1 = p1.x - pinch.origins[1].x;
  const dy1 = p1.y - pinch.origins[1].y;
  const next: PinchGestureData = {
    ...pinch,
    lastPoints: [p0, p1], prevX: midX, prevY: midY, prevDist: dist,
    maxMidShift: Math.max(pinch.maxMidShift, Math.hypot(midX - pinch.originX, midY - pinch.originY)),
    maxDistDelta: Math.max(pinch.maxDistDelta, distDelta),
    maxFingerTravel: Math.max(pinch.maxFingerTravel, Math.hypot(dx0, dy0), Math.hypot(dx1, dy1)),
  };
  // A finger settling within tap slop must not choose a direction for the other finger.
  if (pinch.canTap && now - pinch.startedAt <= TWO_FINGER_TAP_MAX_MS && withinTwoFingerTapSlop(next)) {
    return { pinch: next, effects: [] };
  }
  const action = pinch.action.kind === 'pending'
    ? classifyPairMotion(pinch.action, dx0, dy0, dx1, dy1, distDelta, now)
    : pinch.action;
  next.action = action;
  if (action.kind === 'pending') return { pinch: next, effects: [] };
  // Replay motion held while a tap was possible, then commit to one action until lift.
  const fromOrigin = pinch.action.kind === 'pending' || pinch.canTap;
  next.canTap = false;
  const prevY = fromOrigin ? pinch.originY : pinch.prevY;
  if (action.kind === 'scroll') {
    const { ticks, remainder } = consumeTouchScroll(action.remainder + midY - prevY);
    next.action = { kind: 'scroll', remainder, scrolled: action.scrolled || ticks !== 0 };
    return { pinch: next, effects: ticks ? [{
      type: 'two-finger-scroll', ticks, anchor: { x: pinch.originX, y: pinch.originY },
    }] : [] };
  }
  return { pinch: next, effects: [{
    type: 'pinch',
    prevMidX: fromOrigin ? pinch.originX : pinch.prevX, prevMidY: prevY,
    prevDist: fromOrigin ? pinch.originDist : pinch.prevDist,
    nextMidX: midX, nextMidY: midY, nextDist: dist,
  }] };
}

export function finishPinchGesture(previous: PinchGestureData, p0: Point, p1: Point, now: number): TouchGestureEffect[] {
  // A browser may report a finger's final movement for the first time on lift.
  const [last0, last1] = previous.lastPoints;
  const changed = last0.x !== p0.x || last0.y !== p0.y || last1.x !== p1.x || last1.y !== p1.y;
  const { pinch, effects } = changed ? movePinchGesture(previous, p0, p1, now) : { pinch: previous, effects: [] };
  if (effects.length) return effects;
  if (pinch.action.kind === 'scroll') {
    // A short vertical two-finger flick (< 24px) should still scroll one notch on compact/landscape screens.
    if (!pinch.action.scrolled && Math.abs(pinch.action.remainder) > TAP_SLOP_PX) {
      return [{
        type: 'two-finger-scroll',
        ticks: Math.sign(pinch.action.remainder),
        anchor: { x: pinch.originX, y: pinch.originY },
      }];
    }
    return [];
  }
  if (withinTwoFingerTapSlop(pinch)) {
    return pinch.canTap && now - pinch.startedAt <= TWO_FINGER_TAP_MAX_MS
      ? [{ type: 'two-finger-tap', x: pinch.originX, y: pinch.originY }] : [];
  }
  if (pinch.action.kind === 'pending') {
    const dx0 = pinch.lastPoints[0].x - pinch.origins[0].x;
    const dy0 = pinch.lastPoints[0].y - pinch.origins[0].y;
    const dx1 = pinch.lastPoints[1].x - pinch.origins[1].x;
    const dy1 = pinch.lastPoints[1].y - pinch.origins[1].y;
    const midDx = Math.abs(dx0 + dx1) / 2;
    const midDy = Math.abs(dy0 + dy1) / 2;
    const distDelta = Math.abs(pinch.prevDist - pinch.originDist);
    const sameVertical = Math.sign(dy0) !== 0 && Math.sign(dy0) === Math.sign(dy1);
    if (
      sameVertical &&
      midDy > TAP_SLOP_PX &&
      midDy > midDx &&
      distDelta <= Math.max(PAIR_PINCH_DELTA_PX, midDy * 0.65)
    ) {
      return [{
        type: 'two-finger-scroll',
        ticks: Math.sign(pinch.prevY - pinch.originY),
        anchor: { x: pinch.originX, y: pinch.originY },
      }];
    }
    // A quick anchored pinch can finish before its stationary partner reports a move.
    return [{
      type: 'pinch',
      prevMidX: pinch.originX, prevMidY: pinch.originY, prevDist: pinch.originDist,
      nextMidX: pinch.prevX, nextMidY: pinch.prevY, nextDist: pinch.prevDist,
    }];
  }
  return [];
}

function averageY(pointers: Map<number, TrackedPointer>): number {
  let sum = 0;
  for (const p of pointers.values()) {
    sum += p.y;
  }
  return pointers.size > 0 ? sum / pointers.size : 0;
}

/**
 * Unconditionally resets the touch gesture machine to 'idle' (used on menu open,
 * blur/visibilitychange, mode switch, or authoritative touchend/touchcancel with 0 touches).
 * Always releases any active remote drag and cancels pending long-press timers.
 */
export function resetTouchGestureState(
  state: TouchGestureState,
  preserveLastTap = false,
): TouchGestureTransition {
  const effects: TouchGestureEffect[] = [];
  if (state.phase !== 'idle' || state.pointers.size > 0 || state.single !== null) {
    effects.push({ type: 'cancel-gesture-timer' });
  }
  if (state.single?.dragging) {
    effects.push({
      type: 'release-stuck-drag',
      x: state.single.lastX,
      y: state.single.lastY,
    });
  }
  return {
    state: createTouchGestureState(preserveLastTap ? state.lastTapUpAt : null),
    effects,
  };
}

export function gesturePointerDown(
  state: TouchGestureState,
  pointerId: number,
  x: number,
  y: number,
  opts: TouchGestureDownOptions,
): TouchGestureTransition {
  const effects: TouchGestureEffect[] = [];
  let pointers = new Map(state.pointers);
  let single = state.single;
  const lastTapUpAt = state.lastTapUpAt;

  // Orphan / zombie pointer recovery:
  // 1) If native TouchEvent authoritatively reports 1 physical finger on screen, any pre-existing
  //    tracked pointer IDs are provably orphaned from missed pointerup/pointercancel events.
  // 2) Otherwise, if this is a primary pointer and every existing pointer has been idle for > STALE_POINTER_MS,
  //    they are orphaned zombies and must be purged before classifying the new gesture.
  if (pointers.size > 0 && !pointers.has(pointerId)) {
    const authoritativeSingleFinger = opts.liveTouchCount === 1;
    let allStale = false;
    if (opts.isPrimary) {
      allStale = true;
      for (const p of pointers.values()) {
        if (opts.now - p.updatedAt <= STALE_POINTER_MS) {
          allStale = false;
          break;
        }
      }
    }

    if (authoritativeSingleFinger || allStale) {
      effects.push({ type: 'cancel-gesture-timer' });
      if (single?.dragging) {
        effects.push({ type: 'release-stuck-drag', x: single.lastX, y: single.lastY });
      }
      pointers = new Map();
      single = null;
    }
  }

  pointers.set(pointerId, { id: pointerId, x, y, updatedAt: opts.now });

  // 3+ fingers -> three-finger vertical scroll
  if (pointers.size >= 3) {
    const anchor = {
      x: Array.from(pointers.values()).reduce((sum, p) => sum + p.x, 0) / pointers.size,
      y: averageY(pointers),
    };
    effects.push({ type: 'cancel-gesture-timer' });
    if (single?.dragging) {
      effects.push({ type: 'release-stuck-drag', x: single.lastX, y: single.lastY });
    }
    return {
      state: {
        phase: 'three-finger',
        pointers,
        single: null,
        pinch: null,
        threeFinger: { anchor, lastAvgY: anchor.y, accumY: 0, scrolled: false },
        lastTapUpAt: null,
      },
      effects,
    };
  }

  // 2 fingers -> pinch zoom + pan, two-finger vertical scroll, or mouse-mode right-click tap
  if (pointers.size === 2) {
    effects.push({ type: 'cancel-gesture-timer' });
    if (single?.dragging) {
      effects.push({ type: 'release-stuck-drag', x: single.lastX, y: single.lastY });
    }
    const [p0, p1] = Array.from(pointers.values());
    return {
      state: {
        phase: 'pinch',
        pointers,
        single: null,
        pinch: makePinchSnapshot(p0, p1, opts.now, {
          canTap: canStartTwoFingerTap(state, opts.mode),
          twoFingerScrollEnabled: opts.twoFingerScrollEnabled,
        }),
        threeFinger: null,
        lastTapUpAt: null,
      },
      effects,
    };
  }

  const sinceLast = lastTapUpAt !== null ? opts.now - lastTapUpAt : null;
  // A second tap can still become a two-finger tap, scroll or pinch. Do not
  // press a remote button until the contact moves beyond slop or lifts.
  const intent = opts.moveOnly ? 'move-only' : fingerDown(opts.mode, sinceLast);
  if (opts.mode === 'touch' && intent !== 'move-only') {
    effects.push({ type: 'arm-long-press', pointerId, x, y });
  }

  return {
    state: {
      phase: 'single',
      pointers,
      single: {
        mode: opts.mode,
        intent,
        pointerId,
        startX: x,
        startY: y,
        lastX: x,
        lastY: y,
        startedAt: opts.now,
        dragging: false,
        tracking: false,
        longFired: false,
        maxMoved: 0,
      },
      pinch: null,
      threeFinger: null,
      lastTapUpAt: null,
    },
    effects,
  };
}

export function gestureLongPressTimeout(
  state: TouchGestureState,
  pointerId: number,
): TouchGestureTransition {
  if (
    state.phase !== 'single' ||
    state.pointers.size !== 1 ||
    !state.single ||
    state.single.mode !== 'touch' ||
    state.single.pointerId !== pointerId ||
    state.single.intent === 'move-only' ||
    state.single.dragging ||
    state.single.longFired ||
    hasMoved(state.single)
  ) {
    return { state, effects: [] };
  }

  const nextSingle: SingleTouchData = { ...state.single, longFired: true };
  return {
    state: {
      ...state,
      single: nextSingle,
    },
    effects: [{ type: 'long-press', x: state.single.startX, y: state.single.startY }],
  };
}

export function gesturePointerMove(
  state: TouchGestureState,
  pointerId: number,
  x: number,
  y: number,
  opts: TouchGestureMoveOptions,
): TouchGestureTransition {
  // Ignore untracked pointer IDs (e.g. events bubbling from overlays/chrome)
  if (!state.pointers.has(pointerId)) {
    return { state, effects: [] };
  }

  const pointers = new Map(state.pointers);
  pointers.set(pointerId, { id: pointerId, x, y, updatedAt: opts.now });

  if (state.phase === 'idle' || state.phase === 'cooldown') {
    return {
      state: { ...state, pointers },
      effects: [],
    };
  }

  if (state.phase === 'three-finger' && state.threeFinger) {
    const avgY = averageY(pointers);
    const dy = avgY - state.threeFinger.lastAvgY;
    const { ticks, remainder } = consumeTouchScroll(state.threeFinger.accumY + dy);
    const effects: TouchGestureEffect[] =
      ticks !== 0 ? [{ type: 'three-finger-scroll', ticks, anchor: state.threeFinger.anchor }] : [];
    return {
      state: {
        ...state,
        pointers,
        threeFinger: {
          ...state.threeFinger,
          lastAvgY: avgY,
          accumY: remainder,
          scrolled: state.threeFinger.scrolled || ticks !== 0,
        },
      },
      effects,
    };
  }

  if (state.phase === 'pinch' && state.pinch) {
    const p0 = pointers.get(state.pinch.ids[0]);
    const p1 = pointers.get(state.pinch.ids[1]);
    if (!p0 || !p1) {
      return { state: { ...state, pointers }, effects: [] };
    }
    const { pinch, effects } = movePinchGesture(state.pinch, p0, p1, opts.now);
    return { state: { ...state, pointers, pinch }, effects };
  }

  if (state.phase === 'single' && state.single) {
    if (state.single.pointerId !== pointerId) {
      return { state: { ...state, pointers }, effects: [] };
    }
    const movedFromStart = Math.hypot(x - state.single.startX, y - state.single.startY);
    const maxMoved = Math.max(state.single.maxMoved, movedFromStart);

    if (state.single.longFired) {
      return {
        state: {
          ...state,
          pointers,
          single: { ...state.single, lastX: x, lastY: y, maxMoved },
        },
        effects: [],
      };
    }

    const effects: TouchGestureEffect[] = [];

    // Two fingers may land several frames apart. Delay only a possible button
    // press, and replay the full drag on confirmation or an early lift.
    const awaitingDrag = !state.single.dragging && (opts.mode === 'touch' || state.single.intent === 'second-tap');
    // A held panel button already owns the click. The steering finger can
    // start a fine adjustment immediately and continue through button release.
    const panelDrag = state.single.intent === 'move-only' && opts.panelDrag;
    const moving = state.single.tracking || panelDrag || shouldCancelLongPress(maxMoved, opts.mode);
    const delay = DRAG_JOIN_MS - (opts.now - state.single.startedAt);
    if (awaitingDrag && moving && delay > 0 && !opts.confirmDrag) {
      if (!hasMoved(state.single)) effects.push({ type: 'arm-drag', pointerId, delay });
      return {
        state: { ...state, pointers, single: { ...state.single, lastX: x, lastY: y, maxMoved } },
        effects,
      };
    }

    if (opts.mode === 'mouse') {
      // Keep the cursor fixed for taps (including the second tap of a double click).
      // On commitment replay the entire displacement, then allow subpixel adjustments.
      const wasMoving = state.single.tracking || panelDrag;
      const startDrag = awaitingDrag && moving;
      if (!wasMoving && moving) {
        effects.push({ type: 'cancel-gesture-timer' });
        if (startDrag) effects.push({ type: 'start-trackpad-drag' });
      }
      const dx = x - (wasMoving ? state.single.lastX : state.single.startX);
      const dy = y - (wasMoving ? state.single.lastY : state.single.startY);
      if (moving && (dx !== 0 || dy !== 0)) {
        const from = wasMoving ? state.pointers.get(pointerId)!.updatedAt : state.single.startedAt;
        effects.push({ type: 'cursor-move', dx, dy, elapsedMs: opts.now - from });
      }
      return {
        state: {
          ...state,
          pointers,
          single: { ...state.single, lastX: x, lastY: y, maxMoved, tracking: moving, dragging: state.single.dragging || startDrag },
        },
        effects,
      };
    }

    // Touch mode: drag past TAP_SLOP_PX initiates remote left-drag from touchdown point
    let dragging = state.single.dragging;
    if (!dragging && moving) {
      dragging = true;
      effects.push({ type: 'cancel-gesture-timer' });
      effects.push({
        type: 'start-touch-drag',
        x: state.single.startX,
        y: state.single.startY,
      });
    }
    if (dragging) {
      effects.push({ type: 'move-touch-drag', x, y });
    }
    return {
      state: {
        ...state,
        pointers,
        single: { ...state.single, lastX: x, lastY: y, maxMoved, dragging },
      },
      effects,
    };
  }

  return { state: { ...state, pointers }, effects: [] };
}

export function gesturePointerUpOrCancel(
  state: TouchGestureState,
  pointerId: number,
  x: number,
  y: number,
  kind: 'up' | 'cancel',
  opts: TouchGestureUpOptions,
): TouchGestureTransition {
  // CRITICAL: Ignore pointerup/pointercancel for pointers that never started on the stage
  // (e.g., taps on MobileDock, SessionHandle, SoftKeyboardBar, or dialogs that bubble up).
  if (!state.pointers.has(pointerId)) {
    return { state, effects: [] };
  }

  // Pointerup may carry the only movement sample, or end a pending drag.
  const effects: TouchGestureEffect[] = [];
  if (kind === 'up' && state.single &&
      (state.single.lastX !== x || state.single.lastY !== y ||
        ((state.single.mode === 'touch' || state.single.intent === 'second-tap') && !state.single.dragging && hasMoved(state.single)))) {
    const final = gesturePointerMove(state, pointerId, x, y, {
      mode: state.single.mode, now: opts.now, confirmDrag: true, panelDrag: opts.panelDrag,
    });
    state = final.state;
    effects.push(...final.effects);
  }
  const pointers = new Map(state.pointers);
  pointers.delete(pointerId);

  if (state.phase === 'pinch') {
    if (kind === 'up' && state.pinch) {
      const pinch = state.pinch;
      const [p0, p1] = pinch.lastPoints;
      const lifted = { x, y };
      const firstLifted = pointerId === pinch.ids[0];
      effects.push(...finishPinchGesture(pinch, firstLifted ? lifted : p0, firstLifted ? p1 : lifted, opts.now));
    }
    return {
      state: {
        phase: pointers.size === 0 ? 'idle' : 'cooldown',
        pointers,
        single: null,
        pinch: null,
        threeFinger: null,
        lastTapUpAt: state.lastTapUpAt,
      },
      effects,
    };
  }

  if (state.phase === 'three-finger') {
    if (pointers.size >= 3 && state.threeFinger) {
      return {
        state: {
          ...state,
          pointers,
          threeFinger: {
            anchor: state.threeFinger.anchor,
            lastAvgY: averageY(pointers),
            accumY: state.threeFinger.accumY,
            scrolled: state.threeFinger.scrolled,
          },
        },
        effects,
      };
    }
    if (kind === 'up' && state.threeFinger && !state.threeFinger.scrolled && Math.abs(state.threeFinger.accumY) > TAP_SLOP_PX) {
      effects.push({
        type: 'three-finger-scroll',
        ticks: Math.sign(state.threeFinger.accumY),
        anchor: state.threeFinger.anchor,
      });
    }
    return {
      state: {
        phase: pointers.size === 0 ? 'idle' : 'cooldown',
        pointers,
        single: null,
        pinch: null,
        threeFinger: null,
        lastTapUpAt: state.lastTapUpAt,
      },
      effects,
    };
  }

  if (state.phase === 'single') {
    effects.push({ type: 'cancel-gesture-timer' });
    let nextLastTapUpAt = state.lastTapUpAt;

    if (state.single && state.single.pointerId === pointerId) {
      const moved = Math.max(
        state.single.maxMoved,
        Math.hypot(x - state.single.startX, y - state.single.startY),
      );
      if (kind === 'cancel') {
        if (state.single.dragging) {
          effects.push({ type: 'release-stuck-drag', x: state.single.lastX, y: state.single.lastY });
        }
      } else {
        const action = fingerUp({
          moved,
          longFired: state.single.longFired,
          dragging: state.single.dragging,
          heldTooLong: state.single.mode === 'mouse' && opts.now - state.single.startedAt >= LONG_PRESS_MS,
        });
        if (action === 'end-drag') {
          effects.push({ type: 'end-drag', x, y });
        } else if (action === 'left-click' && state.single.intent !== 'move-only' && !hasMoved(state.single)) {
          nextLastTapUpAt = state.single.intent === 'second-tap' ? null : opts.now;
          effects.push({
            type: 'tap-click',
            x: state.single.startX,
            y: state.single.startY,
          });
        }
      }
    }

    return {
      state: {
        phase: pointers.size === 0 ? 'idle' : 'cooldown',
        pointers,
        single: null,
        pinch: null,
        threeFinger: null,
        lastTapUpAt: nextLastTapUpAt,
      },
      effects,
    };
  }

  // 'cooldown' or 'idle': once all fingers lift, unconditionally return to 'idle'
  return {
    state: {
      phase: pointers.size === 0 ? 'idle' : 'cooldown',
      pointers,
      single: null,
      pinch: null,
      threeFinger: null,
      lastTapUpAt: state.lastTapUpAt,
    },
    effects,
  };
}
