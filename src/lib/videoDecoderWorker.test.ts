import assert from 'node:assert/strict';
import test from 'node:test';
import { VIDEO_QUEUE_LIMIT_BYTES } from '../../shared/videoBuffer.ts';
import { MAX_DECODE_QUEUE_SIZE } from './decoder.ts';
import type { WorkerInMessage, WorkerReply } from './videoDecoderWorker.ts';
import { OffscreenRemoteDecoder } from './workerDecoder.ts';

test('a responsive video worker returns port credit before the first paint or stall poll', async t => {
  // Run both ends of the actual message protocol. WebCodecs accepts chunks
  // immediately, but no decoded frame is available to acknowledge them yet.
  const incoming: WorkerInMessage[] = [];
  const replies: WorkerReply[] = [];
  const decoded: number[] = [];
  let receive!: (event: { data: WorkerInMessage }) => void;
  let answer!: (data: WorkerReply) => void;
  const globals = {
    self: {
      addEventListener(_type: string, fn: typeof receive) { receive = fn; },
      postMessage(reply: WorkerReply) { replies.push(reply); },
    },
    Worker: class {
      onmessage!: (event: { data: WorkerReply }) => void;
      constructor() { answer = data => this.onmessage({ data }); }
      postMessage(msg: WorkerInMessage) { incoming.push(msg); }
      terminate() {}
    },
    OffscreenCanvas: class { getContext() { return {}; } },
    VideoDecoder: class {
      state: CodecState = 'unconfigured';
      decodeQueueSize = 0;
      configure() { this.state = 'configured'; }
      decode(chunk: { data: Uint8Array }) { decoded.push(chunk.data[0]); }
      close() { this.state = 'closed'; }
    },
    EncodedVideoChunk: class { constructor(chunk: EncodedVideoChunkInit) { Object.assign(this, chunk); } },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  await import('./videoDecoderWorker.ts');
  const canvas = { dataset: {}, transferControlToOffscreen: () => new globals.OffscreenCanvas() } as unknown as HTMLCanvasElement;
  const dec = new OffscreenRemoteDecoder({ onOutput: () => assert.fail('unexpected paint'), onError: assert.fail, onNeedRefresh: assert.fail },
    { preferWebGL: false, lowLatency: true });
  t.after(() => dec.dispose());
  const push = (id: number, key = false, bytes = 1024) => {
    const data = new Uint8Array(bytes);
    data[0] = id;
    dec.push({ codec: 1, codecName: 'vp8', width: 640, height: 480, display: 0,
      key, pts: id, data, gatewayUnixMs: 0 }, canvas);
  };
  const drain = () => { while (incoming.length) receive({ data: incoming.shift()! }); };

  for (let id = 1; id <= MAX_DECODE_QUEUE_SIZE; id++) push(id, id === 1);
  drain();
  assert.equal(decoded.length, MAX_DECODE_QUEUE_SIZE - 1, 'last slot stays local until receipt');
  assert.equal(replies.length, 1, 'one cumulative receipt should unblock the port');
  answer(replies.shift()!);
  push(MAX_DECODE_QUEUE_SIZE + 1);
  drain();
  assert.deepEqual(decoded, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(dec.getMetrics().inFlightFrames, decoded.length, 'native decode work remains visible');
  assert.equal(dec.getMetrics().droppedCount, 0);

  dec.close(true);
  drain();
  while (replies.length) answer(replies.shift()!);
  push(8, true, VIDEO_QUEUE_LIMIT_BYTES + 1);
  push(9);
  await Promise.resolve();
  drain();
  assert.equal(decoded.at(-1), 8, 'the oversized key consumes the byte budget');
  assert.equal(replies.length, 1, 'a large key needs credit even with only one pending frame');
  assert.equal(replies[0].generation, 1);
  assert.equal(replies[0].received, 1);
  dec.checkStall();
  answer(replies.shift()!);
  dec.checkStall();
  assert.equal(incoming.filter(msg => msg.type === 'checkStall').length, 1, 'a receipt cannot acknowledge a later poll');
  drain();
  assert.equal(decoded.at(-1), 9, 'release its dependent delta without polling');
  assert.deepEqual(replies.map(reply => reply.type), ['metrics'], 'only the poll needs a reply');
});
