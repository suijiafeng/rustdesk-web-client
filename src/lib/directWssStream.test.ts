import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { sendFileCommand } from '../../shared/fileSession.ts';
import { FILE_BLOCK_BYTES } from '../../shared/fileTransfer.ts';
import { MAX_SEND_QUEUE_BYTES } from '../../shared/framing.ts';
import { decodeMessage } from '../../shared/protos.ts';
import { StreamCipher } from '../../shared/streamCipher.ts';
import { WsEncryptedStream } from './directWss/stream.ts';

const high = 1024 * 1024;
const low = 256 * 1024;

function fixture(t: TestContext, bufferedAmount: number) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const sent: Uint8Array[] = [];
  const ws = {
    readyState: WebSocket.OPEN as number,
    bufferedAmount,
    send(bytes: Uint8Array) {
      sent.push(bytes);
      this.bufferedAmount += bytes.length;
    },
    close() { this.readyState = WebSocket.CLOSED; },
  };
  const stream = new WsEncryptedStream(ws as unknown as WebSocket);
  t.after(() => stream.close());
  return { ws, stream, sent };
}

function enableEncryption(stream: WsEncryptedStream) {
  const key = new Uint8Array(32).fill(7);
  const transcript = { initiatorPk: new Uint8Array(32), responderPk: new Uint8Array(32).fill(1), advertised: 1, picked: 1 };
  stream.setNegotiatedKey(key, true, transcript);
  return StreamCipher.fromNegotiated(key, false, transcript);
}

test('WSS waits for the low watermark and preserves concurrent encrypted send order', async t => {
  const { ws, stream, sent } = fixture(t, high);
  const peer = enableEncryption(stream);
  await stream.sendRaw(Uint8Array.of(1));
  assert.ok(ws.bufferedAmount > high);
  const pending = Promise.all([2, 3, 4].map(n => stream.sendRaw(Uint8Array.of(n))));
  await flush();
  assert.equal(sent.length, 1);
  ws.bufferedAmount = low + 1;
  t.mock.timers.tick(500);
  await flush();
  assert.equal(sent.length, 1);
  ws.bufferedAmount = low;
  t.mock.timers.tick(500);
  await pending;
  assert.deepEqual(sent.map(bytes => [...peer.open(bytes)]), [[1], [2], [3], [4]]);
});

test('WSS counts encryption overhead toward the hard limit for pending messages', async t => {
  const { ws, stream, sent } = fixture(t, high + 1);
  enableEncryption(stream);
  const first = stream.sendRaw(Uint8Array.of(1));
  const second = stream.sendRaw(new Uint8Array(MAX_SEND_QUEUE_BYTES - 1));
  await Promise.all([first, second].map(send => assert.rejects(send, /queue is full/)));
  assert.equal(ws.readyState, WebSocket.CLOSED);
  assert.equal(sent.length, 0);
});

test('WSS allows a slow drain beyond five seconds while the send buffer keeps shrinking', async t => {
  const { ws, stream, sent } = fixture(t, MAX_SEND_QUEUE_BYTES - 1);
  const pending = stream.sendRaw(Uint8Array.of(1, 2));
  await flush();
  t.mock.timers.tick(4_800);
  ws.bufferedAmount = high;
  t.mock.timers.tick(200);
  await flush();
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(sent.length, 0);
  ws.bufferedAmount = low;
  t.mock.timers.tick(2_000);
  await pending;
  assert.equal(sent.length, 1);
});

test('WSS fails a stalled send and its queued successor after five seconds without progress', async t => {
  const { ws, stream, sent } = fixture(t, high + 1);
  const results = [1, 2].map(n => assert.rejects(stream.sendRaw(Uint8Array.of(n)), /timed out/));
  await flush();
  t.mock.timers.tick(4_999);
  assert.equal(ws.readyState, WebSocket.OPEN);
  t.mock.timers.tick(1);
  await Promise.all(results);
  assert.equal(ws.readyState, WebSocket.CLOSED);
  assert.equal(sent.length, 0);
});

test('WSS closing during a blocked upload rejects the block without acknowledging it', async t => {
  const { ws, stream, sent } = fixture(t, high + 1);
  const replies: unknown[] = [];
  const block = sendFileCommand({ stream, fileTransferSession: true },
    { type: 'fileCommand', action: 'block', id: 1, offset: 0, data: 'AQ==' }, event => replies.push(event));
  await flush();
  stream.close();
  await assert.rejects(block, /closed/);
  ws.bufferedAmount = 0;
  t.mock.timers.tick(10_000);
  assert.equal(sent.length, 0);
  assert.deepEqual(replies, []);
});

test('WSS uploads more than the queue limit and acknowledges each block only after WebSocket.send', async t => {
  const { ws, stream, sent } = fixture(t, 0);
  const offsets: number[] = [];
  for (let i = 0; i < 40; i++) {
    const data = Buffer.alloc(FILE_BLOCK_BYTES, i);
    const blocked = ws.bufferedAmount > high;
    const block = sendFileCommand({ stream, fileTransferSession: true }, {
      type: 'fileCommand', action: 'block', id: 1, offset: i * FILE_BLOCK_BYTES, data: data.toString('base64'),
    }, event => {
      assert.equal(event.action, 'ack');
      assert.equal(sent.length, i + 1);
      offsets.push(event.offset);
    });
    if (blocked) {
      await flush();
      assert.equal(sent.length, i);
      assert.equal(offsets.length, i);
      ws.bufferedAmount = low;
      t.mock.timers.tick(500);
    }
    await block;
    assert.equal(offsets[i], (i + 1) * FILE_BLOCK_BYTES);
    assert.deepEqual(Buffer.from(decodeMessage(sent[i]).file_response!.block!.data!), data);
  }
  assert.equal(ws.readyState, WebSocket.OPEN);
});
