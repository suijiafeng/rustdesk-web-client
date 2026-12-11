import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { CursorPublisher, CursorShapes, type CursorMessage } from '../../shared/cursor.ts';
import { CursorImages, cursorImageToCss, scaleCursorImageData } from './cursorImages.ts';

function imageDataFixture(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'ImageData');
  class FakeImageData {
    constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {}
  }
  Object.defineProperty(globalThis, 'ImageData', { value: FakeImageData, configurable: true });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'ImageData', original); else Reflect.deleteProperty(globalThis, 'ImageData'); });
}

const bitmap = (id: string, value = 7, side = 32) => ({
  id, width: side, height: side, hotx: 1, hoty: 2,
  colors: zstdCompressSync(Buffer.alloc(side * side * 4, value)),
});

test('cursor IDs reuse ImageData and publish a bitmap only for a new shape', t => {
  imageDataFixture(t);
  const requested: string[] = [];
  const client = new CursorImages(id => requested.push(id));
  const host = new CursorPublisher(new CursorShapes(), true);
  const first = host.update(bitmap('1'));
  assert.equal(first.type, 'cursorShape');
  if (first.type !== 'cursorShape') throw new Error('missing shape');
  const image = client.receive(first);
  assert.ok(image);
  for (let index = 0; index < 10; index++) {
    const next = host.select('1');
    assert.deepEqual(next, { type: 'cursorId', id: '1' });
    assert.strictEqual(client.select('1'), image);
    assert.ok(JSON.stringify(next).length < JSON.stringify(first).length / 100);
  }
  assert.deepEqual(requested, []);
  const replacement = host.update(bitmap('1', 9));
  assert.equal(replacement.type, 'cursorShape');
  if (replacement.type !== 'cursorShape') throw new Error('missing replacement');
  const replaced = client.receive(replacement);
  assert.equal(replaced?.pixels.data[0], 9);
  assert.notStrictEqual(replaced, image);
});

test('cursor eviction, missing shape recovery and a fresh session cannot use stale bitmaps', t => {
  imageDataFixture(t);
  const requested: string[] = [];
  const client = new CursorImages(id => requested.push(id));
  const host = new CursorPublisher(new CursorShapes(), true);
  const deliver = (message: CursorMessage) => message.type === 'cursorShape' ? client.receive(message) : client.select(message.id);
  for (let index = 0; index < 17; index++) deliver(host.update(bitmap(String(index))));
  assert.deepEqual(host.select('0'), { type: 'cursorShape', id: '0', shape: null });
  assert.equal(deliver(host.select('0')), null);
  assert.ok(client.select('16'));
  client.clear();
  assert.equal(client.select('16'), null);
  assert.equal(client.select('16'), null);
  assert.deepEqual(requested, ['16'], 'only one repair request while a bitmap is missing');
  assert.ok(deliver(host.select(requested[0], true)));
  assert.ok(client.select('16'));
  host.clear(); client.clear();
  assert.equal(deliver(host.select('16')), null);
});

test('large cursor caches enforce the byte budget and legacy transport keeps complete shapes', t => {
  imageDataFixture(t);
  const requests: string[] = [];
  const client = new CursorImages(id => requests.push(id));
  const host = new CursorPublisher(new CursorShapes(), true);
  for (let index = 0; index < 4; index++) {
    const message = host.update(bitmap(String(index), index, 512));
    assert.equal(message.type, 'cursorShape');
    if (message.type === 'cursorShape') client.receive(message);
  }
  assert.equal(client.select('0'), null);
  assert.ok(client.select('3'));
  assert.deepEqual(host.select('0'), { type: 'cursorShape', id: '0', shape: null });
  const legacy = new CursorPublisher(new CursorShapes());
  const shape = legacy.update(bitmap('1'));
  assert.deepEqual(legacy.select('1'), shape);
  assert.equal('id' in shape, false);
  if (shape.type === 'cursorShape') assert.ok(client.receive(shape));
});

test('scaleCursorImageData and cursorImageToCss support crisp 2x enlarged desktop CSS cursors within browser 128px bounds', t => {
  imageDataFixture(t);
  const src = new Uint8ClampedArray([
    255, 0, 0, 255,   0, 255, 0, 255,
    0, 0, 255, 255,   255, 255, 255, 0,
  ]);
  const scaled = scaleCursorImageData({ width: 2, height: 2, data: src }, 4, 4);
  assert.equal(scaled.length, 4 * 4 * 4);
  // Top-left 2x2 block stays pure red (nearest-neighbor crisp outline)
  assert.deepEqual(Array.from(scaled.subarray(0, 8)), [255, 0, 0, 255, 255, 0, 0, 255]);
  // Bottom-right pixel stays transparent
  assert.deepEqual(Array.from(scaled.subarray(4 * 4 * 4 - 4)), [255, 255, 255, 0]);

  const paintedSizes: Array<{ w: number; h: number }> = [];
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement() {
        const canvas = {
          width: 0,
          height: 0,
          getContext() {
            return {
              putImageData(img: { width: number; height: number }) {
                paintedSizes.push({ w: img.width, h: img.height });
              },
            };
          },
          toDataURL() {
            return `data:image/png;base64,${this.width}x${this.height}`;
          },
        };
        return canvas;
      },
    },
  });
  t.after(() => {
    if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
    else Reflect.deleteProperty(globalThis, 'document');
  });

  const cursor = {
    pixels: new ImageData(new Uint8ClampedArray(32 * 32 * 4), 32, 32),
    hotX: 4,
    hotY: 6,
  };
  const css1x = cursorImageToCss(cursor, 1);
  const css2x = cursorImageToCss(cursor, 2);
  assert.equal(css1x, 'url("data:image/png;base64,32x32") 4 6, auto');
  assert.equal(css2x, 'url("data:image/png;base64,64x64") 8 12, auto');
  assert.equal(paintedSizes.length, 2);

  // Cached per scale without re-encoding
  assert.equal(cursorImageToCss(cursor, 2), css2x);
  assert.equal(paintedSizes.length, 2);

  // Large 96x96 cursor clamps smoothly to 128x128 max OS CSS cursor size instead of failing
  const largeCursor = {
    pixels: new ImageData(new Uint8ClampedArray(96 * 96 * 4), 96, 96),
    hotX: 12,
    hotY: 24,
  };
  assert.equal(cursorImageToCss(largeCursor, 2), 'url("data:image/png;base64,128x128") 16 32, auto');
});

test('LRU cursor retention keeps frequently selected arrow cursor alive across 16 transient spinner shapes', t => {
  imageDataFixture(t);
  const client = new CursorImages(() => {});
  const host = new CursorPublisher(new CursorShapes(), true);
  const deliver = (message: CursorMessage) =>
    message.type === 'cursorShape' ? client.receive(message) : client.select(message.id);

  // Register default arrow ('arrow'), then cycle 16 transient spinner frames while occasionally returning to 'arrow'
  const arrow = deliver(host.update(bitmap('arrow', 42)));
  assert.ok(arrow);
  for (let i = 1; i <= 16; i++) {
    deliver(host.update(bitmap(`spin-${i}`, i)));
    if (i === 8) {
      assert.strictEqual(deliver(host.select('arrow')), arrow);
    }
  }
  // 'arrow' was used recently so 'spin-1' is evicted instead of 'arrow'
  assert.strictEqual(deliver(host.select('arrow')), arrow);
  assert.deepEqual(host.select('spin-1'), { type: 'cursorShape', id: 'spin-1', shape: null });
});
