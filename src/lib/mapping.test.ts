import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampPan,
  computeNextScaleState,
  computePinchStep,
  computeViewTransform,
  cursorFollowDelta,
  fitScale,
  mapFromRemote,
  mapToRemote,
  mapToRemoteClamped,
  zoomAround,
} from './mapping';

test('fits 1280x720 into 900x900, maps center accurately, and rejects out-of-bounds clicks', () => {
  const scale = fitScale(900, 900, 1280, 720);
  assert.ok(Math.abs(scale - 900 / 1280) < 1e-6);

  const pan = clampPan(900, 900, 1280, 720, scale, 0, 0);
  const t = { scale, ...pan };
  const center = mapToRemote(450, 450, 1280, 720, t);
  assert.ok(center);
  assert.ok(Math.abs(center.x - 640) <= 1);
  assert.ok(Math.abs(center.y - 360) <= 1);

  // Above the letterboxed canvas must return null
  assert.equal(mapToRemote(450, 10, 1280, 720, t), null);
});

test('fractional fit preserves exact pixel boundaries for clicks and drags after a resize', () => {
  const view = computeViewTransform(1280, 800, 800, 600, 'fit', 1, { panX: 0, panY: 0 });
  for (const map of [mapToRemote, mapToRemoteClamped]) {
    assert.deepEqual(map(640, 400, 800, 600, view), { x: 400, y: 300 });
    assert.deepEqual(map(639.999, 400, 800, 600, view), { x: 399, y: 300 });
  }
});

test('clamps 1:1 panning within viewport bounds', () => {
  const clamped = clampPan(800, 600, 1280, 720, 1, 40, -900);
  assert.deepEqual(clamped, { panX: 0, panY: -120 });
});

test('restored zoom centers the actual frame, without treating an explicit origin as unset', () => {
  const options = { allowPartialPan: true };
  const restored = computeViewTransform(390, 844, 1920, 1080, 'custom', 2, null, options);
  assert.deepEqual(restored, { scale: 0.40625, panX: -195, panY: 202.625 });
  assert.deepEqual(mapToRemote(195, 422, 1920, 1080, restored), { x: 960, y: 540 });

  const origin = { panX: 0, panY: 0 };
  assert.deepEqual(computeViewTransform(390, 844, 1920, 1080, 'custom', 2, origin, options),
    { scale: restored.scale, ...origin });
});

test('restored original and constrained zoom use the center of the safe area', () => {
  const options = { safeArea: { left: 44, right: 20, top: 0, bottom: 20 }, allowPartialPan: true };
  const original = computeViewTransform(844, 390, 1920, 1080, 'original', 1, null, options);
  assert.deepEqual(original, { scale: 1, panX: -526, panY: -355 });
  const clamped = computeViewTransform(844, 390, 1920, 1080, 'custom', 0.5, null, options);
  assert.deepEqual(mapToRemote(434, 185, 1920, 1080, clamped), { x: 960, y: 540 });
});

test('phone fit, touch and zoom share the safe rectangle inside the full stage', () => {
  const options = { safeArea: { left: 44, right: 20, top: 0, bottom: 20 }, allowPartialPan: true };
  const fit = computeViewTransform(844, 390, 1560, 740, 'fit', 1, { panX: 0, panY: 0 }, options);
  assert.deepEqual(fit, { scale: 0.5, panX: 44, panY: 0 });
  assert.equal(mapToRemote(43, 160, 1560, 740, fit), null);
  assert.deepEqual(mapToRemote(434, 185, 1560, 740, fit), { x: 780, y: 370 });
  const pinch = computePinchStep(844, 390, 1560, 740, fit, 434, 185, 100, 434, 185, 80, options);
  assert.equal(pinch.viewMode, 'fit');
  assert.equal(pinch.scale, fit.scale);
  const zoom = computeNextScaleState(844, 390, 1560, 740, fit, 1, 434, 185, options);
  assert.deepEqual(mapToRemote(434, 185, 1560, 740, { ...zoom.pan, scale: zoom.scale }), { x: 780, y: 370 });
});

test('zoomAround keeps the remote coordinate under the anchor unchanged', () => {
  const t0 = { scale: 0.75, panX: 50, panY: 80 };
  const anchorX = 320;
  const anchorY = 240;
  const before = mapToRemote(anchorX, anchorY, 1280, 720, t0);
  assert.ok(before);

  const nextPan = zoomAround(anchorX, anchorY, t0.scale, 1.5, t0.panX, t0.panY);
  const t1 = { scale: 1.5, ...nextPan };
  const after = mapToRemote(anchorX, anchorY, 1280, 720, t1);
  assert.ok(after);
  assert.ok(Math.abs(after.x - before.x) <= 1);
  assert.ok(Math.abs(after.y - before.y) <= 1);
});

test('mapFromRemote and mapToRemote roundtrip cleanly when zoomed and panned', () => {
  const t = { scale: 1.6, panX: -240, panY: -110 };
  const screen = mapFromRemote(640, 486, t);
  const back = mapToRemote(screen.x, screen.y, 1280, 720, t);
  assert.deepEqual(back, { x: 640, y: 486 });
});

test('cursor follow respects manual panning until a fitted desktop clips the cursor', () => {
  assert.equal(cursorFollowDelta(390, 393, 0, fitScale(393, 844, 1366, 768) * 1366), 0);
  assert.equal(cursorFollowDelta(385, 390, 115, 390), 0);
  assert.equal(cursorFollowDelta(460, 390, 115, 390), -102);
  assert.equal(cursorFollowDelta(398, 390, 10, 390), -10);
  assert.equal(cursorFollowDelta(-4, 390, -12, 240), 12);
  assert.equal(cursorFollowDelta(385, 390, -100, 780), -27, 'Zoomed views retain their edge margin');
});

test('computeNextScaleState and computeViewTransform share consistent scale bounds', () => {
  const cur = computeViewTransform(1440, 900, 1280, 720, 'fit', 1, { panX: 0, panY: 0 });
  const zoomedOut = computeNextScaleState(1440, 900, 1280, 720, cur, 1.0, 720, 450);
  const rendered = computeViewTransform(
    1440,
    900,
    1280,
    720,
    zoomedOut.viewMode,
    zoomedOut.zoom,
    zoomedOut.pan,
  );
  assert.equal(zoomedOut.viewMode, 'original');
  assert.equal(rendered.scale, 1);
});

test('mapToRemoteClamped clamps edge coordinates instead of dropping drag/pointerup events', () => {
  const t = { scale: 0.5, panX: 100, panY: 50 };
  assert.deepEqual(mapToRemoteClamped(0, 0, 1280, 720, t), { x: 0, y: 0 });
  assert.deepEqual(mapToRemoteClamped(2000, 2000, 1280, 720, t), { x: 1279, y: 719 });
});

test('computePinchStep accumulates small 60/120Hz pinch increments smoothly without deadzone loss', () => {
  const boxW = 390;
  const boxH = 740;
  const remoteW = 1920;
  const remoteH = 1080;
  let cur = computeViewTransform(boxW, boxH, remoteW, remoteH, 'fit', 1, { panX: 0, panY: 0 });
  const startScale = cur.scale;

  // Simulate 50 smooth frames where finger distance grows 1.4% per frame (below old deadzone!)
  // Feed viewMode, zoom, and pan back through computeViewTransform just like useViewTransform.
  let dist = 100;
  for (let i = 0; i < 50; i++) {
    const nextDist = dist * 1.014;
    const step = computePinchStep(
      boxW,
      boxH,
      remoteW,
      remoteH,
      cur,
      195,
      370,
      dist,
      195,
      370,
      nextDist,
    );
    cur = computeViewTransform(boxW, boxH, remoteW, remoteH, step.viewMode, step.zoom, step.pan);
    dist = nextDist;
  }

  // Expected ~2x scale growth (1.014^50 ≈ 2.004)
  assert.ok(
    cur.scale > startScale * 1.9 && cur.scale < startScale * 2.1,
    `expected scale ~${(startScale * 2).toFixed(3)}, got ${cur.scale.toFixed(3)}`,
  );
});

test('computeNextScaleState zooms in smoothly from small fit values below 0.1', () => {
  const boxW = 320;
  const boxH = 500;
  const remoteW = 3840;
  const remoteH = 2160;
  const start = computeViewTransform(boxW, boxH, remoteW, remoteH, 'fit', 1, null);
  assert.ok(start.scale < 0.1);
  const zoomedIn = computeNextScaleState(boxW, boxH, remoteW, remoteH, start, start.scale * 1.1, 160, 250);
  const rendered = computeViewTransform(boxW, boxH, remoteW, remoteH, zoomedIn.viewMode, zoomedIn.zoom, zoomedIn.pan);
  assert.equal(zoomedIn.viewMode, 'custom');
  assert.ok(Math.abs(rendered.scale - start.scale * 1.1) < 1e-9);
  const zoomedBack = computeNextScaleState(boxW, boxH, remoteW, remoteH, rendered, start.scale, 160, 250);
  assert.equal(zoomedBack.viewMode, 'fit');
  assert.equal(zoomedBack.scale, start.scale);
});

test('allows dragging initial fit desktop all the way to the very top and very bottom', () => {
  // Portrait phone (390x780) viewing 1920x1080 desktop at fit scale (~0.203, imgH ≈ 219.375)
  const boxW = 390;
  const boxH = 780;
  const remoteW = 1920;
  const remoteH = 1080;
  const fit = fitScale(boxW, boxH, remoteW, remoteH);
  const imgH = remoteH * fit;

  const toTop = clampPan(boxW, boxH, remoteW, remoteH, fit, 0, -500, { allowEdgePan: true });
  assert.equal(toTop.panY, 0, 'should reach the very top edge (panY = 0)');

  const toBottom = clampPan(boxW, boxH, remoteW, remoteH, fit, 0, 1000, { allowEdgePan: true });
  assert.ok(
    Math.abs(toBottom.panY - (boxH - imgH)) < 0.01,
    'should reach the very bottom edge (panY = boxH - imgH)',
  );

  // Two-finger pan at fit scale should switch out of locked fit so top/bottom drag persists
  const initial = computeViewTransform(boxW, boxH, remoteW, remoteH, 'fit', 1, { panX: 0, panY: 0 });
  const pannedUp = computePinchStep(
    boxW,
    boxH,
    remoteW,
    remoteH,
    initial,
    195,
    400,
    100,
    195,
    100,
    100,
  );
  assert.equal(pannedUp.viewMode, 'custom');
  assert.equal(pannedUp.pan.panY, 0);
});

test('keeps a fitted desktop draggable at all four corners without changing its scale', () => {
  // A fit scale close to 1:1 must stay at its fitted size while panning.
  const initial = computeViewTransform(1904, 1071, 1920, 1080, 'fit', 1, { panX: 0, panY: 0 });
  const options = { allowPartialPan: true };
  for (const directionX of [-1, 1]) {
    for (const directionY of [-1, 1]) {
      const next = computePinchStep(1904, 1071, 1920, 1080, initial,
        952, 535, 100, 952 + directionX * 2000, 535 + directionY * 2000, 100, options);
      const rendered = computeViewTransform(1904, 1071, 1920, 1080, next.viewMode, next.zoom, next.pan, options);
      assert.deepEqual(rendered, { scale: initial.scale, panX: directionX * 1840, panY: directionY * 1007 });
    }
  }
});

test('can drag each enlarged remote corner to the middle of a phone viewport', () => {
  const options = { allowPartialPan: true };
  const initial = { scale: 1, panX: -765, panY: -170 };
  for (const x of [0, 1919]) {
    for (const y of [0, 1079]) {
      const corner = mapFromRemote(x, y, initial);
      const next = computePinchStep(390, 740, 1920, 1080, initial,
        corner.x, corner.y, 100, 195, 370, 100, options);
      const rendered = computeViewTransform(390, 740, 1920, 1080, next.viewMode, next.zoom, next.pan, options);
      assert.equal(rendered.scale, initial.scale);
      assert.deepEqual(mapFromRemote(x, y, rendered), { x: 195, y: 370 });
    }
  }
});

test('keeps a small desktop reachable above the keyboard while dragging', () => {
  const options = { allowPartialPan: true, bottomInset: 84 };
  assert.deepEqual(clampPan(120, 164, 100, 60, 1, 1000, 1000, options), { panX: 70, panY: 50 });
  assert.deepEqual(clampPan(120, 164, 100, 60, 1, -1000, -1000, options), { panX: -50, panY: -30 });
});

test('pinch, wheel and rendering limit zoom to four times fit while keeping 1:1 reachable', () => {
  for (const [width, height, expected] of [[390, 780, 1], [780, 390, 4 * 390 / 1080], [1920, 1080, 4]]) {
    const initial = computeViewTransform(width, height, 1920, 1080, 'fit', 1, { panX: 0, panY: 0 });
    const x = width / 2, y = height / 2;
    const pinch = computePinchStep(width, height, 1920, 1080, initial, x, y, 20, x, y, 200);
    const wheel = computeNextScaleState(width, height, 1920, 1080, initial, 10, x, y);
    const rendered = computeViewTransform(width, height, 1920, 1080, 'custom', 10, pinch.pan);
    assert.equal(pinch.scale, expected);
    assert.equal(wheel.scale, expected);
    assert.equal(rendered.scale, expected);
  }
});

test('a small reverse pinch immediately zooms out from the 1:1 limit without drifting', () => {
  const initial = { scale: 1, panX: -765, panY: -170 };
  const step = computePinchStep(390, 740, 1920, 1080, initial, 195, 370, 200, 195, 370, 199);
  const rendered = computeViewTransform(390, 740, 1920, 1080, step.viewMode, step.zoom, step.pan);
  assert.equal(rendered.scale, 199 / 200);
  assert.equal(rendered.panX + 960 * rendered.scale, 195);
  assert.equal(rendered.panY + 540 * rendered.scale, 370);
});

test('fit > 1 supports smooth zoom out from fit to 1:1 and snaps back to fit when zooming in', () => {
  const boxW = 1440;
  const boxH = 900;
  const remoteW = 1280;
  const remoteH = 720;
  const fit = fitScale(boxW, boxH, remoteW, remoteH);
  assert.equal(fit, 1.125);

  // Smooth centered pinch-out from fit with <1% steps must leave fit instead of locking up.
  let cur = computeViewTransform(boxW, boxH, remoteW, remoteH, 'fit', 1, { panX: 0, panY: 0 });
  for (let i = 0; i < 10; i++) {
    const step = computePinchStep(boxW, boxH, remoteW, remoteH, cur, 720, 450, 200, 720, 450, 199);
    cur = computeViewTransform(boxW, boxH, remoteW, remoteH, step.viewMode, step.zoom, step.pan);
  }
  assert.ok(cur.scale < fit * 0.96, `expected smooth pinch-out below fit, got ${cur.scale}`);

  // Stepping further below fit must not snap back up to fit.
  const below = computeViewTransform(boxW, boxH, remoteW, remoteH, 'custom', 1.12 / fit, { panX: 0, panY: 0 });
  const furtherOut = computeNextScaleState(boxW, boxH, remoteW, remoteH, below, 1.116, 720, 450);
  assert.equal(furtherOut.viewMode, 'custom');
  assert.equal(furtherOut.scale, 1.116);

  // Zooming back up from 1:1 toward fit must snap cleanly back to 'fit'.
  const original = computeViewTransform(boxW, boxH, remoteW, remoteH, 'original', 1, { panX: 0, panY: 0 });
  const snapped = computeNextScaleState(boxW, boxH, remoteW, remoteH, original, fit, 720, 450);
  assert.equal(snapped.viewMode, 'fit');
  assert.equal(snapped.scale, fit);
  const nearFit = computeNextScaleState(boxW, boxH, remoteW, remoteH, original, fit * 0.995, 720, 450);
  assert.equal(nearFit.viewMode, 'fit');
  assert.equal(nearFit.scale, fit);
});

test('gives top and bottom clearance at the maximum phone zoom', () => {
  const boxW = 390;
  const boxH = 780;
  const remoteW = 1920;
  const remoteH = 1080;
  const cur = computeViewTransform(boxW, boxH, remoteW, remoteH, 'fit', 1, { panX: 0, panY: 0 });
  const zoomed = computeNextScaleState(boxW, boxH, remoteW, remoteH, cur, 4.0, 195, 390, {
    edgePadding: 48,
    bottomInset: 112,
  });
  assert.equal(zoomed.scale, 1);

  const topClear = clampPan(boxW, boxH, remoteW, remoteH, zoomed.scale, 0, 200, {
    allowEdgePan: true,
    edgePadding: 48,
    bottomInset: 112,
  });
  assert.equal(topClear.panY, 48, 'zoomed top edge clears floating handle by edgePadding');

  const bottomClear = clampPan(boxW, boxH, remoteW, remoteH, zoomed.scale, 0, -99999, {
    allowEdgePan: true,
    edgePadding: 48,
    bottomInset: 112,
  });
  assert.equal(
    bottomClear.panY,
    boxH - remoteH * zoomed.scale - 48 - 112,
    'zoomed bottom edge clears floating bar + soft keyboard inset',
  );
});


