// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import { isIP } from 'node:net';
import {
  GATEWAY_MEDIA_CHANNELS,
  GatewayMediaFramer,
} from '../shared/gatewayMedia.ts';
import type { GatewayMediaChannel } from './clientTransport.ts';
import type { BrowserIceServer, GatewayMediaWebRtcConfig } from './config.ts';
import { logGatewayIssue } from './errorLog.ts';

const UPGRADE_TIMEOUT_MS = 8_000;
const MAX_MEDIA_ICE_CANDIDATES = 64;
const MAX_SDP_BYTES = 32 * 1024;
const MAX_CANDIDATE_BYTES = 2 * 1024;

interface NodeDataChannelLike {
  getLabel(): string;
  isOpen(): boolean;
  bufferedAmount(): number;
  sendMessageBinary(buffer: Uint8Array): boolean;
  onOpen(cb: () => void): void;
  onClosed(cb: () => void): void;
  onError(cb: (err: string) => void): void;
  close(): void;
}

interface NodePeerConnectionLike {
  setRemoteDescription(sdp: string, type: 'offer' | 'answer'): void;
  addRemoteCandidate(candidate: string, mid: string): void;
  onLocalDescription(cb: (sdp: string, type: string) => void): void;
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void;
  onStateChange(cb: (state: string) => void): void;
  onDataChannel(cb: (dc: NodeDataChannelLike) => void): void;
  close(): void;
}

export interface GatewayMediaPeerCallbacks {
  sendAnswer(sdp: string): void;
  sendCandidate(candidate: string, mid: string): void;
  onReady(channel: GatewayMediaChannel): void;
  onDisconnected(reason: string): void;
  onClosed?: (reason: string, wasReady: boolean) => void;
}

export type PeerConnectionFactory = (
  config: GatewayMediaWebRtcConfig,
  iceServers?: BrowserIceServer[],
) => Promise<NodePeerConnectionLike>;

let loadedNdc: typeof import('node-datachannel') | null = null;

/**
 * Converts browser-format STUN/TURN entries (including per-connection HMAC TURN
 * credentials) into `node-datachannel`'s `RtcConfig.iceServers` format.
 */
export function toNodeIceServers(
  config: GatewayMediaWebRtcConfig,
  browserServers?: BrowserIceServer[],
): Array<string | { hostname: string; port: number; username?: string; password?: string; relayType?: 'TurnUdp' | 'TurnTcp' | 'TurnTls' }> {
  const entries: BrowserIceServer[] = browserServers?.length
    ? browserServers
    : config.iceServers.map(urls => ({ urls }));
  const result: Array<
    string | { hostname: string; port: number; username?: string; password?: string; relayType?: 'TurnUdp' | 'TurnTcp' | 'TurnTls' }
  > = [];

  for (const entry of entries) {
    if (!entry.username && !entry.credential) {
      result.push(entry.urls);
      continue;
    }
    const match = /^(turns?):(\[[^\]]+\]|[^:/?]+)(?::(\d+))?(?:\?(.*))?$/i.exec(entry.urls);
    if (!match) {
      result.push(entry.urls);
      continue;
    }
    const scheme = match[1].toLowerCase();
    const hostname = match[2].replace(/^\[|\]$/g, '');
    const port = match[3] ? Number(match[3]) : scheme === 'turns' ? 5349 : 3478;
    const query = (match[4] ?? '').toLowerCase();
    const relayType =
      scheme === 'turns'
        ? 'TurnTls'
        : query.includes('transport=tcp')
          ? 'TurnTcp'
          : 'TurnUdp';
    result.push({
      hostname,
      port,
      username: entry.username,
      password: entry.credential,
      relayType,
    });
  }
  return result;
}

async function createNodePeerConnection(
  config: GatewayMediaWebRtcConfig,
  iceServers?: BrowserIceServer[],
): Promise<NodePeerConnectionLike> {
  const ndc = (loadedNdc ??= await import('node-datachannel'));
  const rtcConfig: ConstructorParameters<typeof ndc.PeerConnection>[1] = {
    iceServers: toNodeIceServers(config, iceServers),
  };
  if (config.udpPortMin > 0 && config.udpPortMax >= config.udpPortMin) {
    rtcConfig.portRangeBegin = config.udpPortMin;
    rtcConfig.portRangeEnd = config.udpPortMax;
    if (config.udpPortMin === config.udpPortMax) {
      rtcConfig.enableIceUdpMux = true;
    }
  }
  return new ndc.PeerConnection('gateway-media', rtcConfig);
}

/** Releases libdatachannel's background thread pool during graceful gateway shutdown. */
export function cleanupGatewayWebRtc(): void {
  if (!loadedNdc) return;
  try {
    loadedNdc.cleanup();
  } catch {
    // Ignore shutdown cleanup errors.
  }
  loadedNdc = null;
}

function isLoopbackOrLinkLocal(ip: string): boolean {
  const lower = ip.toLowerCase();
  return (
    lower.startsWith('127.') ||
    lower.startsWith('169.254.') ||
    lower === '::1' ||
    lower.startsWith('fe80:')
  );
}

/**
 * Rewrites a non-loopback host ICE candidate IP to the configured public IP of
 * the same address family when a gateway runs behind NAT on a public relay VPS.
 */
export function rewriteHostCandidateIp(candidate: string, publicIp: string): string | null {
  if (!publicIp) return null;
  const targetFamily = isIP(publicIp);
  if (targetFamily === 0) return null;
  const parts = candidate.split(' ');
  // RFC 5245: candidate:<foundation> <component> <protocol> <priority> <ip> <port> typ <type> ...
  if (parts.length < 8 || parts[6] !== 'typ' || parts[7] !== 'host') return null;
  const sourceIp = parts[4];
  if (sourceIp === publicIp || isIP(sourceIp) !== targetFamily || isLoopbackOrLinkLocal(sourceIp)) {
    return null;
  }
  parts[4] = publicIp;
  return parts.join(' ');
}

/**
 * Manages a single hot-upgraded WebRTC media connection attached to an already
 * live Gateway WebSocket session. Never owns session login or control input.
 */
export class GatewayMediaPeerSession {
  private pc: NodePeerConnectionLike | null = null;
  private videoKey: NodeDataChannelLike | null = null;
  private videoDelta: NodeDataChannelLike | null = null;
  private audio: NodeDataChannelLike | null = null;
  private readonly framer = new GatewayMediaFramer();
  private readonly pendingRemoteCandidates: Array<{ candidate: string; mid: string }> = [];
  private remoteDescriptionApplied = false;
  private receivedCandidates = 0;
  private ready = false;
  private closed = false;
  private upgradeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly config: GatewayMediaWebRtcConfig,
    private readonly callbacks: GatewayMediaPeerCallbacks,
    private readonly iceServers?: BrowserIceServer[],
    private readonly factory: PeerConnectionFactory = createNodePeerConnection,
  ) {}

  get lastVideoSequence(): number | undefined {
    return this.framer.lastSequence;
  }

  async handleOffer(sdp: string): Promise<void> {
    if (this.closed || this.pc) return;
    if (typeof sdp !== 'string' || sdp.length === 0 || sdp.length > MAX_SDP_BYTES || !sdp.includes('v=0')) {
      this.close('invalid-offer');
      return;
    }

    this.upgradeTimer = setTimeout(() => {
      if (!this.ready && !this.closed) {
        this.close('upgrade-timeout');
      }
    }, UPGRADE_TIMEOUT_MS);
    this.upgradeTimer.unref?.();

    let pc: NodePeerConnectionLike;
    try {
      pc = await this.factory(this.config, this.iceServers);
    } catch (error) {
      logGatewayIssue('gateway_webrtc.init', error);
      this.close('init-failed');
      return;
    }

    if (this.closed) {
      try { pc.close(); } catch { /* ignore */ }
      return;
    }
    this.pc = pc;

    pc.onLocalDescription((localSdp, type) => {
      if (this.closed || type !== 'answer') return;
      this.callbacks.sendAnswer(localSdp);
    });

    pc.onLocalCandidate((candidate, mid) => {
      if (this.closed || !candidate) return;
      this.callbacks.sendCandidate(candidate, mid);
      const rewritten = rewriteHostCandidateIp(candidate, this.config.publicIp);
      if (rewritten) {
        this.callbacks.sendCandidate(rewritten, mid);
      }
    });

    pc.onStateChange(state => {
      if (this.closed) return;
      if (state === 'failed' || state === 'disconnected' || state === 'closed') {
        this.close(`pc-${state}`);
      }
    });

    pc.onDataChannel(dc => {
      if (this.closed) {
        try { dc.close(); } catch { /* ignore */ }
        return;
      }
      const label = dc.getLabel();
      if (label === GATEWAY_MEDIA_CHANNELS.videoKey) {
        this.videoKey = dc;
        this.watchChannel(dc, 'video-key', true);
      } else if (label === GATEWAY_MEDIA_CHANNELS.videoDelta) {
        this.videoDelta = dc;
        this.watchChannel(dc, 'video-delta', true);
      } else if (label === GATEWAY_MEDIA_CHANNELS.audio) {
        this.audio = dc;
        this.watchChannel(dc, 'audio', false);
      } else {
        try { dc.close(); } catch { /* ignore */ }
      }
    });

    try {
      pc.setRemoteDescription(sdp, 'offer');
      this.remoteDescriptionApplied = true;
      for (const item of this.pendingRemoteCandidates.splice(0)) {
        try {
          pc.addRemoteCandidate(item.candidate, item.mid);
        } catch {
          // Ignore individual malformed or incompatible queued candidates.
        }
      }
    } catch (error) {
      logGatewayIssue('gateway_webrtc.offer', error);
      this.close('offer-failed');
    }
  }

  handleRemoteCandidate(candidate: string, mid: string): void {
    if (this.closed || this.receivedCandidates >= MAX_MEDIA_ICE_CANDIDATES) return;
    if (
      typeof candidate !== 'string' ||
      typeof mid !== 'string' ||
      candidate.length === 0 ||
      candidate.length > MAX_CANDIDATE_BYTES ||
      mid.length > 64
    ) {
      return;
    }
    this.receivedCandidates++;
    if (!this.pc || !this.remoteDescriptionApplied) {
      this.pendingRemoteCandidates.push({ candidate, mid });
      return;
    }
    try {
      this.pc.addRemoteCandidate(candidate, mid);
    } catch {
      // Ignore malformed or late ICE candidates without disrupting the session.
    }
  }

  private watchChannel(dc: NodeDataChannelLike, name: string, required: boolean): void {
    const checkReady = () => {
      if (this.closed || this.ready) return;
      if (this.videoKey?.isOpen() && this.videoDelta?.isOpen()) {
        this.ready = true;
        if (this.upgradeTimer) {
          clearTimeout(this.upgradeTimer);
          this.upgradeTimer = undefined;
        }
        this.callbacks.onReady(this.createMediaChannel());
      }
    };

    dc.onOpen(checkReady);
    dc.onClosed(() => {
      if (required && !this.closed) this.close(`${name}-closed`);
    });
    dc.onError(() => {
      if (required && !this.closed) this.close(`${name}-error`);
    });
    if (dc.isOpen()) checkReady();
  }

  private createMediaChannel(): GatewayMediaChannel {
    return {
      kind: 'webrtc',
      sendVideo: (frame: Uint8Array, isKey: boolean) => {
        if (this.closed) throw new Error('Gateway WebRTC media session is closed');
        const target = isKey ? this.videoKey : this.videoDelta;
        if (!target || !target.isOpen()) {
          throw new Error(`Gateway WebRTC ${isKey ? 'video-key' : 'video-delta'} channel is not open`);
        }
        const chunks = this.framer.fragmentVideo(frame, isKey);
        for (const chunk of chunks) {
          // In libdatachannel, sendMessageBinary() returns false when queued in
          // the SCTP send buffer (normal under WAN pacing) and throws on errors.
          target.sendMessageBinary(chunk);
        }
      },
      sendAudio: (frame: Uint8Array): boolean => {
        if (this.closed || !this.audio?.isOpen()) return false;
        try {
          this.audio.sendMessageBinary(frame);
          return true;
        } catch {
          return false;
        }
      },
      getVideoQueuedBytes: () => {
        const keyQueued = this.videoKey?.isOpen() ? this.videoKey.bufferedAmount() : 0;
        const deltaQueued = this.videoDelta?.isOpen() ? this.videoDelta.bufferedAmount() : 0;
        return keyQueued + deltaQueued;
      },
      getAudioQueuedBytes: () => (this.audio?.isOpen() ? this.audio.bufferedAmount() : undefined),
      close: () => this.close('transport-closed'),
    };
  }

  close(reason = 'closed'): void {
    if (this.closed) return;
    this.closed = true;
    const wasReady = this.ready;
    this.ready = false;
    if (this.upgradeTimer) {
      clearTimeout(this.upgradeTimer);
      this.upgradeTimer = undefined;
    }
    this.pendingRemoteCandidates.length = 0;
    for (const dc of [this.videoKey, this.videoDelta, this.audio]) {
      if (dc) {
        try { dc.close(); } catch { /* ignore */ }
      }
    }
    this.videoKey = null;
    this.videoDelta = null;
    this.audio = null;
    if (this.pc) {
      const pc = this.pc;
      this.pc = null;
      try { pc.close(); } catch { /* ignore */ }
    }
    this.callbacks.onClosed?.(reason, wasReady);
    if (wasReady) {
      this.callbacks.onDisconnected(reason);
    }
  }
}
