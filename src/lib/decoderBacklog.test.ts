import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  applyResolvedHardwarePrefs,
  getResolvedHardwarePrefs,
  KEYFRAME_WAIT_REFRESH_MS,
  MAX_DECODE_QUEUE_SIZE,
  REFRESH_COOLDOWN_MS,
  RemoteDecoder,
  SURFACE_LOST_GRACE_MS,
} from './decoder.ts';
import type { VideoPacket } from './protocol.ts';
import { OffscreenRemoteDecoder } from './workerDecoder.ts';

class SlowDecoder {
  static instances: SlowDecoder[] = [];
  static acceptsImmediately = false;
  state: CodecState = 'unconfigured';
  decodeQueueSize = 0;
  closeCalls = 0;
  chunks: EncodedVideoChunk[] = [];
  constructor(readonly callbacks: VideoDecoderInit) { SlowDecoder.instances.push(this); }
  configure() { this.state = 'configured'; }
  decode(chunk: EncodedVideoChunk) {
    this.chunks.push(chunk);
    if (!SlowDecoder.acceptsImmediately) this.decodeQueueSize++;
  }
  close() { this.closeCalls++; this.state = 'closed'; this.decodeQueueSize = 0; this.chunks = []; }
  output(id: number) {
    return this.outputTimestamp(id, this.chunks.shift()?.timestamp ?? 0);
  }
  outputTimestamp(id: number, timestamp: number) {
    const frame = { id, timestamp, displayWidth: 640, displayHeight: 480, closeCalls: 0,
      close() { this.closeCalls++; } };
    this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1);
    this.callbacks.output(frame as unknown as VideoFrame);
    return frame;
  }
}

function fixture(t: TestContext, acceptsImmediately = false, lowLatency = false) {
  SlowDecoder.instances = [];
  SlowDecoder.acceptsImmediately = acceptsImmediately;
  let nowMs = 10_000;
  const frames = new Map<number, FrameRequestCallback>();
  const cancelled: FrameRequestCallback[] = [];
  let sequence = 0;
  const globals = {
    performance: { now: () => nowMs, timeOrigin: 1000 },
    VideoDecoder: SlowDecoder,
    EncodedVideoChunk: class { constructor(options: EncodedVideoChunkInit) { Object.assign(this, options); } },
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++sequence, callback); return sequence; },
    cancelAnimationFrame: (id: number) => { const callback = frames.get(id); if (callback) cancelled.push(callback); frames.delete(id); },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => { if (original) Object.defineProperty(globalThis, name, original); else Reflect.deleteProperty(globalThis, name); });
  }
  const painted: number[] = [];
  const errors: string[] = [];
  const outputs: number[] = [];
  let refreshes = 0;
  const canvas = { width: 640, height: 480, getContext: () => ({ drawImage: (frame: { id: number }) => painted.push(frame.id) }) } as unknown as HTMLCanvasElement;
  const remote = new RemoteDecoder({ onOutput: (_width, _height, count) => outputs.push(count),
    onError: message => errors.push(message), onNeedRefresh: () => { refreshes++; } }, { lowLatency });
  t.after(() => remote.close());
  const push = (key: boolean, id = 1, paintByEpochMs?: number, decodeOnlyUntilEpochMs?: number, receivedAtEpochMs?: number) => remote.push({
    codec: 1, codecName: 'vp8', key, display: 0, width: 640, height: 480,
    pts: id * 33, gatewayUnixMs: 0, data: Uint8Array.of(id), paintByEpochMs, decodeOnlyUntilEpochMs, receivedAtEpochMs,
  } satisfies VideoPacket, canvas);
  const paint = () => { const queued = [...frames.values()]; frames.clear(); for (const callback of queued) callback(0); };
  return { remote, canvas, push, paint, painted, outputs, errors, frames, cancelled, refreshes: () => refreshes,
    advance: (ms: number) => { nowMs += ms; },
    latest: () => SlowDecoder.instances.at(-1)! };
}

test('receive-to-draw time follows the painted frame across worker wait, decode and paint scheduling', t => {
  const f = fixture(t);
  const epoch = performance.timeOrigin + performance.now();
  f.push(true, 1, undefined, undefined, epoch - 90);
  f.latest().output(1);
  f.push(false, 2, undefined, undefined, epoch - 12);
  f.advance(21);
  f.latest().output(2);
  assert.equal(f.remote.getMetrics().receiveToDrawMs, undefined);
  f.advance(8);
  f.paint();
  assert.deepEqual(f.painted, [2]);
  assert.equal(f.remote.getMetrics().decodeLatencyMs, 21);
  assert.equal(f.remote.getMetrics().receiveToDrawMs, 41);
  f.remote.close();
  assert.equal(f.remote.getMetrics().receiveToDrawMs, undefined);
});

test('a warm desktop draws the first frame and isolated edits without an animation tick, while bursts still coalesce', t => {
  const f = fixture(t);
  f.remote.warmUp(f.canvas);
  f.push(true, 1, 12_000, undefined, 11_000);
  f.advance(8);
  f.latest().output(1);
  assert.deepEqual(f.painted, [1]);
  assert.equal(f.remote.getMetrics().receiveToDrawMs, 8);
  assert.equal(f.frames.size, 0);

  f.advance(33);
  f.push(false, 2);
  const replaced = f.latest().output(2);
  f.push(false, 3);
  f.latest().output(3);
  assert.equal(replaced.closeCalls, 1);
  assert.equal(f.frames.size, 1);
  f.paint();
  assert.deepEqual(f.painted, [1, 3]);

  f.advance(200);
  f.push(false, 4);
  f.latest().output(4);
  assert.deepEqual(f.painted, [1, 3, 4]);
  assert.equal(f.frames.size, 0);
  f.advance(200);
  f.push(false, 5);
  f.push(false, 6);
  f.latest().output(5);
  assert.equal(f.frames.size, 1, 'a newer frame is already being decoded');
  f.latest().output(6);
  f.paint();
  assert.deepEqual(f.painted, [1, 3, 4, 6]);

  f.advance(200);
  f.push(false, 7, performance.timeOrigin + performance.now() + 5);
  f.advance(6);
  assert.equal(f.latest().output(7).closeCalls, 1);
  assert.deepEqual(f.painted, [1, 3, 4, 6], 'the immediate path observes the same paint deadline');
  assert.equal(f.remote.getMetrics().waitingForKey, true);
});

test('main-thread fallback primes the current canvas during connection and cancels stale warm-ups', t => {
  const f = fixture(t);
  const packet = {
    codec: 1, codecName: 'vp8', key: true, display: 0, width: 640, height: 480,
    pts: 1, gatewayUnixMs: 0, data: Uint8Array.of(1),
  } satisfies VideoPacket;
  for (const disableWorker of [true, false]) {
    const remote = new OffscreenRemoteDecoder({
      onOutput() {}, onError: assert.fail, onNeedRefresh: assert.fail,
    }, { disableWorker, preferWebGL: false });
    t.after(() => remote.dispose());
    let contexts = 0;
    const canvas = {
      dataset: {},
      getContext: () => { contexts++; return f.canvas.getContext('2d'); },
    } as unknown as HTMLCanvasElement;
    remote.warmUp(canvas);
    remote.warmUp(canvas);
    assert.equal(contexts, 0, 'opening the socket must not wait on main-thread context creation');
    assert.equal(f.frames.size, 1);
    remote.close();
    f.paint();
    assert.equal(contexts, 0);
    for (const flag of ['surfaceLost', 'offscreenTransferred']) {
      remote.warmUp(canvas);
      canvas.dataset[flag] = 'true';
      f.paint();
      remote.warmUp(canvas);
      f.paint();
      delete canvas.dataset[flag];
      assert.equal(contexts, 0, `a canvas marked ${flag} cannot become the main-thread renderer`);
    }
    remote.warmUp(canvas);
    f.paint();
    assert.equal(contexts, 1);
    remote.push(packet, canvas);
    f.latest().output(1);
    assert.equal(remote.getMetrics().renderedCount, 1);
    assert.equal(f.frames.size, 0);
    remote.close();
    remote.warmUp(canvas);
    f.paint();
    assert.equal(contexts, 2, 'new logins can prime the existing fallback');
  }
});

test('mobile draws isolated updates immediately and coalesces bursts without painting expired frames', t => {
  const f = fixture(t, false, true);
  f.push(true, 1);
  f.latest().output(1);
  assert.deepEqual(f.painted, [1]);
  assert.equal(f.frames.size, 0);
  f.advance(33);
  f.push(false, 2);
  f.latest().output(2);
  assert.deepEqual(f.painted, [1, 2]);
  f.push(false, 3);
  const superseded = f.latest().output(3);
  f.push(false, 4);
  f.latest().output(4);
  assert.equal(superseded.closeCalls, 1);
  assert.equal(f.frames.size, 1);
  f.paint();
  assert.deepEqual(f.painted, [1, 2, 4]);
  f.push(false, 5, 11_050);
  f.advance(40);
  assert.equal(f.latest().output(5).closeCalls, 1);
  assert.deepEqual(f.painted, [1, 2, 4]);
  assert.equal(f.remote.getMetrics().waitingForKey, true);
});

test('mobile catch-up waits for an independent picture and ignores stale decoder output', t => {
  const f = fixture(t, false, true);
  f.push(true, 1);
  const old = f.latest();
  old.output(1);
  f.push(false, 2);
  f.push(false, 3);
  f.advance(110);
  f.push(false, 4);
  assert.equal(f.latest(), old);
  f.push(true, 5);
  assert.notEqual(f.latest(), old);
  assert.equal(old.output(3).closeCalls, 1);
  f.latest().output(5);
  assert.deepEqual(f.painted, [1, 5]);
  assert.equal(f.refreshes(), 0);
});

test('a decode-only key keeps refresh armed on a static desktop until a fresh delta paints', t => {
  const f = fixture(t);
  f.push(true, 1, 10_600, 11_400);
  const key = f.latest().output(1);
  assert.equal(key.closeCalls, 1);
  assert.equal(f.frames.size, 0);
  assert.equal(f.remote.getMetrics().inFlightFrames, 0);
  f.advance(KEYFRAME_WAIT_REFRESH_MS);
  f.remote.checkStall({ expectFrame: true });
  assert.equal(f.refreshes(), 1);
  f.push(false, 2, 12_600);
  f.latest().output(2);
  f.paint();
  assert.deepEqual(f.painted, [2]);
  f.advance(5000);
  f.remote.checkStall({ expectFrame: true });
  assert.equal(f.refreshes(), 1);
});

test('an expired decode-only key cannot supply a reference for later deltas', t => {
  const f = fixture(t);
  f.push(true, 1, 10_200, 11_000);
  f.push(false, 2, 11_800);
  assert.equal(SlowDecoder.instances.length, 0);
  assert.equal(f.remote.getMetrics().waitingForKey, true);
  assert.equal(f.refreshes(), 1);
});

test('a recovery picture expiring before the paint tick cannot unlock input', t => {
  const f = fixture(t);
  f.push(true, 1, 11_050);
  const old = f.latest().output(1);
  f.advance(60);
  f.paint();
  assert.equal(old.closeCalls, 1);
  assert.deepEqual(f.outputs, []);
  assert.equal(f.remote.getMetrics().waitingForKey, true);
  f.push(true, 2, 11_800);
  f.latest().output(2);
  f.paint();
  assert.deepEqual(f.painted, [2]);
  assert.deepEqual(f.outputs, [1]);
});

test('after thirteen queued frames the newest keyframe replaces old work and pending paint', t => {
  const f = fixture(t);
  f.push(true); const old = f.latest();
  old.output(1); f.paint();
  assert.deepEqual(f.outputs, [1]);
  for (let index = 0; index <= MAX_DECODE_QUEUE_SIZE; index++) f.push(false);
  assert.equal(old.decodeQueueSize, MAX_DECODE_QUEUE_SIZE + 1);
  f.push(false); // Overload drops this dependent frame, without repeatedly restarting.
  assert.equal(f.remote.getMetrics().waitingForKey, true);
  assert.equal(SlowDecoder.instances.length, 1);
  const stale = old.output(2); // Its scheduled paint must also be discarded on recovery.
  f.push(true, 99);
  const fresh = f.latest();
  assert.notEqual(fresh, old);
  assert.equal(old.closeCalls, 1);
  assert.equal(stale.closeCalls, 1);
  assert.equal(f.frames.size, 0);
  assert.equal(fresh.decodeQueueSize, 1);
  assert.equal(f.remote.getMetrics().renderedCount, 1, 'recovery preserves cumulative statistics');
  fresh.output(99); f.paint();
  assert.deepEqual(f.painted, [1, 99]);
  assert.deepEqual(f.outputs, [1, 2]);
  assert.equal(f.remote.getMetrics().waitingForKey, false);
});

test('one hundred consecutive keyframes remain bounded and give the first output a chance', t => {
  const f = fixture(t);
  for (let index = 0; index < 100; index++) {
    f.push(true, index);
    assert.ok(f.latest().decodeQueueSize <= MAX_DECODE_QUEUE_SIZE + 1);
  }
  assert.equal(SlowDecoder.instances.length, 1, 'burst admission must not repeatedly abort codec startup');
  assert.ok(f.remote.getMetrics().droppedCount > 0);
  f.latest().output(0); f.paint();
  f.push(true, 100);
  assert.equal(SlowDecoder.instances.length, 2, 'a new key can replace the old work after first output');
  f.latest().output(100); f.paint();
  assert.deepEqual(f.painted, [0, 100]);
});

test('late output, errors and animation callbacks from the old generation cannot affect recovery', t => {
  const f = fixture(t);
  f.push(true); const old = f.latest();
  old.output(0); // A pending rAF belongs to the old generation.
  for (let index = 0; index <= MAX_DECODE_QUEUE_SIZE; index++) f.push(false);
  f.push(true, 42); const fresh = f.latest();
  fresh.output(42);
  const late = old.output(7);
  old.callbacks.error(new DOMException('late decoder failure'));
  for (const callback of f.cancelled) callback(0);
  assert.equal(late.closeCalls, 1);
  assert.equal(f.frames.size, 1, 'a cancelled old rAF must not consume the fresh pending frame');
  f.paint();
  assert.deepEqual(f.painted, [42]);
  assert.deepEqual(f.errors, []);
  assert.equal(fresh.state, 'configured');
});

test('closing releases decoder, pending frame and rAF and rejects all stale callbacks', t => {
  const f = fixture(t);
  f.push(true); const decoder = f.latest();
  const pending = decoder.output(1);
  f.remote.close();
  assert.equal(decoder.closeCalls, 1);
  assert.equal(pending.closeCalls, 1);
  assert.equal(f.frames.size, 0);
  const late = decoder.output(2);
  decoder.callbacks.error(new DOMException('late close error'));
  for (const callback of f.cancelled) callback(0);
  assert.equal(late.closeCalls, 1);
  assert.deepEqual(f.painted, []);
  assert.deepEqual(f.errors, []);
  assert.equal(f.remote.getMetrics().renderedCount, 0);
  assert.equal(f.remote.getMetrics().inFlightFrames, 0);
  assert.equal(f.remote.getMetrics().oldestFrameAgeMs, 0);
  assert.equal(f.remote.getMetrics().decodeLatencyMs, 0);
});

test('normally draining video keeps its decoder and does not lose the first keyframe', t => {
  const f = fixture(t);
  for (let index = 0; index < 50; index++) {
    f.push(index % 10 === 0, index);
    f.latest().output(index); f.paint();
  }
  assert.equal(SlowDecoder.instances.length, 1);
  assert.equal(f.latest().closeCalls, 0);
  assert.equal(f.remote.getMetrics().droppedCount, 0);
  assert.equal(f.remote.getMetrics().renderedCount, 50);
  assert.equal(f.refreshes(), 0);
});

test('codec-admitted frames stay bounded even when decodeQueueSize is always zero', t => {
  const f = fixture(t, true);
  f.push(true); const old = f.latest();
  old.output(0); f.paint();
  for (let index = 0; index < 90; index++) {
    f.advance(1000 / 30);
    f.push(false, index);
    assert.equal(f.latest().decodeQueueSize, 0);
    assert.ok(f.remote.getMetrics().inFlightFrames <= MAX_DECODE_QUEUE_SIZE + 1);
  }
  assert.equal(old.chunks.length, MAX_DECODE_QUEUE_SIZE + 1);
  assert.ok(f.remote.getMetrics().oldestFrameAgeMs > 2_900);
  assert.equal(f.remote.getMetrics().waitingForKey, true);
  assert.ok(f.refreshes() > 0);
  f.push(true, 99);
  assert.notEqual(f.latest(), old);
  assert.equal(old.closeCalls, 1);
  assert.equal(f.remote.getMetrics().inFlightFrames, 1);
  assert.equal(f.remote.getMetrics().oldestFrameAgeMs, 0);
  f.advance(25);
  f.latest().output(99); f.paint();
  assert.equal(f.remote.getMetrics().inFlightFrames, 0);
  assert.equal(f.remote.getMetrics().decodeLatencyMs, 25);
  assert.deepEqual(f.painted, [0, 99]);
});

test('age detects a stalled codec below the frame-count limit and requests a fresh key', t => {
  const f = fixture(t, true);
  f.push(true); const old = f.latest();
  old.output(0); f.paint();
  f.push(false);
  f.advance(KEYFRAME_WAIT_REFRESH_MS - 1);
  assert.equal(f.remote.getMetrics().oldestFrameAgeMs, KEYFRAME_WAIT_REFRESH_MS - 1);
  assert.equal(f.remote.getMetrics().inFlightFrames, 1);
  f.advance(1); f.push(false);
  assert.equal(f.remote.getMetrics().waitingForKey, true);
  assert.equal(f.remote.getMetrics().inFlightFrames, 1, 'stale work must stop further admission');
  assert.equal(f.refreshes(), 1);
  f.push(true, 77);
  assert.notEqual(f.latest(), old);
  f.latest().output(77); f.paint();
  assert.deepEqual(f.painted, [0, 77]);
});

test('a stalled mobile decoder drops late output while waiting for a replacement key', t => {
  const f = fixture(t, true, true);
  f.push(true, 1);
  const old = f.latest();
  old.output(1);
  f.advance(33);
  f.push(false, 2, 13_033);
  f.advance(KEYFRAME_WAIT_REFRESH_MS + 5);
  f.remote.checkStall();
  assert.equal(f.refreshes(), 1);
  f.advance(350);
  assert.equal(old.output(2).closeCalls, 1);
  assert.deepEqual(f.painted, [1]);
  assert.deepEqual(f.outputs, [1]);
  assert.equal(f.remote.getMetrics().inFlightFrames, 0);
  assert.equal(f.remote.getMetrics().droppedCount, 1);
  assert.equal(f.remote.getMetrics().waitingForKey, true);
  f.push(true, 3);
  assert.notEqual(f.latest(), old);
  f.latest().output(3);
  assert.deepEqual(f.painted, [1, 3]);
  assert.equal(f.remote.getMetrics().waitingForKey, false);
});

test('backlog recovery checks each frame at paint time and preserves a fresh queued update', t => {
  const f = fixture(t, true);
  f.push(true, 1);
  const decoder = f.latest();
  decoder.output(1); f.paint();
  f.push(false, 2);
  const pending = decoder.output(2);
  f.push(false, 3);
  f.advance(KEYFRAME_WAIT_REFRESH_MS - 30);
  f.push(false, 4);
  f.advance(30);
  f.push(false, 5); // An aged submission starts recovery before the pending rAF.
  assert.equal(f.refreshes(), 1);
  f.paint();
  assert.equal(pending.closeCalls, 1);
  assert.deepEqual(f.painted, [1]);
  decoder.output(3); f.paint();
  decoder.output(4); f.paint();
  assert.deepEqual(f.painted, [1, 4]);
  assert.equal(f.remote.getMetrics().waitingForKey, true);
});

test('recovery allows the first picture of each generation and fresh output from a burst', t => {
  const f = fixture(t, true);
  f.push(true, 1);
  f.advance(KEYFRAME_WAIT_REFRESH_MS);
  f.remote.checkStall();
  f.latest().output(1); f.paint();
  f.push(true, 2);
  f.advance(KEYFRAME_WAIT_REFRESH_MS);
  f.remote.checkStall();
  f.latest().output(2); f.paint();
  f.push(true, 3);
  f.latest().output(3); f.paint();
  for (let i = 0; i <= MAX_DECODE_QUEUE_SIZE; i++) f.push(false, i + 4);
  f.remote.checkStall();
  assert.equal(f.remote.getMetrics().waitingForKey, true);
  f.latest().output(4); f.paint();
  assert.deepEqual(f.painted, [1, 2, 3, 4]);
});

test('polling recovers the last static-screen frame without another push or a reset loop', t => {
  const f = fixture(t, true);
  f.push(true); const decoder = f.latest();
  f.advance(KEYFRAME_WAIT_REFRESH_MS - 1); f.remote.checkStall();
  assert.equal(f.refreshes(), 0);
  f.advance(1); f.remote.checkStall();
  assert.equal(f.refreshes(), 1);
  assert.equal(f.remote.getMetrics().waitingForKey, true);
  for (let index = 0; index < 7; index++) {
    f.advance(250); f.remote.checkStall();
  }
  assert.equal(f.refreshes(), 1, 'polling shares the keyframe request cooldown');
  assert.equal(decoder.closeCalls, 0, 'polling must preserve the current codec first-output opportunity');
  f.advance(250); f.remote.checkStall();
  assert.equal(f.refreshes(), 2);
  f.push(true, 88);
  f.latest().output(88); f.paint();
  assert.deepEqual(f.painted, [88]);
  f.advance(10_000); f.remote.checkStall();
  assert.equal(f.refreshes(), 2, 'a completed static frame does not cause refresh loops');
  f.remote.close(); f.remote.checkStall();
  assert.equal(f.refreshes(), 2);
});

test('a codec taking 700ms for first output is not starved by frequent keyframes', t => {
  const f = fixture(t, true);
  f.push(true, 0); const first = f.latest();
  for (let index = 1; index <= 21; index++) {
    f.advance(1000 / 30); f.push(true, index);
  }
  assert.equal(SlowDecoder.instances.length, 1);
  assert.equal(first.closeCalls, 0);
  assert.equal(first.chunks.length, MAX_DECODE_QUEUE_SIZE + 1);
  first.output(0); f.paint();
  assert.deepEqual(f.painted, [0]);
  assert.ok(Math.abs(f.remote.getMetrics().decodeLatencyMs - 700) < 0.001);
  f.push(true, 22);
  f.latest().output(22); f.paint();
  assert.deepEqual(f.painted, [0, 22]);
});

test('a first-output stall can recover after the startup grace without looping on every key', t => {
  const f = fixture(t, true);
  f.push(true); const old = f.latest();
  for (let index = 0; index < 100; index++) f.push(true);
  f.advance(REFRESH_COOLDOWN_MS - 1); f.push(true);
  assert.equal(f.latest(), old);
  f.advance(1); f.push(true, 42);
  assert.notEqual(f.latest(), old);
  assert.equal(SlowDecoder.instances.length, 2);
  for (let index = 0; index < 100; index++) f.push(true);
  assert.equal(SlowDecoder.instances.length, 2);
  f.latest().output(42); f.paint();
  assert.deepEqual(f.painted, [42]);
});

test('newer output retires non-displayed inputs and late output cannot move the picture backwards', t => {
  const f = fixture(t, true);
  f.push(true); f.advance(5); f.push(false); f.advance(5); f.push(false);
  const decoder = f.latest();
  const timestamps = decoder.chunks.map(chunk => chunk.timestamp);
  f.advance(10);
  decoder.outputTimestamp(3, timestamps[2]); f.paint();
  assert.equal(f.remote.getMetrics().inFlightFrames, 0);
  assert.equal(f.remote.getMetrics().oldestFrameAgeMs, 0);
  assert.equal(f.remote.getMetrics().decodeLatencyMs, 10);
  const late = decoder.outputTimestamp(1, timestamps[0]);
  f.paint();
  assert.equal(late.closeCalls, 1);
  assert.deepEqual(f.painted, [3]);
});

test('checkStall retries with bounded backoff when no frames arrive or gateway is recovering', t => {
  const f = fixture(t, true);
  f.remote.checkStall({ expectFrame: true });
  assert.equal(f.refreshes(), 0);
  f.advance(KEYFRAME_WAIT_REFRESH_MS);
  f.remote.checkStall({ expectFrame: true });
  assert.equal(f.refreshes(), 1);
  for (const waitMs of [2000, 4000, 8000, 16000]) {
    f.advance(waitMs - 1);
    f.remote.checkStall({ expectFrame: true });
    f.advance(1);
    f.remote.checkStall({ expectFrame: true });
  }
  assert.equal(f.refreshes(), 5);
  f.advance(60_000);
  f.remote.checkStall({ expectFrame: true });
  assert.equal(f.refreshes(), 5, 'bounded retries stop after 5 attempts');

  // Rendering a frame clears the counter; mid-session gateway recovery re-arms it.
  f.push(true, 1);
  f.latest().output(1);
  f.paint();
  f.remote.checkStall({ expectFrame: true, recovering: false });
  assert.equal(f.refreshes(), 5);
  f.remote.checkStall({ expectFrame: true, recovering: true });
  f.advance(KEYFRAME_WAIT_REFRESH_MS);
  f.remote.checkStall({ expectFrame: true, recovering: true });
  assert.equal(f.refreshes(), 6);
});

test('transport recovery suspends local retries without spending the decoder budget', t => {
  const f = fixture(t);
  let prePacketRequests = 0;
  const initial = new OffscreenRemoteDecoder({
    onOutput() {}, onError: assert.fail, onNeedRefresh() { prePacketRequests++; },
  });
  t.after(() => initial.dispose());
  for (let i = 0; i < 240; i++) {
    const options = { expectFrame: true, recovering: true, deferRefresh: true };
    f.remote.checkStall(options);
    initial.checkStall(options);
    f.push(false);
    f.advance(250);
  }
  assert.equal(f.refreshes(), 0);
  assert.equal(prePacketRequests, 0);
  f.remote.checkStall({ expectFrame: true });
  initial.checkStall({ expectFrame: true });
  assert.equal(f.refreshes(), 1);
  assert.equal(prePacketRequests, 1);
});

test('the pre-packet watchdog hands its retry budget to the first decoder and resets on reconnect', t => {
  const f = fixture(t);
  let requests = 0;
  const remote = new OffscreenRemoteDecoder({
    onOutput() {}, onError: assert.fail, onNeedRefresh: () => { requests++; },
  }, { disableWorker: true });
  t.after(() => remote.dispose());
  const poll = () => remote.checkStall({ expectFrame: true });
  poll();
  f.advance(KEYFRAME_WAIT_REFRESH_MS);
  poll();
  assert.equal(requests, 1);
  assert.equal(SlowDecoder.instances.length, 0);
  const packet: VideoPacket = {
    codec: 1, codecName: 'vp8', key: false, display: 0, width: 640, height: 480,
    pts: 0, gatewayUnixMs: 0, data: Uint8Array.of(1),
  };
  const canvas = { dataset: {} } as HTMLCanvasElement;
  for (let i = 0; i < 240; i++) {
    f.advance(250);
    remote.push(packet, canvas);
    poll();
  }
  assert.equal(requests, 5);
  remote.close(true);
  poll();
  f.advance(KEYFRAME_WAIT_REFRESH_MS);
  poll();
  assert.equal(requests, 6);
});

test('a single delta, stuck codec and repeated codec errors each stop at five automatic requests', t => {
  const f = fixture(t, true);
  for (const mode of ['delta', 'stalled', 'error']) {
    f.remote.close();
    const before = f.refreshes();
    f.push(mode !== 'delta');
    for (let i = 0; i < 240; i++) {
      f.advance(250);
      if (mode === 'error') {
        f.latest().callbacks.error(new DOMException('codec failed'));
        f.push(true);
      }
      f.remote.checkStall({ expectFrame: true, recovering: i % 2 === 0 });
    }
    assert.equal(f.refreshes() - before, 5, mode);
  }
});

test('silent hardware decoder stall downgrades prefer-hardware to no-preference on recovery', t => {
  const f = fixture(t, true);
  applyResolvedHardwarePrefs({ vp8: 'prefer-hardware' });
  t.after(() => applyResolvedHardwarePrefs({ vp8: 'no-preference' }));
  f.push(true, 1);
  for (let index = 0; index < 10; index++) f.push(false, index + 2);
  assert.equal(getResolvedHardwarePrefs().vp8, 'prefer-hardware');
  f.advance(REFRESH_COOLDOWN_MS);
  f.push(true, 42);
  assert.equal(getResolvedHardwarePrefs().vp8, 'no-preference');
});

test('persistent render failure notifies onSurfaceLost after grace period', t => {
  SlowDecoder.instances = [];
  SlowDecoder.acceptsImmediately = true;
  let nowMs = 500;
  let surfaceLostCount = 0;
  const frames = new Map<number, FrameRequestCallback>();
  let sequence = 0;
  const globals = {
    performance: { now: () => nowMs },
    VideoDecoder: SlowDecoder,
    EncodedVideoChunk: class { constructor(options: EncodedVideoChunkInit) { Object.assign(this, options); } },
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++sequence, callback); return sequence; },
    cancelAnimationFrame: (id: number) => { frames.delete(id); },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => { if (original) Object.defineProperty(globalThis, name, original); else Reflect.deleteProperty(globalThis, name); });
  }
  const deadCanvas = { width: 640, height: 480, getContext: () => null } as unknown as HTMLCanvasElement;
  const remote = new RemoteDecoder({
    onOutput() {},
    onError() {},
    onNeedRefresh() {},
    onSurfaceLost: () => { surfaceLostCount++; },
  });
  t.after(() => remote.close());
  remote.push({
    codec: 1, codecName: 'vp8', key: true, display: 0, width: 640, height: 480,
    pts: 0, gatewayUnixMs: 0, data: Uint8Array.of(1),
  } satisfies VideoPacket, deadCanvas);
  SlowDecoder.instances[0].output(1);
  for (const cb of [...frames.values()]) cb(0);
  assert.equal(surfaceLostCount, 1);

  // Also verify initial refresh is not suppressed when performance.now() < REFRESH_COOLDOWN_MS.
  let earlyRefreshes = 0;
  const early = new RemoteDecoder({
    onOutput() {}, onError() {}, onNeedRefresh: () => { earlyRefreshes++; },
  });
  t.after(() => early.close());
  early.push({
    codec: 1, codecName: 'vp8', key: false, display: 0, width: 640, height: 480,
    pts: 0, gatewayUnixMs: 0, data: Uint8Array.of(1),
  } satisfies VideoPacket, deadCanvas);
  nowMs += SURFACE_LOST_GRACE_MS;
  early.checkStall();
  assert.equal(earlyRefreshes, 1);
});

test('a packet expiring in transit to the decoder never enters WebCodecs', t => {
  const f = fixture(t);
  f.push(true, 1, 11000);
  assert.equal(SlowDecoder.instances.length, 0);
  assert.equal(f.remote.getMetrics().droppedCount, 1);
  assert.equal(f.refreshes(), 1);
});
