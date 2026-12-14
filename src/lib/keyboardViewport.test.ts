import test from 'node:test';
import assert from 'node:assert/strict';
import {
  keyboardBarHeight, keyboardSpaceToReserve, keyboardView, landscapeKeyboardView, virtualKeyboardHeight,
} from './keyboardViewport.ts';

test('fit view leaves the entire desktop above the keyboard and function bar', () => {
  const view = keyboardView(390, 160, 1920, 1080, 'fit', { scale: 0.203125, panX: 0, panY: 300 }, { x: 1000, y: 1000 });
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

test('an already-visible zoomed input does not move when the keyboard appears', () => {
  const before = { scale: 1, panX: -500, panY: -200 };
  assert.deepEqual(keyboardView(390, 454, 1280, 720, 'custom', before, { x: 600, y: 400 }), before);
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
  const inputY = shifted.panY + point.y * shifted.scale;
  assert.ok(inputY > 0 && inputY < 151);
  assert.equal(original.panY, -30);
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
