// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GatewayMediaFramer,
  GatewayMediaReassembler,
  MEDIA_CHUNK_PAYLOAD_BYTES,
} from '../shared/gatewayMedia.ts';

function pattern(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) & 0xff;
  return out;
}

test('GatewayMediaFramer and Reassembler round-trip single and multi-chunk frames', () => {
  const framer = new GatewayMediaFramer();
  const reassembler = new GatewayMediaReassembler();

  // Multi-chunk keyframe (~35 KiB -> 3 chunks)
  const keyFrame = pattern(MEDIA_CHUNK_PAYLOAD_BYTES * 2 + 512, 7);
  const keyChunks = framer.fragmentVideo(keyFrame, true);
  assert.equal(keyChunks.length, 3);

  assert.deepEqual(reassembler.push(keyChunks[0]), []);
  assert.deepEqual(reassembler.push(keyChunks[1]), []);
  const [assembledKey] = reassembler.push(keyChunks[2]);
  assert.ok(assembledKey);
  assert.equal(assembledKey.isKey, true);
  assert.equal(assembledKey.gapDetected, false);
  assert.deepEqual(assembledKey.frame, keyFrame);

  // Single-chunk delta frame
  const deltaFrame = pattern(1200, 19);
  const deltaChunks = framer.fragmentVideo(deltaFrame, false);
  assert.equal(deltaChunks.length, 1);

  const [assembledDelta] = reassembler.push(deltaChunks[0]);
  assert.ok(assembledDelta);
  assert.equal(assembledDelta.isKey, false);
  assert.equal(assembledDelta.gapDetected, false);
  assert.deepEqual(assembledDelta.frame, deltaFrame);
});

test('reassembly snapshots borrowed views and keeps unrelated pooled bytes out of the frame', () => {
  const original = pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 4, 17);
  const [first, last] = new GatewayMediaFramer().fragmentVideo(original, true);
  const pool = Buffer.alloc(first.length + 16);
  const view = pool.subarray(8, 8 + first.length);
  view.set(first);
  const receiver = new GatewayMediaReassembler();
  receiver.push(view);
  pool.fill(0);
  assert.deepEqual(receiver.push(last)[0].frame, original);
});

test('GatewayMediaReassembler buffers early next-epoch deltas until their keyframe lands and drops stale-epoch deltas', () => {
  const framer = new GatewayMediaFramer();
  const reassembler = new GatewayMediaReassembler();

  const key1Payload = pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 100, 1);
  const delta1Payload = pattern(500, 2);
  const key2Payload = pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 200, 3);
  const delta2Payload = pattern(500, 4);

  const key1 = framer.fragmentVideo(key1Payload, true);
  const delta1 = framer.fragmentVideo(delta1Payload, false);
  const key2 = framer.fragmentVideo(key2Payload, true);
  const delta2 = framer.fragmentVideo(delta2Payload, false);

  // Cross-channel race: delta1 arrives on video-delta before key1 finishes on video-key.
  assert.deepEqual(reassembler.push(key1[0]), []);
  assert.deepEqual(reassembler.push(delta1[0]), []);
  const firstBatch = reassembler.push(key1[1]);
  assert.equal(firstBatch.length, 2);
  assert.equal(firstBatch[0].isKey, true);
  assert.deepEqual(firstBatch[0].frame, key1Payload);
  assert.equal(firstBatch[1].isKey, false);
  assert.equal(firstBatch[1].gapDetected, false);
  assert.deepEqual(firstBatch[1].frame, delta1Payload);

  // Next GOP: delta2 arrives before key2 finishes, then drains cleanly in order with key2.
  assert.deepEqual(reassembler.push(delta2[0]), []);
  assert.deepEqual(reassembler.push(key2[0]), []);
  const secondBatch = reassembler.push(key2[1]);
  assert.equal(secondBatch.length, 2);
  assert.equal(secondBatch[0].isKey, true);
  assert.deepEqual(secondBatch[0].frame, key2Payload);
  assert.equal(secondBatch[1].isKey, false);
  assert.equal(secondBatch[1].gapDetected, false);
  assert.deepEqual(secondBatch[1].frame, delta2Payload);

  // Late delta from stale epoch 1 is dropped.
  assert.deepEqual(reassembler.push(delta1[0]), []);
  assert.equal(reassembler.droppedStaleChunks, 1);
});

test('a new reliable key replaces unfinished older fragments and reset releases all retained data', () => {
  const framer = new GatewayMediaFramer();
  const receiver = new GatewayMediaReassembler();
  const old = framer.fragmentVideo(pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 2, 1), true);
  const current = pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 20, 2);
  const next = framer.fragmentVideo(current, true);
  receiver.push(old[0]);
  receiver.push(next[0]);
  assert.equal(receiver.droppedIncompleteFrames, 1);
  assert.deepEqual(receiver.push(old[1]), []);
  assert.deepEqual(receiver.push(next[1])[0].frame, current);
  assert.equal(receiver.hasPendingKey, false);
  receiver.push(framer.fragmentVideo(current, true)[0]);
  receiver.reset();
  assert.equal(receiver.hasPendingKey, false);
  assert.equal(receiver.missingVideo, false);
  assert.deepEqual(receiver.push(old[0]), []);
  assert.ok(receiver.push(old[1])[0].isKey);
});

test('GatewayMediaReassembler detects missing delta gaps and waits for next keyframe', () => {
  const framer = new GatewayMediaFramer();
  const reassembler = new GatewayMediaReassembler();

  const key1 = framer.fragmentVideo(pattern(400, 10), true);
  const delta1 = framer.fragmentVideo(pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 100, 11), false);
  const delta2 = framer.fragmentVideo(pattern(400, 12), false);
  const delta3 = framer.fragmentVideo(pattern(400, 13), false);
  const key2 = framer.fragmentVideo(pattern(400, 14), true);

  assert.equal(reassembler.push(key1[0])[0]?.isKey, true);

  // Only part 0 of delta1 arrives; part 1 is lost on the partial-reliable channel.
  assert.deepEqual(reassembler.push(delta1[0]), []);

  // delta2 arrives -> gap detected, incomplete delta1 is pruned.
  const [outDelta2] = reassembler.push(delta2[0]);
  assert.ok(outDelta2);
  assert.equal(outDelta2.gapDetected, true);
  assert.equal(reassembler.droppedIncompleteFrames, 1);

  // Subsequent delta3 in the broken GOP is dropped until key2 arrives.
  assert.deepEqual(reassembler.push(delta3[0]), []);

  // Keyframe 2 cleanly resumes the stream.
  const [outKey2] = reassembler.push(key2[0]);
  assert.ok(outKey2?.isKey);
  assert.equal(outKey2.gapDetected, false);
});

test('GatewayMediaReassembler buffers early deltas for a replacement pending key jumping multiple epochs', () => {
  // Startup jump: key1 is replaced by key2 before completing; delta2 arrives before key2 finishes.
  const startupFramer = new GatewayMediaFramer();
  const startupReceiver = new GatewayMediaReassembler();
  const key1 = startupFramer.fragmentVideo(pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 10, 1), true);
  startupFramer.fragmentVideo(pattern(200, 2), false); // epoch 1 delta (skipped)
  const key2Payload = pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 20, 3);
  const delta2Payload = pattern(200, 4);
  const key2 = startupFramer.fragmentVideo(key2Payload, true);
  const delta2 = startupFramer.fragmentVideo(delta2Payload, false);

  assert.deepEqual(startupReceiver.push(key1[0]), []);
  assert.deepEqual(startupReceiver.push(key2[0]), []);
  assert.deepEqual(startupReceiver.push(delta2[0]), []);
  const startupBatch = startupReceiver.push(key2[1]);
  assert.equal(startupBatch.length, 2);
  assert.deepEqual(startupBatch[0].frame, key2Payload);
  assert.deepEqual(startupBatch[1].frame, delta2Payload);
  assert.equal(startupBatch[1].gapDetected, false);

  // Mid-session jump: activeEpoch is 1, key2 is replaced by key3; delta3 arrives before key3 finishes.
  const midFramer = new GatewayMediaFramer();
  const midReceiver = new GatewayMediaReassembler();
  assert.equal(midReceiver.push(midFramer.fragmentVideo(pattern(200, 10), true)[0])[0]?.isKey, true);
  const midKey2 = midFramer.fragmentVideo(pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 10, 11), true);
  midFramer.fragmentVideo(pattern(200, 12), false);
  const midKey3Payload = pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 20, 13);
  const midDelta3Payload = pattern(200, 14);
  const midKey3 = midFramer.fragmentVideo(midKey3Payload, true);
  const midDelta3 = midFramer.fragmentVideo(midDelta3Payload, false);

  assert.deepEqual(midReceiver.push(midKey2[0]), []);
  assert.deepEqual(midReceiver.push(midKey3[0]), []);
  assert.deepEqual(midReceiver.push(midDelta3[0]), []);
  const midBatch = midReceiver.push(midKey3[1]);
  assert.equal(midBatch.length, 2);
  assert.deepEqual(midBatch[0].frame, midKey3Payload);
  assert.deepEqual(midBatch[1].frame, midDelta3Payload);
  assert.equal(midBatch[1].gapDetected, false);
});

test('GatewayMediaReassembler ignores superseded epoch deltas instead of clearing newer early delta buckets', () => {
  const framer = new GatewayMediaFramer();
  const receiver = new GatewayMediaReassembler();
  assert.equal(receiver.push(framer.fragmentVideo(pattern(200, 1), true)[0])[0]?.isKey, true); // epoch 1
  const key2 = framer.fragmentVideo(pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 10, 2), true); // epoch 2
  const staleDelta2 = framer.fragmentVideo(pattern(200, 3), false); // epoch 2
  const key3Payload = pattern(MEDIA_CHUNK_PAYLOAD_BYTES + 20, 4);
  const delta3Payload = pattern(200, 5);
  const key3 = framer.fragmentVideo(key3Payload, true); // epoch 3
  const delta3 = framer.fragmentVideo(delta3Payload, false); // epoch 3

  assert.deepEqual(receiver.push(key2[0]), []);
  assert.deepEqual(receiver.push(key3[0]), []);
  assert.deepEqual(receiver.push(delta3[0]), []);
  // Late delta from superseded epoch 2 must not clear epoch 3's buffered early delta.
  assert.deepEqual(receiver.push(staleDelta2[0]), []);
  const batch = receiver.push(key3[1]);
  assert.equal(batch.length, 2);
  assert.deepEqual(batch[0].frame, key3Payload);
  assert.deepEqual(batch[1].frame, delta3Payload);
  assert.equal(batch[1].gapDetected, false);
});
