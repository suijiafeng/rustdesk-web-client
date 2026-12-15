import test from 'node:test';
import assert from 'node:assert/strict';
import {
  accumulateWheelTicks,
  canUseTwoFingerScroll,
  consumeTouchScroll,
  createTouchGestureState,
  fingerDown,
  fingerUp,
  gestureLongPressTimeout,
  gesturePointerDown,
  gesturePointerMove,
  gesturePointerUpOrCancel,
  initialPanelDrag,
  isPageZoomed,
  isTwoFingerTap,
  keyboardInset,
  resetTouchGestureState,
  retainTrackpadMotion,
  shouldCancelLongPress,
  trackpadGain,
} from './gestures';
import {
  buildSoftKeyChord,
  controlFromKeyOrCode,
  diffTextInput,
  isImeEvent,
  mapPhysicalKeyDown,
} from './keys';

test('fingerUp classifies tap, long-press, drag, hold timeout, and moved cancellation', () => {
  assert.equal(fingerUp({ moved: 3, longFired: false, dragging: false }), 'left-click');
  assert.equal(fingerUp({ moved: 3, longFired: true, dragging: false }), 'none');
  assert.equal(fingerUp({ moved: 3, longFired: false, dragging: false, heldTooLong: true }), 'none');
  assert.equal(fingerUp({ moved: 24, longFired: false, dragging: true }), 'end-drag');
  assert.equal(fingerUp({ moved: 24, longFired: false, dragging: false }), 'none');
});

test('Only a quick second contact in mouse mode is a double-tap candidate', () => {
  assert.equal(fingerDown('mouse', 279), 'second-tap');
  assert.equal(fingerDown('mouse', 280), 'normal');
  assert.equal(fingerDown('touch', 40), 'normal');
  assert.equal(fingerDown('mouse', null), 'normal');
});

test('Trackpad taps absorb jitter, including the second press of a double click', () => {
  const opts = { mode: 'mouse', now: 1000 } as const;
  const first = gesturePointerDown(createTouchGestureState(), 1, 100, 100, opts);
  const jitter = gesturePointerMove(first.state, 1, 103, 104, opts);
  assert.deepEqual(jitter.effects, []);
  const tap = gesturePointerUpOrCancel(jitter.state, 1, 103, 104, 'up', opts);
  assert.equal(tap.effects.at(-1)?.type, 'tap-click');
  const second = gesturePointerDown(tap.state, 2, 100, 100, { ...opts, now: 1120 });
  assert.deepEqual(second.effects, []);
  const up = gesturePointerUpOrCancel(second.state, 2, 98, 102, 'up', { now: 1180 });
  assert.deepEqual(up.effects, ['cancel-gesture-timer', 'tap-click'].map(type =>
    type === 'tap-click' ? { type, x: 100, y: 100 } : { type }));
  assert.equal(up.state.lastTapUpAt, null);
  const third = gesturePointerDown(up.state, 3, 100, 100, { ...opts, now: 1200 });
  const swipe = gesturePointerMove(third.state, 3, 112, 100, { ...opts, now: 1220 });
  assert.deepEqual(swipe.effects.map(e => e.type), ['cancel-gesture-timer', 'cursor-move']);
});

const trackpad = { mode: 'mouse', now: 1000 } as const;

test('A second tap can become a two-finger right click or scroll without pressing left', () => {
  const second = gesturePointerDown(createTouchGestureState(900), 1, 100, 100, trackpad);
  const pair = gesturePointerDown(second.state, 2, 200, 100, { ...trackpad, now: 1010, twoFingerScrollEnabled: true });
  assert.deepEqual([...second.effects, ...pair.effects].map(e => e.type), ['cancel-gesture-timer']);
  const tap = gesturePointerUpOrCancel(pair.state, 1, 100, 100, 'up', { now: 1040 });
  assert.deepEqual(tap.effects, [{ type: 'two-finger-tap', x: 150, y: 100 }]);

  const a = gesturePointerMove(pair.state, 1, 100, 124, { ...trackpad, now: 1020 });
  const b = gesturePointerMove(a.state, 2, 200, 124, { ...trackpad, now: 1025 });
  assert.deepEqual([...a.effects, ...b.effects], [{ type: 'two-finger-scroll', ticks: 1, anchor: { x: 150, y: 100 } }]);
});

test('A second tap in mouse mode does not long-press right-click, cancels stray click on slow hold, and still drags on movement', () => {
  const second = gesturePointerDown(createTouchGestureState(900), 1, 100, 100, trackpad);
  const jitter = gesturePointerMove(second.state, 1, 103, 104, { ...trackpad, now: 1020 });
  assert.deepEqual(jitter.effects, []);
  const held = gestureLongPressTimeout(jitter.state, 1);
  assert.deepEqual(held.effects, [], 'Mouse mode disables single-finger long-press right-click');
  assert.deepEqual(gesturePointerUpOrCancel(jitter.state, 1, 103, 104, 'up', { now: 1550 }).effects,
    [{ type: 'cancel-gesture-timer' }], 'Releasing a stationary mouse-mode hold after 500ms does not fire a stray click');
  const delayedDrag = gesturePointerMove(jitter.state, 1, 120, 100, { ...trackpad, now: 1600 });
  assert.deepEqual(delayedDrag.effects.map(e => e.type), ['cancel-gesture-timer', 'start-trackpad-drag', 'cursor-move']);
  const cancel = gesturePointerUpOrCancel(jitter.state, 1, 120, 100, 'cancel', { now: 1040 });
  assert.deepEqual(cancel.effects, [{ type: 'cancel-gesture-timer' }]);

  const move = gesturePointerMove(jitter.state, 1, 120, 100, { ...trackpad, now: 1060 });
  assert.deepEqual(move.effects.map(e => e.type), ['cancel-gesture-timer', 'start-trackpad-drag', 'cursor-move']);
  const abort = gesturePointerUpOrCancel(move.state, 1, 120, 100, 'cancel', { now: 1070 });
  assert.deepEqual(abort.effects.map(e => e.type), ['cancel-gesture-timer', 'release-stuck-drag']);
  const lift = gesturePointerUpOrCancel(jitter.state, 1, 120, 100, 'up', { now: 1040 });
  assert.deepEqual(lift.effects.filter(e => e.type !== 'cancel-gesture-timer'), [
    { type: 'start-trackpad-drag' }, { type: 'cursor-move', dx: 20, dy: 0, elapsedMs: 40 },
    { type: 'end-drag', x: 120, y: 100 },
  ]);
});

test('Staggered fingers may still join an early second-tap move before it presses left', () => {
  const second = gesturePointerDown(createTouchGestureState(900), 1, 100, 100, trackpad);
  const early = gesturePointerMove(second.state, 1, 100, 108, { ...trackpad, now: 1015 });
  assert.deepEqual(early.effects, [{ type: 'arm-drag', pointerId: 1, delay: 45 }]);
  const pair = gesturePointerDown(early.state, 2, 200, 108, { ...trackpad, now: 1030, twoFingerScrollEnabled: true });
  assert.deepEqual(pair.effects, [{ type: 'cancel-gesture-timer' }]);
  const a = gesturePointerMove(pair.state, 1, 100, 132, { ...trackpad, now: 1040 });
  const b = gesturePointerMove(a.state, 2, 200, 132, { ...trackpad, now: 1045 });
  assert.deepEqual([...a.effects, ...b.effects], [{ type: 'two-finger-scroll', ticks: 1, anchor: { x: 150, y: 108 } }]);
  const cancel = gesturePointerUpOrCancel(early.state, 1, 100, 108, 'cancel', { now: 1030 });
  assert.deepEqual(cancel.effects, [{ type: 'cancel-gesture-timer' }]);
  const up = gesturePointerUpOrCancel(early.state, 1, 100, 108, 'up', { now: 1030 });
  assert.deepEqual(up.effects.filter(e => e.type !== 'cancel-gesture-timer').map(e => e.type),
    ['start-trackpad-drag', 'cursor-move', 'end-drag']);
});

test('Direct touch waits for a second finger without losing short drags or releasing at a cancelled coordinate', () => {
  const opts = { mode: 'touch', now: 1000 } as const;
  const first = gesturePointerDown(createTouchGestureState(), 1, 100, 100, opts);
  const early = gesturePointerMove(first.state, 1, 100, 116, { ...opts, now: 1020 });
  assert.deepEqual(early.effects, [{ type: 'arm-drag', pointerId: 1, delay: 40 }]);
  const pair = gesturePointerDown(early.state, 2, 200, 116, { ...opts, now: 1030 });
  assert.deepEqual(pair.effects, [{ type: 'cancel-gesture-timer' }]);
  for (const from of [first, early]) {
    const up = gesturePointerUpOrCancel(from.state, 1, 100, 116, 'up', { now: 1040 });
    assert.deepEqual(up.effects.filter(e => e.type !== 'cancel-gesture-timer').map(e => e.type),
      ['start-touch-drag', 'move-touch-drag', 'end-drag']);
  }
  const drag = gesturePointerMove(early.state, 1, 100, 116, { ...opts, now: 1060, confirmDrag: true });
  const cancel = gesturePointerUpOrCancel(drag.state, 1, 0, 0, 'cancel', { now: 1100 });
  assert.deepEqual(cancel.effects.at(-1), { type: 'release-stuck-drag', x: 100, y: 116 });
});

test('a virtual left-button drag starts smoothly outside the tap radius', () => {
  assert.deepEqual(initialPanelDrag(3, 0), { dx: 0, dy: 0 });
  assert.deepEqual(initialPanelDrag(-4, 0), { dx: -1, dy: 0 });
  const { dx, dy } = initialPanelDrag(3, -4);
  assert.equal(Math.hypot(dx, dy), 2);
  assert.ok(Math.abs(dx / dy + 0.75) < 1e-6);
});

test('a held virtual button accepts tiny stage movements in either contact order', () => {
  const first = gesturePointerDown(createTouchGestureState(), 1, 100, 100, trackpad);
  const jitter = gesturePointerMove(first.state, 1, 103, 100, { ...trackpad, now: 1010 });
  const panelFirst = gesturePointerDown(createTouchGestureState(), 1, 103, 100, { ...trackpad, now: 1010, moveOnly: true });
  for (const state of [retainTrackpadMotion(jitter.state), panelFirst.state]) {
    const step = { type: 'cursor-move', dx: 1, dy: 0, elapsedMs: 10 };
    const move = gesturePointerMove(state, 1, 104, 100, { ...trackpad, now: 1020, panelDrag: true });
    assert.deepEqual(move.effects, [step]);
    const next = gesturePointerMove(move.state, 1, 105, 100, { ...trackpad, now: 1030, panelDrag: false });
    assert.deepEqual(next.effects, [step], 'Releasing the button must not replay earlier movement');
    const up = gesturePointerUpOrCancel(state, 1, 104, 100, 'up', { now: 1020, panelDrag: true });
    assert.deepEqual(up.effects, [step, { type: 'cancel-gesture-timer' }]);
  }
});

test('Panel takeover keeps the active finger and discards pre-press jitter and tap history', () => {
  const recent = createTouchGestureState(900);
  assert.equal(retainTrackpadMotion(recent).lastTapUpAt, null);
  const second = gesturePointerDown(recent, 1, 100, 100, trackpad);
  const jitter = gesturePointerMove(second.state, 1, 103, 100, { ...trackpad, now: 1010 });
  const retained = retainTrackpadMotion(jitter.state);
  const move = gesturePointerMove(retained, 1, 113, 100, { ...trackpad, now: 1030 });
  assert.deepEqual(move.effects.map(e => e.type), ['cancel-gesture-timer', 'cursor-move']);
  assert.deepEqual(move.effects.at(-1), { type: 'cursor-move', dx: 10, dy: 0, elapsedMs: 20 });
  const fine = gesturePointerMove(retainTrackpadMotion(move.state), 1, 114, 100, { ...trackpad, now: 1040 });
  assert.deepEqual(fine.effects, [{ type: 'cursor-move', dx: 1, dy: 0, elapsedMs: 10 }]);
});

test('A stationary finger cannot click or long press in either panel contact order', () => {
  const first = gesturePointerDown(createTouchGestureState(), 1, 100, 100, trackpad);
  const panelFirst = gesturePointerDown(createTouchGestureState(900), 1, 100, 100, { ...trackpad, moveOnly: true });
  assert.deepEqual(panelFirst.effects, []);
  for (const state of [retainTrackpadMotion(first.state), panelFirst.state]) {
    assert.deepEqual(gestureLongPressTimeout(state, 1).effects, []);
    const up = gesturePointerUpOrCancel(state, 1, 102, 100, 'up', { now: 1600 });
    assert.deepEqual(up.effects, [{ type: 'cancel-gesture-timer' }]);
    assert.equal(up.state.lastTapUpAt, null);
  }
});

test('Trackpad movement replays jitter once and cannot click or long press on return', () => {
  const opts = { mode: 'mouse', now: 1000 } as const;
  const first = gesturePointerDown(createTouchGestureState(), 1, 100, 100, opts);
  const jitter = gesturePointerMove(first.state, 1, 103, 100, opts);
  const move = gesturePointerMove(jitter.state, 1, 106, 100, { ...opts, now: 1030 });
  assert.deepEqual(move.effects.at(-1), { type: 'cursor-move', dx: 6, dy: 0, elapsedMs: 30 });
  const fine = gesturePointerMove(move.state, 1, 105, 100, { ...opts, now: 1040 });
  assert.deepEqual(fine.effects, [{ type: 'cursor-move', dx: -1, dy: 0, elapsedMs: 10 }]);
  assert.deepEqual(gestureLongPressTimeout(fine.state, 1).effects, []);
  const up = gesturePointerUpOrCancel(fine.state, 1, 100, 100, 'up', { now: 1090 });
  assert.deepEqual(up.effects.map(e => e.type), ['cursor-move', 'cancel-gesture-timer']);
});

test('Trackpad acceleration scales with speed, independently of sensitivity and direction', () => {
  assert.equal(trackpadGain(100, 0, 0, 100, false), 1);
  assert.equal(trackpadGain(0, 1, 20, 150, false), 1.5);
  assert.ok(trackpadGain(0, -1, 20, 100, true) < 1);
  assert.equal(trackpadGain(8, 0, 16, 100, true), trackpadGain(0, -16, 32, 100, true));
  assert.equal(trackpadGain(100, 0, 0, 100, true), 2);
});

test('isTwoFingerTap validates midpoint shift and pinch distance delta', () => {
  assert.equal(isTwoFingerTap(2, 3), true);
  assert.equal(isTwoFingerTap(20, 0), false);
  assert.equal(isTwoFingerTap(0, 30), false);
});

test('keyboardInset computes visualViewport software keyboard height', () => {
  assert.equal(keyboardInset(844, 500, 0), 344);
  assert.equal(keyboardInset(844, 844, 0), 0);
  assert.equal(keyboardInset(844, 820, 24), 0);
});

test('isPageZoomed detects browser-level pinch zoom via visualViewport.scale', () => {
  assert.equal(isPageZoomed(1), false);
  assert.equal(isPageZoomed(1.01), false);
  assert.equal(isPageZoomed(1.15), true);
  assert.equal(isPageZoomed(Number.NaN), false);
});

test('shouldCancelLongPress prevents false right-click during mouse-mode movement', () => {
  assert.equal(shouldCancelLongPress(5, 'mouse'), false);
  assert.equal(shouldCancelLongPress(6, 'mouse'), true);
  assert.equal(shouldCancelLongPress(6, 'touch'), false);
  assert.equal(shouldCancelLongPress(11, 'touch'), true);
});

test('consumeTouchScroll emits discrete wheel ticks and preserves remainder', () => {
  assert.deepEqual(consumeTouchScroll(12), { ticks: 0, remainder: 12 });
  assert.deepEqual(consumeTouchScroll(52), { ticks: 2, remainder: 4 });
  assert.deepEqual(consumeTouchScroll(-30), { ticks: -1, remainder: -6 });
});

test('accumulateWheelTicks translates desktop mouse wheel detents, trackpads, and line/page modes cleanly', () => {
  // Standard desktop mouse wheel down (deltaY = +120px) => -3 RustDesk ticks (scroll down)
  const down = accumulateWheelTicks(0, 120, 0, 0, 0, false);
  assert.equal(down.ty, -3);
  assert.equal(down.tx, 0);

  // Reverse vertical (natural scroll) flips sign
  const downNatural = accumulateWheelTicks(0, 120, 0, 0, 0, true);
  assert.equal(downNatural.ty, 3);

  // DOM_DELTA_LINE (Firefox) preserves line count
  const lineUp = accumulateWheelTicks(0, -3, 1, 0, 0, false);
  assert.equal(lineUp.ty, 3);

  // DOM_DELTA_PAGE clamps to ±6
  const pageDown = accumulateWheelTicks(0, 1, 2, 0, 0, false);
  assert.equal(pageDown.ty, -6);

  // Small trackpad events accumulate across multiple frames
  const p1 = accumulateWheelTicks(0, 10, 0, 0, 0, false);
  assert.equal(p1.ty, 0);
  const p2 = accumulateWheelTicks(0, 10, 0, p1.nextAccumX, p1.nextAccumY, false);
  assert.equal(p2.ty, -1);
});

test('physical keyboard forwards Space and Ctrl+C chord with modifiers', () => {
  const space = mapPhysicalKeyDown({
    code: 'Space',
    key: ' ',
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    repeat: false,
  });
  assert.deepEqual(space, { type: 'key', action: 'down', control: 'Space', modifiers: undefined });

  const ctrlC = mapPhysicalKeyDown({
    code: 'KeyC',
    key: 'c',
    ctrlKey: true,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    repeat: false,
  });
  assert.deepEqual(ctrlC, {
    type: 'key',
    action: 'down',
    chr: 'c',
    modifiers: ['Control'],
  });

});

test('buildSoftKeyChord combines latched modifiers with target key or character', () => {
  assert.deepEqual(buildSoftKeyChord(['Control'], { chr: 'c' }), [
    { control: 'Control' },
    { chr: 'c' },
  ]);
  assert.deepEqual(buildSoftKeyChord(['Control', 'Shift', 'Invalid'], { control: 'Tab' }), [
    { control: 'Control' },
    { control: 'Shift' },
    { control: 'Tab' },
  ]);
  assert.deepEqual(buildSoftKeyChord([], { control: 'Escape' }), [{ control: 'Escape' }]);
});

test('physical keyboard sends native ASCII keydowns including repeat and ignores IME composition events', () => {
  const downA = mapPhysicalKeyDown({
    code: 'KeyA',
    key: 'a',
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    repeat: false,
  });
  assert.deepEqual(downA, { type: 'key', action: 'down', chr: 'a', modifiers: undefined });

  const repeatA = mapPhysicalKeyDown({
    code: 'KeyA',
    key: 'a',
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    repeat: true,
  });
  assert.deepEqual(repeatA, { type: 'key', action: 'down', chr: 'a', modifiers: undefined });

  // Chinese / CJK IME Process or isComposing events must pass through to native IME
  assert.equal(isImeEvent({ isComposing: true, key: 'n' }), true);
  assert.equal(isImeEvent({ key: 'Process', keyCode: 229 }), true);
  assert.equal(
    mapPhysicalKeyDown({
      code: 'KeyN',
      key: 'Process',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      repeat: false,
      isComposing: true,
      keyCode: 229,
    }),
    null,
  );

  // Mobile soft keyboards often emit empty code with key='Backspace'/'Enter'
  assert.equal(controlFromKeyOrCode('', 'Backspace'), 'Backspace');
  assert.equal(controlFromKeyOrCode('Unidentified', 'Enter'), 'Enter');
});

test('diffTextInput computes minimal Backspace + Unicode insertion deltas without splitting CJK or emoji', () => {
  assert.deepEqual(diffTextInput('', 'hello'), { backspaces: 0, insert: 'hello' });
  assert.deepEqual(diffTextInput('hello', 'hello'), { backspaces: 0, insert: '' });
  assert.deepEqual(diffTextInput('hello', 'hell'), { backspaces: 1, insert: '' });
  assert.deepEqual(diffTextInput('你好', '你好世界'), { backspaces: 0, insert: '世界' });
  assert.deepEqual(diffTextInput('你好世界', '你好中国'), { backspaces: 2, insert: '中国' });
  assert.deepEqual(diffTextInput('hi😀', 'hi'), { backspaces: 1, insert: '' });
});

/* -------------------------------------------------------------------------- */
/*  Touch Gesture FSM regression tests (anti-scramble & anti-lockup)          */
/* -------------------------------------------------------------------------- */

test('TouchGesture FSM ignores untracked bubbled pointerup from overlay chrome (no phantom clicks)', () => {
  let s = createTouchGestureState();
  // Legitimate tap at (100, 100)
  let r = gesturePointerDown(s, 1, 100, 100, { mode: 'touch', now: 1000, isPrimary: true });
  s = r.state;
  r = gesturePointerUpOrCancel(s, 1, 100, 100, 'up', { now: 1080 });
  s = r.state;
  assert.deepEqual(r.effects.filter((e) => e.type === 'tap-click'), [{ type: 'tap-click', x: 100, y: 100 }]);

  // Bubbled pointerup from MobileDock / SessionHandle (pointerId 99 was never registered on stage)
  r = gesturePointerUpOrCancel(s, 99, 320, 780, 'up', { now: 1200 });
  assert.deepEqual(r.effects, []);
  assert.equal(r.state.phase, 'idle');
});

test('TouchGesture FSM recovers from dropped pointerup via stale timeout or authoritative liveTouchCount=1 (never locks up or scrambles into pinch)', () => {
  let s = createTouchGestureState();
  // Start a 2-finger pinch; finger 2 lifts, finger 1 NEVER receives pointerup (dropped by OS)
  s = gesturePointerDown(s, 1, 100, 100, { mode: 'touch', now: 1000, isPrimary: true }).state;
  s = gesturePointerDown(s, 2, 200, 100, { mode: 'touch', now: 1010, isPrimary: false }).state;
  assert.equal(s.phase, 'pinch');
  s = gesturePointerMove(s, 2, 260, 100, { mode: 'touch', now: 1040 }).state;
  s = gesturePointerUpOrCancel(s, 2, 260, 100, 'up', { now: 1080 }).state;
  // Finger 1 is now orphaned in cooldown!
  assert.equal(s.phase, 'cooldown');
  assert.equal(s.pointers.size, 1);

  // Case A: User touches down again quickly (200ms later) with 1 physical finger (native liveTouchCount === 1)
  const rFast = gesturePointerDown(s, 3, 150, 150, {
    mode: 'touch',
    now: 1280,
    isPrimary: true,
    liveTouchCount: 1,
  });
  assert.equal(rFast.state.phase, 'single', 'must prune zombie finger 1 instead of scrambling into pinch');
  assert.equal(rFast.state.pointers.size, 1);
  const rFastUp = gesturePointerUpOrCancel(rFast.state, 3, 150, 150, 'up', { now: 1340 });
  assert.deepEqual(rFastUp.effects.filter((e) => e.type === 'tap-click'), [{ type: 'tap-click', x: 150, y: 150 }]);
  assert.equal(rFastUp.state.phase, 'idle');

  // Case B: Without liveTouchCount, after STALE_POINTER_MS (>650ms), primary pointerdown prunes zombie & resets cooldown
  const rStale = gesturePointerDown(s, 4, 180, 180, {
    mode: 'touch',
    now: 1800,
    isPrimary: true,
    liveTouchCount: null,
  });
  assert.equal(rStale.state.phase, 'single', 'stale primary touch must reset cooldown and enter single phase');
  assert.equal(rStale.state.pointers.size, 1);
  const rStaleUp = gesturePointerUpOrCancel(rStale.state, 4, 180, 180, 'up', { now: 1860 });
  assert.deepEqual(rStaleUp.effects.filter((e) => e.type === 'tap-click'), [{ type: 'tap-click', x: 180, y: 180 }]);
});

test('TouchGesture FSM fires two-finger tap only in mouse mode and rejects pinch-out-then-in, slow hold, or cancel', () => {
  // 1) Pinch out by 50px then pinch back to exact origin -> maxDistDelta blocks two-finger tap
  let s = createTouchGestureState();
  s = gesturePointerDown(s, 1, 100, 200, { mode: 'mouse', now: 1000, isPrimary: true }).state;
  s = gesturePointerDown(s, 2, 200, 200, { mode: 'mouse', now: 1010, isPrimary: false }).state;
  s = gesturePointerMove(s, 2, 250, 200, { mode: 'mouse', now: 1040 }).state;
  s = gesturePointerMove(s, 2, 200, 200, { mode: 'mouse', now: 1080 }).state;
  let up = gesturePointerUpOrCancel(s, 2, 200, 200, 'up', { now: 1120 });
  assert.equal(up.effects.some((e) => e.type === 'two-finger-tap'), false);

  // 2) Pointercancel on stationary 2-finger touch -> NEVER fires right-click
  s = createTouchGestureState();
  s = gesturePointerDown(s, 1, 100, 200, { mode: 'mouse', now: 2000, isPrimary: true }).state;
  s = gesturePointerDown(s, 2, 200, 200, { mode: 'mouse', now: 2010, isPrimary: false }).state;
  up = gesturePointerUpOrCancel(s, 2, 200, 200, 'cancel', { now: 2060 });
  assert.equal(up.effects.some((e) => e.type === 'two-finger-tap'), false);

  // 3) Genuine crisp two-finger tap in mouse mode (<350ms, minimal move) -> fires two-finger-tap
  s = createTouchGestureState();
  s = gesturePointerDown(s, 1, 100, 200, { mode: 'mouse', now: 3000, isPrimary: true }).state;
  s = gesturePointerDown(s, 2, 200, 200, { mode: 'mouse', now: 3010, isPrimary: false }).state;
  up = gesturePointerUpOrCancel(s, 2, 202, 201, 'up', { now: 3120 });
  assert.deepEqual(up.effects, [{ type: 'two-finger-tap', x: 150, y: 200 }]);
  assert.equal(up.state.phase, 'cooldown');
  // Lifting remaining finger enters idle without stray tap-click
  const up2 = gesturePointerUpOrCancel(up.state, 1, 100, 200, 'up', { now: 3140 });
  assert.deepEqual(up2.effects, []);
  assert.equal(up2.state.phase, 'idle');

  // 4) Touch mode uses single-finger long-press for right-click, never two-finger tap
  s = createTouchGestureState();
  s = gesturePointerDown(s, 1, 100, 200, { mode: 'touch', now: 4000, isPrimary: true }).state;
  s = gesturePointerDown(s, 2, 200, 200, { mode: 'touch', now: 4010, isPrimary: false, twoFingerScrollEnabled: true }).state;
  up = gesturePointerUpOrCancel(s, 2, 202, 201, 'up', { now: 4120 });
  assert.deepEqual(up.effects, []);

  s = createTouchGestureState();
  s = gesturePointerDown(s, 1, 100, 200, { mode: 'touch', now: 5000, isPrimary: true }).state;
  s = gesturePointerDown(s, 2, 200, 200, { mode: 'touch', now: 5010, isPrimary: false }).state;
  up = gesturePointerUpOrCancel(s, 2, 200, 200, 'up', { now: 5120 });
  assert.equal(up.effects.some((e) => e.type === 'two-finger-tap'), false);
});

test('A two-finger tap in mouse mode tolerates jitter without panning or zooming the viewport', () => {
  const down = { mode: 'mouse', now: 1000 } as const;
  const first = gesturePointerDown(createTouchGestureState(), 1, 100, 100, down);
  const second = gesturePointerDown(first.state, 2, 200, 100, down);
  const jitter = gesturePointerMove(second.state, 2, 208, 100, { mode: 'mouse', now: 1020 });
  assert.deepEqual(jitter.effects, []);
  const tap = gesturePointerUpOrCancel(jitter.state, 2, 208, 100, 'up', { now: 1050 });
  assert.deepEqual(tap.effects, [{ type: 'two-finger-tap', x: 150, y: 100 }]);

  const fineZoom = gesturePointerMove(jitter.state, 2, 209, 100, { mode: 'mouse', now: 1400 });
  assert.equal(fineZoom.effects[0]?.type, 'pinch', 'After the tap window, small adjustments zoom immediately');
  const zoom = gesturePointerMove(jitter.state, 2, 224, 100, { mode: 'mouse', now: 1040 });
  assert.deepEqual(zoom.effects, [{
    type: 'pinch', prevMidX: 150, prevMidY: 100, prevDist: 100,
    nextMidX: 162, nextMidY: 100, nextDist: 124,
  }]);
  const lift = gesturePointerUpOrCancel(zoom.state, 1, 100, 100, 'up', { now: 1060 });
  assert.deepEqual(lift.effects, []);
});

function startMousePair() {
  const options = { mode: 'mouse', twoFingerScrollEnabled: true, now: 1000 } as const;
  const first = gesturePointerDown(createTouchGestureState(), 1, 90, 100, options);
  return gesturePointerDown(first.state, 2, 90, 160, options).state;
}

test('The final coordinates on lift complete a quick pinch once, while cancellation discards it', () => {
  for (const mode of ['touch', 'mouse'] as const) {
    const down = { mode, twoFingerScrollEnabled: true, now: 1000 };
    const first = gesturePointerDown(createTouchGestureState(), 1, 100, 100, down);
    const second = gesturePointerDown(first.state, 2, 200, 100, down);
    const up = gesturePointerUpOrCancel(second.state, 2, 250, 100, 'up', { now: 1030 });
    assert.deepEqual(up.effects, [{
      type: 'pinch', prevMidX: 150, prevMidY: 100, prevDist: 100,
      nextMidX: 175, nextMidY: 100, nextDist: 150,
    }]);
    assert.deepEqual(gesturePointerUpOrCancel(up.state, 1, 100, 100, 'up', { now: 1040 }).effects, []);
    assert.deepEqual(gesturePointerUpOrCancel(second.state, 2, 250, 100, 'cancel', { now: 1030 }).effects, []);
  }
});

test('Trackpad tap jitter does not consume a right click or choose the next scroll direction', () => {
  for (const [dx, dy] of [[0, 11], [11, 0]]) {
    const first = gesturePointerMove(startMousePair(), 1, 90 + dx, 100 + dy, { mode: 'mouse', now: 1010 });
    const second = gesturePointerMove(first.state, 2, 90 + dx, 160 + dy, { mode: 'mouse', now: 1015 });
    const tap = gesturePointerUpOrCancel(second.state, 2, 90 + dx, 160 + dy, 'up', { now: 1040 });
    assert.deepEqual([...first.effects, ...second.effects, ...tap.effects], [{ type: 'two-finger-tap', x: 90, y: 130 }]);

    const moveFirst = gesturePointerMove(second.state, 1, 90 + dx, 130, { mode: 'mouse', now: 1100 });
    const moveSecond = gesturePointerMove(moveFirst.state, 2, 90 + dx, 190, { mode: 'mouse', now: 1105 });
    assert.deepEqual([...moveFirst.effects, ...moveSecond.effects], [{ type: 'two-finger-scroll', anchor: { x: 90, y: 130 }, ticks: 1 }]);
    assert.deepEqual(gesturePointerUpOrCancel(moveSecond.state, 2, 90 + dx, 190, 'up', { now: 1110 }).effects, []);
  }
});

test('Touch mode anchors scroll at touchdown only when the remote screen fits', () => {
  for (const enabled of [true, false]) {
    const opts = { mode: 'touch', twoFingerScrollEnabled: enabled, now: 1000 } as const;
    const first = gesturePointerDown(createTouchGestureState(), 1, 100, 100, opts);
    const pair = gesturePointerDown(first.state, 2, 200, 100, opts);
    const a = gesturePointerMove(pair.state, 1, 100, 124, { ...opts, now: 1010 });
    const b = gesturePointerMove(a.state, 2, 200, 124, { ...opts, now: 1015 });
    const effects = [...a.effects, ...b.effects];
    if (enabled) {
      assert.deepEqual(effects, [{ type: 'two-finger-scroll', ticks: 1, anchor: { x: 150, y: 100 } }]);
    } else {
      assert.ok(effects.length && effects.every(effect => effect.type === 'pinch'));
    }
  }
});

test('Parallel vertical motion scrolls once per tick despite staggered pointer events', () => {
  const first = gesturePointerMove(startMousePair(), 1, 90, 148, { mode: 'mouse', now: 1020 });
  assert.deepEqual(first.effects, [], 'Wait for the second finger before deciding to zoom');
  const second = gesturePointerMove(first.state, 2, 90, 208, { mode: 'mouse', now: 1022 });
  assert.deepEqual(second.effects, [{ type: 'two-finger-scroll', anchor: { x: 90, y: 130 }, ticks: 2 }]);
  const back1 = gesturePointerMove(second.state, 1, 90, 114, { mode: 'mouse', now: 1050 });
  const back2 = gesturePointerMove(back1.state, 2, 90, 174, { mode: 'mouse', now: 1052 });
  assert.deepEqual([...back1.effects, ...back2.effects], [{ type: 'two-finger-scroll', anchor: { x: 90, y: 130 }, ticks: -1 }]);
  const up = gesturePointerUpOrCancel(back2.state, 2, 90, 174, 'up', { now: 1080 });
  assert.equal(up.state.phase, 'cooldown');
  assert.deepEqual(up.effects, []);
  assert.deepEqual(gesturePointerUpOrCancel(up.state, 1, 90, 114, 'up', { now: 1090 }).effects, []);
});

test('A pinch in scroll-enabled mouse mode applies its full scale change without wheel events', () => {
  const first = gesturePointerMove(startMousePair(), 1, 90, 75, { mode: 'mouse', now: 1020 });
  const second = gesturePointerMove(first.state, 2, 90, 185, { mode: 'mouse', now: 1023 });
  assert.deepEqual(second.effects, [{
    type: 'pinch', prevMidX: 90, prevMidY: 130, prevDist: 60, nextMidX: 90, nextMidY: 130, nextDist: 110,
  }]);
  const pan = gesturePointerMove(second.state, 1, 90, 95, { mode: 'mouse', now: 1040 });
  assert.equal(pan.effects[0]?.type, 'pinch');
  // Even a single-frame anchored pinch is applied before lift. Cancellation discards it.
  const fast = gesturePointerUpOrCancel(first.state, 1, 90, 75, 'up', { now: 1035 });
  assert.deepEqual(fast.effects, [{
    type: 'pinch', prevMidX: 90, prevMidY: 130, prevDist: 60, nextMidX: 90, nextMidY: 117.5, nextDist: 85,
  }]);
  assert.deepEqual(gesturePointerUpOrCancel(first.state, 1, 90, 75, 'cancel', { now: 1035 }).effects, []);
  assert.deepEqual(gesturePointerUpOrCancel(startMousePair(), 2, 90, 160, 'up', { now: 1060 }).effects,
    [{ type: 'two-finger-tap', x: 90, y: 130 }]);
});

test('Slightly tilted or staggered two-finger vertical swipes still classify as scroll instead of viewport pan', () => {
  for (const mode of ['touch', 'mouse'] as const) {
    const down = { mode, twoFingerScrollEnabled: true, now: 1000 };
    const first = gesturePointerDown(createTouchGestureState(), 1, 140, 300, down);
    const pair = gesturePointerDown(first.state, 2, 220, 300, down);
    // Natural ~35° diagonal start (dx=7, dy=10 -> move=12.2px) must not prematurely lock to viewport pan
    const tilt1 = gesturePointerMove(pair.state, 1, 147, 310, { mode, now: 1016 });
    const tilt2 = gesturePointerMove(tilt1.state, 2, 227, 310, { mode, now: 1018 });
    assert.deepEqual([...tilt1.effects, ...tilt2.effects], []);
    const scroll1 = gesturePointerMove(tilt2.state, 1, 152, 326, { mode, now: 1032 });
    const scroll2 = gesturePointerMove(scroll1.state, 2, 232, 326, { mode, now: 1034 });
    assert.deepEqual([...scroll1.effects, ...scroll2.effects], [
      { type: 'two-finger-scroll', ticks: 1, anchor: { x: 180, y: 300 } },
    ]);
  }
});

test('Short two-finger vertical flicks below 24px still scroll one notch on lift without double-firing after real ticks', () => {
  for (const mode of ['touch', 'mouse'] as const) {
    const down = { mode, twoFingerScrollEnabled: true, now: 1000 };
    const first = gesturePointerDown(createTouchGestureState(), 1, 140, 260, down);
    const pair = gesturePointerDown(first.state, 2, 220, 260, down);
    // 18px vertical flick enters scroll mode (remainder=18 < 24px) then lifts -> emits 1 notch on lift
    const m1 = gesturePointerMove(pair.state, 1, 140, 278, { mode, now: 1020 });
    const m2 = gesturePointerMove(m1.state, 2, 220, 278, { mode, now: 1024 });
    assert.deepEqual([...m1.effects, ...m2.effects], []);
    const lift = gesturePointerUpOrCancel(m2.state, 2, 220, 278, 'up', { now: 1045 });
    assert.deepEqual(lift.effects, [{ type: 'two-finger-scroll', ticks: 1, anchor: { x: 180, y: 260 } }]);
    assert.deepEqual(gesturePointerUpOrCancel(lift.state, 1, 140, 278, 'up', { now: 1055 }).effects, []);

    // A quick slightly-staggered flick that lifts while still pending (dy0=20, dy1=5) scrolls 1 notch instead of panning
    const f1 = gesturePointerDown(createTouchGestureState(), 3, 140, 260, down);
    const f2 = gesturePointerDown(f1.state, 4, 220, 260, down);
    const s1 = gesturePointerMove(f2.state, 3, 140, 280, { mode, now: 1020 });
    const s2 = gesturePointerMove(s1.state, 4, 220, 265, { mode, now: 1024 });
    assert.deepEqual([...s1.effects, ...s2.effects], []);
    const fastLift = gesturePointerUpOrCancel(s2.state, 4, 220, 265, 'up', { now: 1040 });
    assert.deepEqual(fastLift.effects, [{ type: 'two-finger-scroll', ticks: 1, anchor: { x: 180, y: 260 } }]);
  }
});

test('canUseTwoFingerScroll tolerates small accidental pan drift at fit while disabling when zoomed or clipped far offscreen', () => {
  const base = {
    remoteW: 1920,
    remoteH: 1080,
    scale: 390 / 1920,
    panX: 0,
    panY: 312,
    visibleLeft: 0,
    visibleTop: 0,
    visibleRight: 390,
    visibleBottom: 844,
  };
  assert.equal(canUseTwoFingerScroll(base), true);
  assert.equal(canUseTwoFingerScroll({ ...base, panX: -12 }), true, 'Small horizontal drift stays scrollable');
  assert.equal(canUseTwoFingerScroll({ ...base, panX: 16 }), true, 'Small positive drift stays scrollable');
  assert.equal(canUseTwoFingerScroll({ ...base, scale: base.scale * 1.01 }), true, 'Tiny scale noise stays scrollable');
  assert.equal(canUseTwoFingerScroll({ ...base, scale: base.scale * 1.2 }), false, 'Zoomed desktop pans instead of scrolling');
  assert.equal(canUseTwoFingerScroll({ ...base, panX: -60 }), false, 'Far offscreen desktop can still be panned back');
  assert.equal(canUseTwoFingerScroll({ ...base, visibleBottom: 180 }), false, 'Keyboard clipping below desktop height prefers pan');
});

test('A third finger takes over an active two-finger scroll until all fingers lift', () => {
  const first = gesturePointerMove(startMousePair(), 1, 90, 148, { mode: 'mouse', now: 1020 });
  const second = gesturePointerMove(first.state, 2, 90, 208, { mode: 'mouse', now: 1022 });
  const third = gesturePointerDown(second.state, 3, 130, 160, { mode: 'mouse', now: 1040 });
  assert.equal(third.state.phase, 'three-finger');
  const lift = gesturePointerUpOrCancel(third.state, 2, 90, 208, 'up', { now: 1170 });
  assert.equal(lift.state.phase, 'cooldown');
  assert.deepEqual(lift.effects, []);
});

test('TouchGesture FSM handles 3-finger scroll (including short flicks) -> lift -> immediate single tap cleanly', () => {
  let s = createTouchGestureState();
  s = gesturePointerDown(s, 1, 100, 300, { mode: 'touch', now: 1000, isPrimary: true }).state;
  s = gesturePointerDown(s, 2, 160, 300, { mode: 'touch', now: 1005 }).state;
  s = gesturePointerDown(s, 3, 220, 300, { mode: 'touch', now: 1010 }).state;
  assert.equal(s.phase, 'three-finger');

  // Move all 3 fingers down by 36px -> emits wheel ticks as average Y crosses 24px step
  const m1 = gesturePointerMove(s, 1, 100, 336, { mode: 'touch', now: 1030 });
  const m2 = gesturePointerMove(m1.state, 2, 160, 336, { mode: 'touch', now: 1032 });
  const m3 = gesturePointerMove(m2.state, 3, 220, 336, { mode: 'touch', now: 1034 });
  s = m3.state;
  const scrollEffects = [...m1.effects, ...m2.effects, ...m3.effects];
  assert.ok(scrollEffects.some((e) => e.type === 'three-finger-scroll' && e.ticks > 0));

  // Lift fingers asynchronously: 3 -> 2 -> 1 -> 0 must stay in cooldown until all lifted (no accidental pinch or right-click)
  const u3 = gesturePointerUpOrCancel(s, 3, 220, 336, 'up', { now: 1080 });
  assert.equal(u3.state.phase, 'cooldown');
  assert.deepEqual(u3.effects, []);
  const cooldownMove2 = gesturePointerMove(u3.state, 2, 180, 340, { mode: 'touch', now: 1090 });
  assert.deepEqual(cooldownMove2.effects, []);
  const u2 = gesturePointerUpOrCancel(cooldownMove2.state, 2, 180, 340, 'up', { now: 1100 });
  assert.equal(u2.state.phase, 'cooldown');
  const u1 = gesturePointerUpOrCancel(u2.state, 1, 100, 336, 'up', { now: 1110 });
  assert.equal(u1.state.phase, 'idle');
  assert.deepEqual(u1.effects, []);

  // Short 18px 3-finger flick emits 1 notch on lift
  let sf = createTouchGestureState();
  sf = gesturePointerDown(sf, 10, 100, 300, { mode: 'touch', now: 1120, isPrimary: true }).state;
  sf = gesturePointerDown(sf, 11, 160, 300, { mode: 'touch', now: 1122 }).state;
  sf = gesturePointerDown(sf, 12, 220, 300, { mode: 'touch', now: 1124 }).state;
  sf = gesturePointerMove(sf, 10, 100, 318, { mode: 'touch', now: 1135 }).state;
  sf = gesturePointerMove(sf, 11, 160, 318, { mode: 'touch', now: 1137 }).state;
  sf = gesturePointerMove(sf, 12, 220, 318, { mode: 'touch', now: 1139 }).state;
  const sfUp = gesturePointerUpOrCancel(sf, 12, 220, 318, 'up', { now: 1145 });
  assert.deepEqual(sfUp.effects, [{ type: 'three-finger-scroll', ticks: 1, anchor: { x: 160, y: 300 } }]);

  // Immediate next single-finger tap works immediately after lifting
  const tapDown = gesturePointerDown(u1.state, 4, 240, 240, { mode: 'touch', now: 1150, isPrimary: true });
  assert.equal(tapDown.state.phase, 'single');
  const tapUp = gesturePointerUpOrCancel(tapDown.state, 4, 240, 240, 'up', { now: 1210 });
  assert.deepEqual(tapUp.effects.filter((e) => e.type === 'tap-click'), [{ type: 'tap-click', x: 240, y: 240 }]);
});

test('Adding a second finger during a touch drag releases the button before zooming', () => {
  let s = createTouchGestureState();
  s = gesturePointerDown(s, 1, 100, 100, { mode: 'touch', now: 1000, isPrimary: true }).state;
  s = gesturePointerMove(s, 1, 140, 130, { mode: 'touch', now: 1070 }).state;
  assert.equal(s.single?.dragging, true);
  const pair = gesturePointerDown(s, 2, 240, 130, { mode: 'touch', now: 1080 });
  assert.deepEqual(pair.effects, [
    { type: 'cancel-gesture-timer' },
    { type: 'release-stuck-drag', x: 140, y: 130 },
  ]);
  const zoom = gesturePointerMove(pair.state, 2, 300, 130, { mode: 'touch', now: 1090 });
  assert.equal(zoom.effects[0]?.type, 'pinch');
  const firstLift = gesturePointerUpOrCancel(zoom.state, 2, 300, 130, 'up', { now: 1100 });
  const lastLift = gesturePointerUpOrCancel(firstLift.state, 1, 140, 130, 'up', { now: 1110 });
  assert.deepEqual([...firstLift.effects, ...lastLift.effects], []);
  assert.equal(lastLift.state.phase, 'idle');
});

test('Resetting an active drag releases it and allows the next long press', () => {
  let s = gesturePointerDown(createTouchGestureState(), 5, 50, 50, { mode: 'touch', now: 2000, isPrimary: true }).state;
  const dMove = gesturePointerMove(s, 5, 120, 90, { mode: 'touch', now: 2070 });
  s = dMove.state;
  assert.equal(s.single?.dragging, true);
  const reset = resetTouchGestureState(s);
  assert.equal(reset.state.phase, 'idle');
  assert.equal(reset.state.pointers.size, 0);
  assert.ok(reset.effects.some((e) => e.type === 'release-stuck-drag' && e.x === 120 && e.y === 90));

  // Long press timeout only fires for active stationary single finger
  s = gesturePointerDown(reset.state, 6, 80, 80, { mode: 'touch', now: 3000, isPrimary: true }).state;
  const lp = gestureLongPressTimeout(s, 6);
  assert.deepEqual(lp.effects, [{ type: 'long-press', x: 80, y: 80 }]);
  // Subsequent pointerup after long-press must NOT fire a left-click
  const lpUp = gesturePointerUpOrCancel(lp.state, 6, 80, 80, 'up', { now: 3600 });
  assert.equal(lpUp.effects.some((e) => e.type === 'tap-click'), false);
});
