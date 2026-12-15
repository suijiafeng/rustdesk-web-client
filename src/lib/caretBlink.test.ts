import assert from 'node:assert/strict';
import test from 'node:test';
import { CaretBlink } from './caretBlink.ts';

function frame(background = 235, width = 56, height = 72) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set([background, background, background, 255], i);
  return { width, height, data, colorSpace: 'srgb' } as ImageData;
}

function bar(image: ImageData, x = 28, y = 28, w = 1, h = 16, shade = 20) {
  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) {
      image.data.set([shade, shade, shade, 255], (row * image.width + col) * 4);
    }
  }
  return image;
}

test('a sparse stream needs two opposite changes of a nearby vertical caret', () => {
  const blink = new CaretBlink();
  const on = bar(frame(), 42, 9, 1, 15);
  assert.equal(blink.sample(on, 0), false);
  assert.equal(blink.sample(frame(), 510), false);
  assert.equal(blink.sample(on, 1030), 'near');
});

test('light caret on a dark desktop tolerates repeated frames and compression noise', () => {
  const blink = new CaretBlink();
  for (let t = 0; t < 1000; t += 100) {
    const crop = frame(t % 200 ? 22 : 31);
    if (t >= 400) bar(crop, 14, 44, 2, 20, 225);
    assert.equal(blink.sample(crop, t), false);
  }
  assert.equal(blink.sample(frame(25), 1000), 'near');
});

test('a wide empty field can put the caret on either side of the tap but needs pointer confirmation', () => {
  for (const [width, x] of [[56, 10], [512, 52], [512, 460]]) {
    const blink = new CaretBlink();
    blink.sample(frame(235, width), 0);
    assert.equal(blink.sample(bar(frame(235, width), x), 300), false);
    assert.equal(blink.sample(frame(235, width), 800), 'same-row');
  }
});

test('blinking in a neighboring field or on another line does not count', () => {
  for (const [border, x, y] of [[true, 60, 28], [true, 440, 28], [false, 60, 12]] as const) {
    const field = () => border ? bar(frame(235, 512), x < 256 ? 150 : 340, 18, 1, 36, 140) : frame(235, 512);
    const blink = new CaretBlink();
    blink.sample(field(), 0);
    assert.equal(blink.sample(bar(field(), x, y), 300), false);
    assert.equal(blink.sample(field(), 800), false);
  }
});

test('even a nearby blink must not cross a field border', () => {
  for (const [x, y, borderX, borderY, w, h] of [
    [18, 28, 22, 15, 1, 42], [28, 10, 4, 31, 48, 1], [28, 46, 4, 40, 48, 1],
  ]) {
    const field = () => bar(frame(), borderX, borderY, w, h, 115);
    const blink = new CaretBlink();
    blink.sample(field(), 0);
    blink.sample(bar(field(), x, y), 300);
    assert.equal(blink.sample(field(), 800), false);
  }
});

test('unrelated animation outside the original crop and isolated noise preserve a local blink', () => {
  const blink = new CaretBlink();
  blink.sample(frame(235, 512), 0);
  const on = bar(bar(bar(frame(235, 512), 256), 20, 4, 50, 32), 247, 30, 1, 1);
  assert.equal(blink.sample(on, 300), false);
  assert.equal(blink.sample(frame(235, 512), 800), 'near');
});

test('an I-beam, selection, scrolling, noise and off-line changes are not insertion carets', () => {
  const beam = bar(bar(bar(frame()), 27, 28, 3, 1), 27, 43, 3, 1);
  const noise = frame();
  for (let i = 0; i < 20; i++) bar(noise, (i * 7) % 56, i * 3, 1, 1);
  for (const image of [
    beam, bar(frame(), 22, 28, 12), bar(frame(), 28, 0, 1, 72), frame(55), noise,
    bar(frame(), 0), bar(frame(), 28, 53), bar(frame(), 28, 35, 1, 4),
  ]) {
    const blink = new CaretBlink();
    assert.equal(blink.sample(frame(), 0), false);
    assert.equal(blink.sample(image, 400), false);
    assert.equal(blink.sample(frame(), 900), false);
  }
});

test('changes must restore the original brightness at the same location and blink cadence', () => {
  for (const [last, time] of [
    [bar(frame()), 900], [bar(frame(), 28, 28, 1, 16, 140), 900],
    [bar(frame(), 30), 900], [frame(), 500], [frame(), 1800],
  ] as const) {
    const blink = new CaretBlink();
    blink.sample(frame(), 0);
    blink.sample(bar(frame()), 400);
    assert.equal(blink.sample(last, time), false);
  }
});

test('a scene change or resized crop invalidates the previous blink edge', () => {
  for (const changed of [frame(10), frame(10, 58)]) {
    const blink = new CaretBlink();
    blink.sample(frame(), 0);
    blink.sample(bar(frame()), 400);
    blink.sample(changed, 550);
    blink.sample(bar(frame()), 650);
    assert.equal(blink.sample(frame(), 900), false);
  }
});
