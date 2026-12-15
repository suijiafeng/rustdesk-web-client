import assert from 'node:assert/strict';
import test from 'node:test';
import { cursorInk, isTextBeamCursor, needsCursorMarker, type CursorShape } from './cursorDetect.ts';

function makeBitmap(rows: string[]): ImageData {
  const height = rows.length;
  const width = rows[0].length;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rows[y][x] === '#') {
        data[(y * width + x) * 4 + 3] = 255;
      }
    }
  }
  return { width, height, data, colorSpace: 'srgb' } as ImageData;
}

test('only all-white and all-black pointers need a contrasting outline', () => {
  assert.equal(cursorInk(makeBitmap(['...'])), null);
  assert.equal(cursorInk(makeBitmap(['.#.']))?.outline, 'light');
  const white = makeBitmap(['.#.']);
  white.data.fill(255, 4, 7);
  assert.equal(cursorInk(white)?.outline, 'dark');
  const mixed = makeBitmap(['##']);
  mixed.data.fill(255, 0, 3);
  assert.equal(cursorInk(mixed)?.outline, undefined);
  const red = makeBitmap(['#']);
  red.data[0] = 255;
  assert.equal(cursorInk(red)?.outline, undefined);
});

test('a virtual mouse marks only transparent or mostly clipped cursor shapes', () => {
  const box = { w: 100, h: 80 };
  const shape = { pixels: makeBitmap(['..####..', '..####..']), hotX: 2, hotY: 0 };
  assert.equal(needsCursorMarker(shape, { x: 0, y: 0 }, box, 1), false, 'Ignore transparent padding');
  assert.equal(needsCursorMarker(shape, { x: 97, y: 0 }, box, 1), false);
  assert.equal(needsCursorMarker(shape, { x: 97, y: 0 }, box, 2), true, 'Magnification changes the visible fraction');
  assert.equal(needsCursorMarker(shape, { x: 99, y: 0 }, box, 1), true);
  assert.equal(needsCursorMarker(shape, { x: 20, y: 79.9 }, box, 1), true);
  assert.equal(needsCursorMarker({ ...shape, hotX: 5 }, { x: 0, y: 30 }, box, 1), true);
  assert.equal(needsCursorMarker({ ...shape, pixels: makeBitmap(['....']) }, { x: 50, y: 40 }, box, 1), true);
});

test('isTextBeamCursor recognizes a vertical I-beam cursor', () => {
  const ibeam: CursorShape = {
    pixels: makeBitmap([
      '#######',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '#######',
    ]),
    hotX: 3,
    hotY: 5,
  };
  assert.equal(isTextBeamCursor(ibeam), true);
});

test('isTextBeamCursor rejects solid blocks, empty bitmaps, and off-center hotspots', () => {
  assert.equal(isTextBeamCursor(null), false);

  const solidBlock: CursorShape = {
    pixels: makeBitmap([
      '######',
      '######',
      '######',
      '######',
      '######',
      '######',
      '######',
      '######',
      '######',
    ]),
    hotX: 3,
    hotY: 4,
  };
  assert.equal(isTextBeamCursor(solidBlock), false);

  const offCenterHotspot: CursorShape = {
    pixels: makeBitmap([
      '#######',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '...#...',
      '#######',
    ]),
    hotX: 0,
    hotY: 0,
  };
  assert.equal(isTextBeamCursor(offCenterHotspot), false);
});
