import test from 'node:test';
import assert from 'node:assert/strict';
import {
  keyboardBarHeight, keyboardSpaceToReserve, keyboardView, landscapeKeyboardView, resizedKeyboardHeight,
  virtualKeyboardHeight, visibleKeyboardAnchor,
} from './keyboardViewport.ts';
import { computeNextScaleState, computePinchStep, computeViewTransform, fitScale, mapFromRemote } from './mapping';

test('rotation uses the layout height unless the IME also resized the layout viewport', () => {
  const portrait = { width: 390, height: 740 };
  const landscape = { width: 740, height: 390 };
  const shortLandscape = { width: 740, height: 180 };
  assert.deepEqual(resizedKeyboardHeight(portrait, shortLandscape, 360, true), { height: 360, estimated: false });
  assert.deepEqual(resizedKeyboardHeight(portrait, shortLandscape, 180, true), { height: 390, estimated: true });
  assert.deepEqual(resizedKeyboardHeight(landscape, { width: 390, height: 340 }, 340, true),
    { height: 740, estimated: true });
});

test('a small width correction keeps the full height only while a native IME is visible', () => {
  const previous = { width: 740, height: 390, nativeShown: true };
  const adjusted = { width: 739, height: 180 };
  assert.deepEqual(resizedKeyboardHeight(previous, adjusted, 180, true), { height: 390, estimated: true });
  assert.deepEqual(resizedKeyboardHeight(previous, { ...adjusted, height: 360 }, 360, true),
    { height: 360, estimated: false });
  assert.deepEqual(resizedKeyboardHeight({ ...previous, nativeShown: false }, adjusted, 180, true),
    { height: 180, estimated: false });
});

test('a shorter virtual keyboard window or a same-orientation resize does not imply rotation', () => {
  const portrait = { width: 390, height: 740 };
  assert.deepEqual(resizedKeyboardHeight(portrait, { width: 740, height: 290 }, 290, false),
    { height: 290, estimated: false });
  assert.deepEqual(resizedKeyboardHeight({ width: 740, height: 390 }, { width: 700, height: 350 }, 350, true),
    { height: 350, estimated: false });
});

test('fit view leaves the entire desktop above the keyboard and function bar', () => {
  const view = keyboardView(390, 160, 1920, 1080, 'fit', { scale: 0.203125, panX: 0, panY: 300 }, null);
  assert.ok(view.panX >= 0 && view.panY >= 0);
  assert.ok(view.panX + 1920 * view.scale <= 390);
  assert.ok(view.panY + 1080 * view.scale <= 160);
});

test('a zoomed input hidden by the keyboard is revealed without changing text size', () => {
  const view = keyboardView(390, 454, 1280, 720, 'custom', { scale: 1, panX: -500, panY: 20 }, { x: 600, y: 650 });
  assert.equal(view.scale, 1);
  assert.equal(view.panX, -500);
  const inputY = 650 + view.panY;
  assert.ok(inputY >= 48 && inputY <= 454 - 48);
});

test('revealing a zoomed input near the top keeps it below the phone status bar', () => {
  const safeArea = { top: 59, right: 0, bottom: 0, left: 0 };
  const anchor = { x: 150, y: 5 };
  const view = keyboardView(390, 350, 1280, 800, 'custom', { scale: 1, panX: 0, panY: 65 }, anchor, safeArea);
  assert.ok(view.panY + anchor.y >= safeArea.top + 48);
  assert.equal(view.panX, 0);
});

test('an already-visible zoomed input does not move when the keyboard appears', () => {
  const before = { scale: 1, panX: -500, panY: -200 };
  assert.deepEqual(keyboardView(390, 454, 1280, 720, 'custom', before, { x: 600, y: 400 }), before);
  const nearEdge = { scale: 1, panX: 150, panY: 120 };
  assert.deepEqual(keyboardView(390, 454, 1280, 720, 'custom', nearEdge, { x: 20, y: 20 }), nearEdge);
  const lifted = keyboardView(390, 454, 1280, 720, 'custom', nearEdge, { x: 20, y: 600 });
  assert.equal(lifted.panX, nearEdge.panX);
  assert.ok(lifted.panY + 600 < 454);
});

test('a previous tap outside the original portrait viewport does not undo vertical panning', () => {
  const tap = { x: 960, y: 540 };
  for (const panY of [-700, 220]) {
    const before = { scale: 1, panX: -765, panY };
    const anchor = visibleKeyboardAnchor(390, 740, before, tap);
    assert.equal(anchor, null);
    for (const height of [396, 310]) {
      const view = keyboardView(390, height, 1920, 1080, 'original', before, anchor);
      assert.deepEqual(view, before);
      assert.deepEqual(computeViewTransform(390, height, 1920, 1080, 'original', 1, view,
        { allowPartialPan: true }), before);
    }
  }
});

test('only input points inside the original safe area are eligible for keyboard avoidance', () => {
  const safeArea = { top: 59, bottom: 34, left: 12, right: 8 };
  const before = { scale: 1, panX: -0.5, panY: -0.5 };
  const visible = (x: number, y: number) => visibleKeyboardAnchor(390, 740, before, { x, y }, safeArea);
  assert.equal(visible(100, 58), null);
  assert.equal(visible(100, 706), null);
  assert.equal(visible(11, 300), null);
  assert.equal(visible(382, 300), null);
  assert.deepEqual(visible(12, 59), { x: 12, y: 59 });
  const anchor = visible(381, 705);
  assert.ok(anchor);
  const after = keyboardView(390, 396, 1280, 800, 'original', before, anchor, { ...safeArea, bottom: 0 });
  const point = mapFromRemote(anchor.x, anchor.y, after);
  assert.equal(point.x, 381);
  assert.ok(point.y >= safeArea.top + 48 && point.y <= 396 - 48);
});

test('fractional zoom uses the rendered pixel center at both horizontal edges', () => {
  const tap = { x: 100, y: 400 };
  const before = { scale: 1.5, panX: -150.25, panY: -50.25 };
  const anchor = visibleKeyboardAnchor(390, 740, before, tap);
  assert.ok(anchor);
  const after = keyboardView(390, 396, 960, 640, 'custom', before, anchor);
  const point = mapFromRemote(tap.x, tap.y, after);
  assert.equal(point.x, 0.5);
  assert.ok(Math.abs(point.y - 396 * 0.6) < 1e-6);

  const right = { ...before, panX: 239.5 };
  assert.equal(visibleKeyboardAnchor(390, 740, right, tap), null);
  assert.deepEqual(keyboardView(390, 396, 960, 640, 'custom', right, tap), right);
});

test('a zoomed desktop panned horizontally keeps its horizontal position when the keyboard appears', () => {
  const fullFit = fitScale(390, 740, 1920, 1080);
  const options = { fullFit, allowPartialPan: true };
  // Panned to the rightmost side of the desktop with an off-screen center cursor.
  const farRightDesktop = { scale: 1, panX: -1530, panY: -100 };
  assert.deepEqual(keyboardView(390, 396, 1920, 1080, 'original', farRightDesktop, { x: 960, y: 540 }), farRightDesktop);

  // Canvas dragged to the far right edge of the phone screen via partial pan.
  const draggedRight = { scale: 1, panX: 326, panY: -100 };
  const kept = keyboardView(390, 396, 1920, 1080, 'original', draggedRight, { x: 960, y: 540 });
  assert.deepEqual(kept, draggedRight);
  const rendered = computeViewTransform(390, 396, 1920, 1080, 'original', 1, kept, options);
  assert.equal(rendered.panX, draggedRight.panX);

  // An input near the horizontal screen edge only lifts vertically without shifting panX.
  const nearRightEdge = keyboardView(390, 396, 1920, 1080, 'original', farRightDesktop, { x: 1912, y: 650 });
  assert.equal(nearRightEdge.panX, farRightDesktop.panX);
  assert.ok(nearRightEdge.panY + 650 >= 48 && nearRightEdge.panY + 650 <= 396 - 48);

  const partialRightEdge = keyboardView(390, 396, 1920, 1080, 'original', draggedRight, { x: 56, y: 650 });
  assert.equal(partialRightEdge.panX, draggedRight.panX);
  assert.ok(partialRightEdge.panY + 650 >= 48 && partialRightEdge.panY + 650 <= 396 - 48);
  assert.equal(computeViewTransform(390, 396, 1920, 1080, 'original', 1, partialRightEdge, options).panX, draggedRight.panX);

  const nearLeftEdge = keyboardView(390, 396, 1920, 1080, 'original', { scale: 1, panX: 0, panY: -100 }, { x: 8, y: 650 });
  assert.equal(nearLeftEdge.panX, 0);
  assert.ok(nearLeftEdge.panY + 650 >= 48 && nearLeftEdge.panY + 650 <= 396 - 48);
});

test('a portrait keyboard preserves maximum zoom and the input anchor as the available height changes', () => {
  const fullFit = fitScale(390, 780, 1080, 1920);
  const options = { fullFit, allowPartialPan: true };
  const before = { scale: fullFit * 4, panX: -585, panY: -700 };
  const anchor = { x: 540, y: 900 };
  const original = mapFromRemote(anchor.x, anchor.y, before);
  for (const height of [431, 340]) {
    const fit = fitScale(390, height, 1080, 1920);
    const adjusted = keyboardView(390, height, 1080, 1920, 'custom', before, anchor);
    const view = computeViewTransform(390, height, 1080, 1920, 'custom', adjusted.scale / fit, adjusted, options);
    const point = mapFromRemote(anchor.x, anchor.y, view);
    assert.ok(Math.abs(view.scale - before.scale) < 1e-9);
    assert.ok(Math.abs(point.x - original.x) < 1e-6);
    assert.ok(point.y >= 48 && point.y <= height - 48);
    const pinch = computePinchStep(390, height, 1080, 1920, view, 195, 170, 100, 195, 170, 120, options);
    const wheel = computeNextScaleState(390, height, 1080, 1920, view, 10, 195, 170, options);
    assert.equal(pinch.scale, before.scale);
    assert.equal(wheel.scale, before.scale);
    assert.equal(computeViewTransform(390, height, 1080, 1920, 'fit', 1, adjusted, options).scale, fit);
  }
});

test('virtual keyboard reuses the native height and fills only the space that has been released', () => {
  const fullHeight = 740;
  const keyboardHeight = virtualKeyboardHeight(fullHeight, false, 274);
  assert.equal(keyboardHeight, 274);
  for (const visibleHeight of [466, 510, 650, 740]) {
    const reserved = keyboardSpaceToReserve(fullHeight, visibleHeight, keyboardHeight);
    assert.equal(visibleHeight - reserved, 466);
  }
});

test('keyboard height falls back to the current orientation and ignores partial IME measurements', () => {
  assert.equal(virtualKeyboardHeight(740, false), 252);
  assert.equal(virtualKeyboardHeight(390, true), 172);
  assert.equal(virtualKeyboardHeight(740, false, 90), 252);
  assert.equal(virtualKeyboardHeight(390, true, 90), 172);
  assert.equal(keyboardSpaceToReserve(740, 410, 274), 0);
});

test('short windows prioritize five usable rows without exceeding the available height', () => {
  assert.equal(virtualKeyboardHeight(264, true), 140);
  assert.equal(virtualKeyboardHeight(290, true, 180), 180);
  assert.equal(virtualKeyboardHeight(140, true, 126), 140 - keyboardBarHeight(true));
  assert.equal(virtualKeyboardHeight(140, false, 126), 140 - keyboardBarHeight(false));
  assert.equal(virtualKeyboardHeight(40, true), 0);
});

test('landscape overlays preserve scale and horizontal position and only lift a hidden anchor', () => {
  const original = { scale: 1.5, panX: -120, panY: -30 };
  assert.deepEqual(landscapeKeyboardView(740, 151, original, { x: 300, y: 80 }), original);
  const point = { x: 300, y: 250 };
  const shifted = landscapeKeyboardView(740, 151, original, point);
  assert.equal(shifted.scale, original.scale);
  assert.equal(shifted.panX, original.panX);
  const inputY = mapFromRemote(point.x, point.y, shifted).y;
  assert.ok(inputY > 0 && inputY < 151);
  assert.equal(original.panY, -30);
  const left = { ...original, panX: -150.25 };
  const lifted = landscapeKeyboardView(740, 151, left, { x: 100, y: 250 });
  assert.deepEqual(mapFromRemote(100, 250, lifted), { x: 0.5, y: 119 });
});

test('only landscape uses a single toolbar row and keeps the same space during a keyboard switch', () => {
  assert.equal(keyboardBarHeight(false), 84);
  assert.equal(keyboardBarHeight(true), 44);
  const height = 390;
  const keyboard = virtualKeyboardHeight(height, true, 155);
  for (const visible of [235, 300, 390]) {
    const reserved = keyboardSpaceToReserve(height, visible, keyboard);
    assert.equal(visible - reserved - keyboardBarHeight(true), 191);
  }
});
