// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import test, { after } from 'node:test';
import { cleanup as cleanupNodeDataChannel, PeerConnection } from 'node-datachannel';
import type { WebSocket } from 'ws';
import { selectCodecs } from '../shared/control.ts';
import {
  GATEWAY_MEDIA_CHANNELS,
  GatewayMediaReassembler,
  MEDIA_CHUNK_PAYLOAD_BYTES,
  VIDEO_DELTA_MAX_PACKET_LIFETIME_MS,
} from '../shared/gatewayMedia.ts';
import { EncryptedFramedStream } from './bytesCodec.ts';
import { createClientMessageHandler } from './clientMessages.ts';
import { createWebSocketTransport } from './clientTransport.ts';
import { rewriteHostCandidateIp, toNodeIceServers } from './gatewayWebRtc.ts';
import type { ConnectedHost } from './rustdeskClient.ts';
import type { SessionState } from './sessionState.ts';
import { GatewayVideoBuffer } from './videoBuffer.ts';

test('rewriteHostCandidateIp rewrites only non-loopback host candidates of the same IP family', () => {
  const priv4 = 'candidate:1 1 UDP 2122252543 10.0.0.5 54321 typ host';
  assert.equal(
    rewriteHostCandidateIp(priv4, '203.0.113.10'),
    'candidate:1 1 UDP 2122252543 203.0.113.10 54321 typ host',
  );
  assert.equal(rewriteHostCandidateIp(priv4, '10.0.0.5'), null);
  assert.equal(rewriteHostCandidateIp('candidate:2 1 UDP 1 127.0.0.1 54321 typ host', '203.0.113.10'), null);
  assert.equal(rewriteHostCandidateIp('candidate:3 1 UDP 1 169.254.1.2 54321 typ host', '203.0.113.10'), null);
  assert.equal(rewriteHostCandidateIp('candidate:4 1 UDP 1 2409:8a00::1 54321 typ host', '203.0.113.10'), null);
  assert.equal(rewriteHostCandidateIp('candidate:5 1 UDP 1 ::1 54321 typ host', '2001:db8::1'), null);
  assert.equal(
    rewriteHostCandidateIp('candidate:6 1 UDP 1686052607 203.0.113.10 54321 typ srflx raddr 10.0.0.5 rport 54321', '203.0.113.10'),
    null,
  );
  assert.equal(rewriteHostCandidateIp(priv4, ''), null);
});

test('toNodeIceServers converts authenticated TURN entries for node-datachannel', () => {
  const out = toNodeIceServers(
    { enabled: true, iceServers: [], udpPortMin: 0, udpPortMax: 0, publicIp: '' },
    [
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'turn:turn.example.com:3478?transport=udp', username: 'u1', credential: 'p1' },
      { urls: 'turns:turn.example.com:5349', username: 'u2', credential: 'p2' },
    ],
  );
  assert.deepEqual(out, [
    'stun:stun.cloudflare.com:3478',
    { hostname: 'turn.example.com', port: 3478, username: 'u1', password: 'p1', relayType: 'TurnUdp' },
    { hostname: 'turn.example.com', port: 5349, username: 'u2', password: 'p2', relayType: 'TurnTls' },
  ]);
});

test('end-to-end gateway media upgrade through createClientMessageHandler, sessionInputError, node-datachannel, and mediaFallback', async t => {
  const hostStream = new EncryptedFramedStream(new Socket());
  const hostWrites: Uint8Array[] = [];
  t.mock.method(hostStream, 'sendRaw', async (raw: Uint8Array) => { hostWrites.push(raw); });
  t.after(() => hostStream.close());

  const conn: ConnectedHost = {
    stream: hostStream, route: 'direct', privacyAllowed: true, clipboardAllowed: true, restartAllowed: true, audioAllowed: true,
    peerInfo: { platform: 'Linux', version: '1.5.3' }, username: 'test', encrypted: true,
  };
  const state: SessionState = {
    phase: 'live', hostConn: conn, resolutionDisplay: 0,
    sizes: [{ width: 1280, height: 720 }], sessionCodecs: selectCodecs(), preferredCodec: 'vp8',
    privacyImpl: '', audioRequested: true, audioAllowed: true,
    audioFormat: { sampleRate: 48000, channels: 2 }, currentSize: { width: 1280, height: 720 },
  };

  const wsBinaries: Uint8Array[] = [];
  const replies: Record<string, unknown>[] = [];
  const fallbacks: string[] = [];
  const clientPc = new PeerConnection('test-e2e-client', { iceServers: [] });
  t.after(() => {
    state.mediaPeer?.close('test-cleanup');
    try { clientPc.close(); } catch { /* ignore */ }
  });

  const fakeWs = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send(data: string | Uint8Array) {
      if (data instanceof Uint8Array) wsBinaries.push(data);
    },
    close() { fakeWs.readyState = 3; },
    terminate() { fakeWs.readyState = 3; },
  };
  const transport = createWebSocketTransport(fakeWs as unknown as WebSocket, {
    onMediaFallback: reason => fallbacks.push(reason),
  });

  let resolveUpgraded!: () => void;
  const upgradedPromise = new Promise<void>(resolve => { resolveUpgraded = resolve; });

  const sendJson = (payload: Record<string, unknown>) => {
    replies.push(payload);
    if (payload.type === 'mediaAnswer' && typeof payload.sdp === 'string') {
      clientPc.setRemoteDescription(payload.sdp, 'answer');
    } else if (payload.type === 'mediaIce' && typeof payload.candidate === 'string' && typeof payload.mid === 'string') {
      clientPc.addRemoteCandidate(payload.candidate, payload.mid);
    } else if (payload.type === 'mediaTransport' && payload.kind === 'webrtc') {
      resolveUpgraded();
    }
  };

  const handleClientMessage = createClientMessageHandler({
    state,
    transport,
    videoBuffer: new GatewayVideoBuffer(),
    sendJson,
    cleanup: () => { state.phase = 'closed'; },
    config: {
      token: 'test-token',
      mediaWebRtc: { enabled: true, iceServers: [], udpPortMin: 0, udpPortMax: 0, publicIp: '' },
      buildMediaIceServers: () => [],
    },
    connectionSignal: new AbortController().signal,
    clearConnectDeadline: () => {},
    startHostPump: async () => {},
  });

  const sendClient = (msg: Record<string, unknown>) =>
    handleClientMessage(Buffer.from(JSON.stringify(msg)), false);

  let offerSent = false;
  clientPc.onLocalDescription((sdp, type) => {
    if (type === 'offer' && !offerSent) {
      offerSent = true;
      void sendClient({ type: 'mediaOffer', sdp });
    }
  });
  clientPc.onLocalCandidate((candidate, mid) => {
    void sendClient({ type: 'mediaIce', candidate, mid });
  });

  const reassembler = new GatewayMediaReassembler();
  const receivedFrames: Array<{ frame: Uint8Array; isKey: boolean }> = [];
  const receivedAudio: Uint8Array[] = [];
  let resolveAllReceived!: () => void;
  const allReceived = new Promise<void>(resolve => { resolveAllReceived = resolve; });
  const checkDone = () => {
    if (receivedFrames.length === 2 && receivedAudio.length === 1) resolveAllReceived();
  };
  const toBytes = (msg: string | Buffer | ArrayBuffer): Uint8Array =>
    msg instanceof ArrayBuffer ? new Uint8Array(msg) : new Uint8Array(Buffer.from(msg));

  const dcKey = clientPc.createDataChannel(GATEWAY_MEDIA_CHANNELS.videoKey);
  dcKey.onMessage(msg => {
    for (const out of reassembler.push(toBytes(msg))) {
      receivedFrames.push({ frame: out.frame, isKey: out.isKey });
      checkDone();
    }
  });
  const dcDelta = clientPc.createDataChannel(GATEWAY_MEDIA_CHANNELS.videoDelta, {
    maxPacketLifeTime: VIDEO_DELTA_MAX_PACKET_LIFETIME_MS,
  });
  dcDelta.onMessage(msg => {
    for (const out of reassembler.push(toBytes(msg))) {
      receivedFrames.push({ frame: out.frame, isKey: out.isKey });
      checkDone();
    }
  });
  const dcAudio = clientPc.createDataChannel(GATEWAY_MEDIA_CHANNELS.audio, {
    unordered: false,
    maxRetransmits: 0,
  });
  dcAudio.onMessage(msg => {
    receivedAudio.push(toBytes(msg));
    checkDone();
  });

  const withTimeout = async <T>(promise: Promise<T>, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(label)), 5000);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  await withTimeout(upgradedPromise, 'Timed out waiting for end-to-end WebRTC upgrade');
  assert.equal(transport.mediaKind, 'webrtc');
  assert.equal(replies.some(r => r.type === 'error'), false, 'no validation errors on media signaling');

  await new Promise<void>(resolve => {
    if (dcAudio.isOpen()) { resolve(); return; }
    const timer = setTimeout(resolve, 200);
    timer.unref?.();
    dcAudio.onOpen(() => { clearTimeout(timer); resolve(); });
  });

  // Large multi-chunk keyframe (~120 KiB) + delta + audio over live transport.
  const keyFrame = new Uint8Array(MEDIA_CHUNK_PAYLOAD_BYTES * 8 + 128);
  for (let i = 0; i < keyFrame.length; i++) keyFrame[i] = (i * 17 + 3) & 0xff;
  const deltaFrame = Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2, 1]);
  const audioFrame = Uint8Array.from([0x52, 0x44, 0x41, 0x31, 42, 43]);

  transport.sendVideo(keyFrame, true);
  transport.sendVideo(deltaFrame, false);
  transport.sendAudio(audioFrame);

  await withTimeout(allReceived, 'Timed out waiting for media frames over WebRTC');
  assert.equal(receivedFrames[0].isKey, true);
  assert.deepEqual(receivedFrames[0].frame, keyFrame);
  assert.equal(receivedFrames[1].isKey, false);
  assert.deepEqual(receivedFrames[1].frame, deltaFrame);
  assert.deepEqual(receivedAudio[0], audioFrame);
  assert.equal(wsBinaries.length, 0);
  await sendClient({ type: 'ping', seq: 1 });
  assert.equal(replies.at(-1)?.mediaVideoSeq, 2);

  // Client reports UDP blackhole via mediaFallback -> instant fallback to WS without closing session.
  await sendClient({ type: 'mediaFallback', reason: 'udp-blackhole' });
  assert.equal(transport.mediaKind, 'ws');
  assert.equal(state.mediaPeer, undefined);
  assert.equal(state.phase, 'live');
  assert.deepEqual(fallbacks, ['udp-blackhole']);
  await sendClient({ type: 'ping', seq: 2 });
  assert.equal(replies.at(-1)?.mediaVideoSeq, undefined);

  // Subsequent frames immediately flow over WS.
  const fallbackFrame = Uint8Array.from([1, 2, 3, 4]);
  transport.sendVideo(fallbackFrame, true);
  assert.equal(wsBinaries.length, 1);
  assert.deepEqual(wsBinaries[0], fallbackFrame);
});

after(() => {
  cleanupNodeDataChannel();
});
