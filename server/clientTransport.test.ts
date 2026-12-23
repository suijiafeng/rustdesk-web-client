// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
import test from 'node:test';
import type { WebSocket } from 'ws';
import { createWebSocketTransport, type GatewayMediaChannel } from './clientTransport.ts';
import { AUDIO_QUEUE_LIMIT_BYTES } from './videoBuffer.ts';

function fakeWs(initialBuffered = 0) {
  const sentText: string[] = [];
  const sentBinary: Uint8Array[] = [];
  let closedCode: number | undefined;
  const ws = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: initialBuffered,
    send(data: string | Uint8Array, optionsOrCb?: unknown) {
      if (typeof data === 'string') {
        sentText.push(data);
        if (typeof optionsOrCb === 'function') (optionsOrCb as (err?: Error) => void)();
      } else {
        sentBinary.push(data);
      }
    },
    close(code?: number) {
      closedCode = code;
      ws.readyState = 3;
    },
  };
  return { ws: ws as unknown as WebSocket, raw: ws, sentText, sentBinary, getClosedCode: () => closedCode };
}

test('createWebSocketTransport routes control, video, and audio over WS by default', async () => {
  const { ws, raw, sentText, sentBinary, getClosedCode } = fakeWs(4096);
  const transport = createWebSocketTransport(ws);

  assert.equal(transport.mediaKind, 'ws');
  assert.equal(transport.getVideoQueuedBytes(), 4096);
  assert.equal(transport.getAudioQueuedBytes(), 4096);

  transport.sendControl({ type: 'status', state: 'live' });
  await transport.sendControlReliable({ type: 'file', action: 'block' });
  transport.sendVideo(Uint8Array.from([1, 2, 3]), true);
  transport.sendAudio(Uint8Array.from([4, 5]));

  assert.equal(sentText.length, 2);
  assert.deepEqual(JSON.parse(sentText[0]), { type: 'status', state: 'live' });
  assert.deepEqual(JSON.parse(sentText[1]), { type: 'file', action: 'block' });
  assert.equal(sentBinary.length, 2);
  assert.deepEqual(sentBinary[0], Uint8Array.from([1, 2, 3]));
  assert.deepEqual(sentBinary[1], Uint8Array.from([4, 5]));

  raw.bufferedAmount = 8192;
  assert.equal(transport.getVideoQueuedBytes(), 8192);
  assert.equal(transport.getAudioQueuedBytes(), 8192);

  transport.close(1000);
  assert.equal(getClosedCode(), 1000);
});

test('createWebSocketTransport hot-attaches media channel and falls back to WS without closing anchor', () => {
  const { ws, raw, sentText, sentBinary } = fakeWs(128);
  const changes: { kind: string; reason?: string }[] = [];
  const transport = createWebSocketTransport(ws, {
    onMediaChange: change => changes.push(change),
  });

  const mediaVideo: Array<{ frame: Uint8Array; isKey: boolean }> = [];
  const mediaAudio: Uint8Array[] = [];
  let mediaClosed = 0;
  let shouldThrow = false;

  let audioOpen = true;
  const media: GatewayMediaChannel = {
    kind: 'webrtc',
    sendVideo(frame, isKey) {
      if (shouldThrow) throw new Error('UDP channel closed');
      mediaVideo.push({ frame, isKey });
    },
    sendAudio(frame) {
      if (shouldThrow) throw new Error('UDP channel closed');
      if (!audioOpen) return false;
      mediaAudio.push(frame);
      return true;
    },
    getVideoQueuedBytes: () => 2048,
    getAudioQueuedBytes: () => audioOpen ? 64 : undefined,
    close: () => { mediaClosed++; },
  };

  transport.attachMedia(media);
  transport.attachMedia(media);
  assert.deepEqual(changes, [{ kind: 'webrtc' }]);
  assert.equal(transport.mediaKind, 'webrtc');
  assert.equal(transport.getVideoQueuedBytes(), 2048);
  assert.equal(transport.getAudioQueuedBytes(), 64);
  assert.equal(transport.getAudioQueuedBytes(false), 128);

  // Control stays on WS anchor while media routes through the attached channel.
  transport.sendControl({ type: 'pong', seq: 1 });
  transport.sendVideo(Uint8Array.from([10]), true);
  transport.sendVideo(Uint8Array.from([11]), false);
  transport.sendAudio(Uint8Array.from([20]));

  assert.equal(sentText.length, 1);
  assert.equal(sentBinary.length, 0);
  assert.deepEqual(mediaVideo, [
    { frame: Uint8Array.from([10]), isKey: true },
    { frame: Uint8Array.from([11]), isKey: false },
  ]);
  assert.deepEqual(mediaAudio, [Uint8Array.from([20])]);

  // If the audio channel is not open yet, audio falls back to WS without detaching video.
  audioOpen = false;
  assert.equal(transport.getAudioQueuedBytes(), 128);
  transport.sendAudio(Uint8Array.from([21]));
  assert.equal(transport.mediaKind, 'webrtc');
  assert.equal(sentBinary.length, 1);
  assert.deepEqual(sentBinary[0], Uint8Array.from([21]));
  raw.bufferedAmount = AUDIO_QUEUE_LIMIT_BYTES;
  assert.equal(transport.getAudioQueuedBytes(), AUDIO_QUEUE_LIMIT_BYTES);
  transport.sendAudio(Uint8Array.of(22));
  assert.equal(sentBinary.length, 1, 'recheck WS pressure on per-packet fallback');
  raw.bufferedAmount = 128;

  // A failed RTC delta cannot be replayed against the WS queue.
  shouldThrow = true;
  transport.sendVideo(Uint8Array.from([12]), false);

  assert.equal(transport.mediaKind, 'ws');
  assert.equal(mediaClosed, 1);
  assert.deepEqual(changes, [{ kind: 'webrtc' }, { kind: 'ws', reason: 'video-send-failed' }]);
  assert.equal(raw.readyState, 1); // WS anchor remains open!
  assert.equal(sentBinary.length, 1);
  transport.sendVideo(Uint8Array.of(13), true);
  assert.deepEqual(sentBinary[1], Uint8Array.of(13));
  assert.equal(transport.getVideoQueuedBytes(), 128);
});
