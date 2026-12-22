// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { cleanup as cleanupNodeDataChannel, PeerConnection } from 'node-datachannel';
import {
  GATEWAY_MEDIA_CHANNELS,
  GatewayMediaReassembler,
  MEDIA_CHUNK_PAYLOAD_BYTES,
  VIDEO_DELTA_MAX_PACKET_LIFETIME_MS,
} from '../shared/gatewayMedia.ts';
import type { GatewayMediaChannel } from './clientTransport.ts';
import { GatewayMediaPeerSession, rewriteHostCandidateIp } from './gatewayWebRtc.ts';

test('rewriteHostCandidateIp rewrites private host candidates to configured public IP', () => {
  const priv = 'candidate:1 1 UDP 2122252543 10.0.0.5 54321 typ host';
  assert.equal(
    rewriteHostCandidateIp(priv, '203.0.113.10'),
    'candidate:1 1 UDP 2122252543 203.0.113.10 54321 typ host',
  );
  assert.equal(rewriteHostCandidateIp(priv, '10.0.0.5'), null);
  assert.equal(
    rewriteHostCandidateIp('candidate:2 1 UDP 1686052607 203.0.113.10 54321 typ srflx raddr 10.0.0.5 rport 54321', '203.0.113.10'),
    null,
  );
  assert.equal(rewriteHostCandidateIp(priv, ''), null);
});

test('GatewayMediaPeerSession upgrades over real node-datachannel loopback and transfers video + audio', async t => {
  const clientPc = new PeerConnection('test-client', { iceServers: [] });
  let serverSession: GatewayMediaPeerSession | null = null;
  t.after(() => {
    serverSession?.close('test-cleanup');
    try { clientPc.close(); } catch { /* ignore */ }
  });

  const reassembler = new GatewayMediaReassembler();
  const receivedFrames: Array<{ frame: Uint8Array; isKey: boolean }> = [];
  const receivedAudio: Uint8Array[] = [];
  const disconnectedReasons: string[] = [];

  let readyChannel: GatewayMediaChannel | null = null;
  let resolveReady!: (channel: GatewayMediaChannel) => void;
  const readyPromise = new Promise<GatewayMediaChannel>(resolve => { resolveReady = resolve; });

  serverSession = new GatewayMediaPeerSession(
    { enabled: true, iceServers: [], udpPortMin: 0, udpPortMax: 0, publicIp: '' },
    {
      sendAnswer: sdp => clientPc.setRemoteDescription(sdp, 'answer'),
      sendCandidate: (candidate, mid) => clientPc.addRemoteCandidate(candidate, mid),
      onReady: channel => {
        readyChannel = channel;
        resolveReady(channel);
      },
      onDisconnected: reason => disconnectedReasons.push(reason),
    },
  );

  let offerSent = false;
  clientPc.onLocalDescription((sdp, type) => {
    if (type === 'offer' && !offerSent) {
      offerSent = true;
      void serverSession!.handleOffer(sdp);
    }
  });
  clientPc.onLocalCandidate((candidate, mid) => {
    serverSession!.handleRemoteCandidate(candidate, mid);
  });

  let resolveAllReceived!: () => void;
  const allReceived = new Promise<void>(resolve => { resolveAllReceived = resolve; });
  const checkDone = () => {
    if (receivedFrames.length === 2 && receivedAudio.length === 1) {
      resolveAllReceived();
    }
  };

  const toBytes = (msg: string | Buffer | ArrayBuffer): Uint8Array =>
    msg instanceof ArrayBuffer ? new Uint8Array(msg) : new Uint8Array(Buffer.from(msg));

  const dcKey = clientPc.createDataChannel(GATEWAY_MEDIA_CHANNELS.videoKey);
  dcKey.onMessage(msg => {
    const out = reassembler.push(toBytes(msg));
    if (out) {
      receivedFrames.push({ frame: out.frame, isKey: out.isKey });
      checkDone();
    }
  });

  const dcDelta = clientPc.createDataChannel(GATEWAY_MEDIA_CHANNELS.videoDelta, {
    maxPacketLifeTime: VIDEO_DELTA_MAX_PACKET_LIFETIME_MS,
  });
  dcDelta.onMessage(msg => {
    const out = reassembler.push(toBytes(msg));
    if (out) {
      receivedFrames.push({ frame: out.frame, isKey: out.isKey });
      checkDone();
    }
  });

  const dcAudio = clientPc.createDataChannel(GATEWAY_MEDIA_CHANNELS.audio, {
    unordered: true,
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

  const channel = await withTimeout(readyPromise, 'Timed out waiting for WebRTC upgrade');
  assert.equal(channel.kind, 'webrtc');

  // Wait briefly for optional audio channel to open as well.
  await new Promise<void>(resolve => {
    if (dcAudio.isOpen()) { resolve(); return; }
    const timer = setTimeout(resolve, 200);
    timer.unref?.();
    dcAudio.onOpen(() => { clearTimeout(timer); resolve(); });
  });

  // Send a multi-chunk keyframe (~30 KiB), a single-chunk delta, and an audio packet.
  const keyFrame = new Uint8Array(MEDIA_CHUNK_PAYLOAD_BYTES * 2 + 128);
  for (let i = 0; i < keyFrame.length; i++) keyFrame[i] = (i * 13 + 5) & 0xff;
  const deltaFrame = Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2, 1]);
  const audioFrame = Uint8Array.from([0x52, 0x44, 0x41, 0x31, 42, 43]);

  channel.sendVideo(keyFrame, true);
  channel.sendVideo(deltaFrame, false);
  channel.sendAudio(audioFrame);

  await withTimeout(allReceived, 'Timed out waiting for media frames');

  assert.equal(receivedFrames[0].isKey, true);
  assert.deepEqual(receivedFrames[0].frame, keyFrame);
  assert.equal(receivedFrames[1].isKey, false);
  assert.deepEqual(receivedFrames[1].frame, deltaFrame);
  assert.deepEqual(receivedAudio[0], audioFrame);

  // Closing the peer cleanly notifies onDisconnected once.
  readyChannel!.close();
  assert.equal(disconnectedReasons.length, 1);
});

after(() => {
  cleanupNodeDataChannel();
});
