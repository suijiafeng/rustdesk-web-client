import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { VideoPacket } from './protocol';
import type { WorkerInMessage, WorkerOutMessage, WorkerReply } from './videoDecoderWorker';
import { MAX_DECODE_QUEUE_SIZE } from './decoder';
import { OffscreenRemoteDecoder } from './workerDecoder';

function define(t: TestContext, name: string, value: unknown) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, name, saved);
    else Reflect.deleteProperty(globalThis, name);
  });
}

const packet: VideoPacket = {
  codec: 1, codecName: 'vp8', key: true, display: 0, width: 640, height: 480,
  pts: 0, gatewayUnixMs: 0, data: Uint8Array.of(1),
};
const point = { x: 100, y: 120 };
const callbacks = { onOutput() {}, onError: assert.fail, onNeedRefresh: assert.fail };

for (const offscreen of [true, false]) {
  test(`caret detection reads only painted live frames with ${offscreen ? 'OffscreenCanvas' : 'HTML canvas'}`, t => {
    let now = 0, blinks = 0, closed = 0, fail = false;
    const crops: number[][] = [];
    let baselines = 0;
    const width = 512, height = 72;
    const pixels = new Uint8ClampedArray(width * height * 4);
    class Crop {
      getContext() {
        return {
          drawImage(frame: { open: boolean }, ...rect: number[]) {
            if (!('open' in frame)) { baselines++; return; }
            crops.push([frame.open ? 1 : 0, ...rect]);
          },
          getImageData() {
            if (fail) throw new Error('Readback unavailable');
            return { data: pixels, width, height };
          },
        };
      }
    }
    define(t, 'performance', { now: () => now });
    define(t, 'Worker', undefined);
    define(t, 'OffscreenCanvas', offscreen ? Crop : undefined);
    define(t, 'document', { createElement: () => new Crop() });
    define(t, 'EncodedVideoChunk', class { constructor(options: EncodedVideoChunkInit) { Object.assign(this, options); } });
    define(t, 'VideoDecoder', class {
      state = 'configured';
      decodeQueueSize = 0;
      constructor(private init: VideoDecoderInit) {}
      configure() {}
      close() {}
      decode(chunk: EncodedVideoChunk) {
        const frame = { timestamp: chunk.timestamp, displayWidth: 640, displayHeight: 480, open: true,
          close() { this.open = false; closed++; } };
        this.init.output(frame as unknown as VideoFrame);
      }
    });
    const dec = new OffscreenRemoteDecoder(callbacks, { preferWebGL: false });
    t.after(() => dec.dispose());
    const canvas = { getContext: () => ({ drawImage() {} }) } as unknown as HTMLCanvasElement;
    const paint = (ms: number) => { now = ms; dec.push(packet, canvas); };
    paint(0);
    const cancelOld = dec.watchCaret({ x: 1, y: 2 }, () => { blinks += 100; });
    dec.watchCaret(point, location => { assert.equal(location, 'near'); blinks++; });
    cancelOld();
    paint(1);
    paint(90);
    for (let row = 28; row < 44; row++) {
      const offset = (row * width + width / 2) * 4;
      pixels.fill(255, offset, offset + 4);
    }
    paint(400);
    pixels.fill(0);
    paint(900);
    paint(1100);
    assert.equal(blinks, 1);
    assert.equal(baselines, 2);
    assert.deepEqual(crops, Array(3).fill([1, -156, 84, width, height, 0, 0, width, height]));
    dec.watchCaret(point, () => blinks++)();
    paint(1200);
    dec.watchCaret(point, () => blinks++);
    paint(3300);
    assert.equal(crops.length, 3);
    fail = true;
    dec.watchCaret(point, () => blinks++);
    paint(3400);
    paint(3600);
    assert.equal(crops.length, 4);
    assert.equal(closed, 10);
    assert.equal(dec.getMetrics().renderedCount, closed);
    fail = false;
    dec.watchCaret(point, () => blinks++);
    for (let row = 28; row < 44; row++) {
      const offset = (row * width + width / 2) * 4;
      pixels.fill(255, offset, offset + 4);
    }
    paint(3640);
    assert.equal(blinks, 1, 'Caret appearance alone is insufficient');
    pixels.fill(0);
    paint(4140);
    assert.equal(blinks, 2, 'First disappearance confirms a caret that appeared on the first update');
  });
}

test('worker blink detection discards delayed, superseded, cancelled and closed clicks', t => {
  let now = 0, blinks = 0;
  const requests: WorkerInMessage[] = [];
  let reply: (data: WorkerOutMessage) => void;
  define(t, 'performance', { now: () => now, timeOrigin: 5000 });
  define(t, 'OffscreenCanvas', class {});
  define(t, 'Worker', class {
    onmessage!: (event: { data: WorkerReply }) => void;
    constructor() { reply = data => this.onmessage({ data: { ...data, generation: 0, received: 1 } }); }
    postMessage(msg: WorkerInMessage) { requests.push(msg); }
    terminate() {}
  });
  const dec = new OffscreenRemoteDecoder(callbacks);
  t.after(() => dec.dispose());
  const canvas = { dataset: {}, transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
  dec.push(packet, canvas);
  const watch = () => {
    const stop = dec.watchCaret(point, location => { assert.equal(location, 'same-row'); blinks++; });
    const message = requests.at(-1);
    assert.ok(message?.type === 'watchCaret');
    assert.equal(message.deadlineEpochMs, now + 7000);
    return { stop, blink: () => reply({ type: 'caretBlink', id: message.id, location: 'same-row' }) };
  };
  const old = watch(), current = watch();
  old.stop(); old.blink();
  current.blink(); current.blink();
  assert.equal(blinks, 1);
  const stopped = watch();
  stopped.stop();
  assert.equal(requests.at(-1)?.type, 'cancelCaret');
  stopped.blink();
  const expired = watch();
  now += 2100;
  expired.blink();
  const changed = watch();
  dec.push({ ...packet, display: 1 }, canvas);
  changed.blink();
  const closed = watch();
  dec.close(true);
  closed.blink();
  assert.equal(blinks, 1);
});

function blockedWorker(t: TestContext, onSurfaceLost = () => {}) {
  const sent: WorkerInMessage[] = [];
  let reply!: (data: WorkerReply) => void;
  define(t, 'OffscreenCanvas', class {});
  define(t, 'Worker', class {
    onmessage!: (event: { data: WorkerReply }) => void;
    constructor() { reply = data => this.onmessage({ data }); }
    postMessage(msg: WorkerInMessage) { sent.push(msg); }
    terminate() {}
  });
  const canvas = { dataset: {}, transferControlToOffscreen: () => ({}) } as unknown as HTMLCanvasElement;
  const dec = new OffscreenRemoteDecoder({ ...callbacks, onSurfaceLost, onOutput: () => assert.fail('stale output') });
  t.after(() => dec.dispose());
  const initial = dec.getMetrics();
  const delta = { ...packet, key: false, data: new Uint8Array(16384) };
  const pushes = () => sent.filter(msg => msg.type === 'push');
  return { dec, canvas, initial, delta, sent, pushes, reply: (msg: WorkerReply) => reply(msg) };
}

test('a blocked Worker has bounded video and polling queues and cannot reply across reconnects', async t => {
  const { dec, canvas, initial, delta, sent, pushes, reply } = blockedWorker(t);
  for (let i = 0; i < 300; i++) {
    dec.push(i % 60 === 0 ? packet : delta, canvas);
    dec.checkStall({ expectFrame: true });
  }
  assert.equal(pushes().length, MAX_DECODE_QUEUE_SIZE - 1);
  assert.equal(sent.filter(msg => msg.type === 'checkStall').length, 1);
  assert.equal(dec.getMetrics().inFlightFrames, MAX_DECODE_QUEUE_SIZE);
  assert.equal(dec.getMetrics().droppedCount, 300 - MAX_DECODE_QUEUE_SIZE);
  reply({ type: 'metrics', generation: 0, received: pushes().length, metrics: initial });
  assert.equal(sent.filter(msg => msg.type === 'gap').length, 1);
  dec.push(delta, canvas);
  assert.equal(pushes().length, MAX_DECODE_QUEUE_SIZE, 'a gap requires a new keyframe');
  reply({ type: 'metrics', generation: 0, received: pushes().length, metrics: initial });
  dec.push(packet, canvas);
  assert.equal(dec.getMetrics().inFlightFrames, 1);
  dec.close(true);
  reply({ type: 'needRefresh', generation: 0, received: pushes().length });
  reply({ type: 'output', generation: 0, received: pushes().length, width: 640, height: 480,
    renderedCount: 1, renderedAtEpochMs: performance.timeOrigin, metrics: initial });
  assert.equal(dec.getMetrics().inFlightFrames, 1, 'old receipts cannot free reset credits');
  reply({ type: 'metrics', generation: 1, received: 0, metrics: initial });
  assert.deepEqual(dec.getMetrics(), initial);
  dec.push({ ...packet, data: new Uint8Array(2 * 1024 * 1024) }, canvas);
  dec.push(delta, canvas);
  await Promise.resolve();
  assert.equal(dec.getMetrics().inFlightFrames, 2, 'hold the delta locally behind the oversized key');
  reply({ type: 'metrics', generation: 1, received: 1, metrics: initial });
  assert.equal(pushes().at(-1)?.packet.key, false);
  reply({ type: 'metrics', generation: 1, received: 2, metrics: initial });
  assert.equal(dec.getMetrics().inFlightFrames, 0);
});

test('a burst replaces the unsent tail with the latest key without requesting another', t => {
  const { dec, canvas, initial, delta, sent, pushes, reply } = blockedWorker(t);
  for (let i = 0; i < 8; i++) dec.push({ ...(i === 0 || i >= 6 ? packet : delta), pts: i }, canvas);
  assert.equal(dec.getMetrics().inFlightFrames, MAX_DECODE_QUEUE_SIZE);
  reply({ type: 'metrics', generation: 0, received: 5, metrics: initial });
  dec.push({ ...delta, pts: 8 }, canvas);
  assert.deepEqual(pushes().map(msg => msg.packet.pts), [0, 1, 2, 3, 4, 7, 8]);
  assert.equal(sent.some(msg => msg.type === 'gap'), false);
  assert.equal(dec.getMetrics().droppedCount, 2);
});

test('large keys replace each other before transfer and wait for byte credit across tasks', async t => {
  const { dec, canvas, initial, sent, pushes, reply } = blockedWorker(t);
  const key = (pts: number) => ({ ...packet, pts, data: new Uint8Array(1000 * 1024) });
  dec.push(key(1), canvas);
  dec.push(key(2), canvas);
  await Promise.resolve();
  assert.deepEqual(pushes().map(msg => msg.packet.pts), [2]);
  dec.push(key(3), canvas);
  dec.push(key(4), canvas);
  await Promise.resolve();
  reply({ type: 'metrics', generation: 0, received: 0, metrics: initial });
  assert.equal(pushes().length, 1);
  assert.equal(dec.getMetrics().inFlightFrames, 2);
  reply({ type: 'metrics', generation: 0, received: 1, metrics: initial });
  assert.deepEqual(pushes().map(msg => msg.packet.pts), [2, 4]);
  assert.equal(sent.some(msg => msg.type === 'gap'), false);
  assert.equal(dec.getMetrics().droppedCount, 2);
});

test('repeated resets do not multiply unacknowledged worker data or reset messages', t => {
  const { dec, canvas, initial, sent, pushes, reply } = blockedWorker(t);
  for (let i = 0; i < 10; i++) {
    if (i) dec.close(true);
    for (let n = 0; n < 6; n++) {
      dec.push({ ...packet, pts: i * 10 + n, data: new Uint8Array(128 * 1024) }, canvas);
    }
    dec.checkStall({ expectFrame: true });
    assert.ok(dec.getMetrics().inFlightFrames <= MAX_DECODE_QUEUE_SIZE);
  }
  assert.equal(sent.filter(msg => msg.type === 'close').length, 1);
  assert.equal(sent.filter(msg => msg.type === 'checkStall').length, 1);
  assert.equal(pushes().length, 5);
  reply({ type: 'metrics', generation: 1, received: 0, metrics: initial });
  assert.equal(pushes().at(-1)?.packet.pts, 95);
  assert.equal(dec.getMetrics().inFlightFrames, 1);
});

test('the first new key and its deltas survive the reset acknowledgement without another refresh', t => {
  const { dec, canvas, initial, delta, sent, pushes, reply } = blockedWorker(t);
  dec.push(packet, canvas);
  dec.close(true);
  dec.push({ ...packet, pts: 1 }, canvas);
  dec.push({ ...delta, pts: 2 }, canvas);
  dec.push({ ...delta, pts: 3 }, canvas);
  assert.equal(pushes().length, 1);
  reply({ type: 'metrics', generation: 1, received: 0, metrics: initial });
  assert.deepEqual(pushes().map(msg => msg.packet.pts), [0, 1, 2, 3]);
  assert.equal(sent.some(msg => msg.type === 'gap'), false);
  assert.equal(dec.getMetrics().inFlightFrames, 3);
});

test('unacknowledged bytes and deferred frames share one MiB across repeated resets', t => {
  const { dec, canvas, initial, delta, sent, pushes, reply } = blockedWorker(t);
  const key = { ...packet, data: new Uint8Array(512 * 1024) };
  dec.push(key, canvas);
  for (let i = 0; i < 20; i++) {
    dec.close(true);
    dec.push({ ...key, pts: i + 1 }, canvas);
    dec.push(delta, canvas);
    assert.equal(dec.getMetrics().inFlightFrames, 2);
    assert.equal(dec.getMetrics().droppedCount, 1);
  }
  assert.equal(pushes().length, 1);
  reply({ type: 'metrics', generation: 1, received: 0, metrics: initial });
  assert.deepEqual(pushes().map(msg => msg.packet.pts), [0, 20]);
  assert.equal(sent.at(-1)?.type, 'gap');
});

test('an idle desktop with no outstanding video does not trigger worker replacement', t => {
  let now = 0;
  define(t, 'performance', { now: () => now });
  const { dec, canvas, initial, reply } = blockedWorker(t, () => assert.fail('idle desktop'));
  dec.push(packet, canvas);
  reply({ type: 'metrics', generation: 0, received: 1, metrics: { ...initial, renderedCount: 1, waitingForKey: false } });
  dec.checkStall({ expectFrame: true });
  now = 60_000;
  dec.checkStall({ expectFrame: true });
  assert.equal(canvas.dataset.surfaceLost, undefined);
});

test('only active time with outstanding work can time out a silent worker', t => {
  let now = 0, lost = 0;
  define(t, 'performance', { now: () => now });
  const { dec, canvas } = blockedWorker(t, () => { lost++; });
  dec.push(packet, canvas);
  dec.checkStall({ expectFrame: true });
  now = 4500;
  dec.close(true);
  dec.checkStall({ expectFrame: true });
  dec.suspendWatchdog();
  now += 60_000;
  dec.checkStall({ expectFrame: true });
  assert.equal(lost, 0);
  now += 5000;
  dec.checkStall({ expectFrame: true });
  assert.equal(lost, 1);
  assert.equal(canvas.dataset.surfaceLost, 'true');
  assert.equal(dec.getMetrics().inFlightFrames, 0);
});

test('replacement keys retain a small local delta until the port has credit', async t => {
  const { dec, canvas, initial, delta, sent, pushes, reply } = blockedWorker(t);
  for (const pts of [1, 2]) {
    dec.push({ ...packet, pts, data: new Uint8Array(900 * 1024) }, canvas);
    await Promise.resolve();
  }
  dec.push({ ...delta, pts: 3 }, canvas);
  assert.deepEqual(pushes().map(msg => msg.packet.pts), [1]);
  reply({ type: 'metrics', generation: 0, received: 1, metrics: initial });
  assert.deepEqual(pushes().map(msg => msg.packet.pts), [1, 2, 3]);
  assert.equal(sent.some(msg => msg.type === 'gap'), false);
});

test('an expired deferred key discards its dependent deltas before transfer', async t => {
  let now = 0;
  define(t, 'performance', { timeOrigin: 1000, now: () => now });
  const { dec, canvas, initial, delta, sent, pushes, reply } = blockedWorker(t);
  const key = { ...packet, data: new Uint8Array(900 * 1024), paintByEpochMs: 1800 };
  dec.push(key, canvas);
  await Promise.resolve();
  dec.push(key, canvas);
  dec.push(delta, canvas);
  now = 1000;
  reply({ type: 'metrics', generation: 0, received: 1, metrics: initial });
  assert.equal(pushes().length, 1);
  assert.equal(dec.getMetrics().droppedCount, 2);
  assert.equal(sent.at(-1)?.type, 'gap');
});
