// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import {
  GATEWAY_MEDIA_CHANNELS,
  GatewayMediaReassembler,
  VIDEO_DELTA_MAX_PACKET_LIFETIME_MS,
} from '../../shared/gatewayMedia';
import type { IcePath } from './protocol';
import { readSelectedTransport, sameIcePath } from './webrtc/transport';
import type { WebRtcMode } from './webRtcMode';

const UPGRADE_TIMEOUT_MS = 5_000;
// Allow time for cross-channel reordering and for large reliable keys to drain.
const VIDEO_GAP_TIMEOUT_MS = 1_500;
const KEY_FRAGMENT_IDLE_MS = 15_000;

export function canUpgradeGatewayMedia(mode: WebRtcMode, forceRelay: boolean): boolean {
  return mode === 'auto' && !forceRelay;
}

type VideoSource = 'ws' | 'webrtc';

/** The WS switch marker follows all old WS frames, but an RTC key can overtake it. */
export class GatewayVideoSwitch {
  private source: VideoSource = 'ws';
  private waitingForKey = false;
  private fellBack = false;

  constructor(private readonly onSwitch: (source: VideoSource) => void) {}

  select(source: VideoSource): void {
    if (source === 'ws') this.fellBack = true;
    if (source === this.source || (source === 'webrtc' && this.fellBack)) return;
    this.source = source;
    this.waitingForKey = true;
    this.onSwitch(source);
  }

  accept(source: VideoSource, key: boolean): boolean {
    if (source === 'webrtc' && key) this.select(source);
    if (source !== this.source || (this.waitingForKey && !key)) return false;
    this.waitingForKey = false;
    return true;
  }
}

export interface GatewayMediaUpgradeOptions {
  iceServers?: RTCIceServer[];
  sendSignal: (
    payload:
      | { type: 'mediaOffer'; sdp: string }
      | { type: 'mediaIce'; candidate: string; mid: string }
      | { type: 'mediaFallback'; reason?: string },
  ) => void;
  /** Each frame owns its backing store, including any framing prefix. */
  onMediaFrame: (buf: Uint8Array) => void;
  onGapDetected: () => void;
  onPath?: (path: IcePath) => void;
  onFailure?: (event: 'logMediaSetup' | 'logMediaTimeout' | 'logMediaIce' | 'logMediaChannel') => void;
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
}

/** If WebRTC fails, the live WebSocket resumes media without a new login. */
export class GatewayMediaUpgrade {
  private pc: RTCPeerConnection | null = null;
  private readonly reassembler = new GatewayMediaReassembler();
  private readonly pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private readonly pendingLocalCandidates: Array<{ candidate: string; mid: string }> = [];
  private remoteDescriptionApplied = false;
  private closed = false;
  private active = false;
  private offerSent = false;
  private transit: number[] = [];
  private lastFrameAt = -Infinity;
  private lastProbeAt = -Infinity;
  private slowWindows = 0;
  private path?: IcePath;
  private fallbackRequested = false;
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private gapTimer: ReturnType<typeof setTimeout> | undefined;
  private keyTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: GatewayMediaUpgradeOptions) {}

  get isActive(): boolean {
    return this.active && !this.closed;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  resetQuality(): void {
    this.transit.length = 0;
    this.lastFrameAt = this.lastProbeAt = -Infinity;
    this.slowWindows = 0;
  }

  observeVideo(transitMs: number, now: number): void {
    if (!this.isActive || this.fallbackRequested) return;
    if (now - this.lastFrameAt > 500) this.transit.length = 0;
    this.lastFrameAt = now;
    if (this.transit.length >= 120) this.transit.shift();
    this.transit.push(transitMs);
  }

  // The existing WS pong samples the backup to the same gateway. Only count
  // fresh RTC transit, never host PTS drift, decode time or a stalled tab.
  async observeAnchor(wsRttMs: number, now: number): Promise<void> {
    if (!this.pc || !this.isActive || this.fallbackRequested || now - this.lastProbeAt < 700) return;
    if (now - this.lastProbeAt > 1800) this.slowWindows = 0;
    this.lastProbeAt = now;
    const frames = this.transit.splice(0);
    const fresh = frames.length >= 3 && now - this.lastFrameAt <= 500;
    const lag = fresh ? frames.sort((a, b) => a - b)[Math.floor((frames.length - 1) / 2)] : 0;
    const selected = await readSelectedTransport(this.pc);
    if (!this.isActive || this.lastProbeAt !== now) return;
    if (selected) {
      if (this.path && !sameIcePath(this.path, selected.path)) this.slowWindows = 0;
      this.path = selected.path;
      this.options.onPath?.(selected.path);
    }
    const rtcRtt = (selected?.rttSeconds ?? 0) * 1000;
    const better = wsRttMs >= 0 && wsRttMs <= 120 && lag >= 150 &&
      (rtcRtt >= wsRttMs + 50 || lag >= Math.max(300, wsRttMs * 3));
    this.slowWindows = better ? this.slowWindows + 1 : 0;
    if (this.slowWindows < 4) return;
    // Keep receiving until the ordered WS switch marker and a fresh key.
    try {
      this.options.sendSignal({ type: 'mediaFallback', reason: 'video-delay' });
      this.fallbackRequested = true;
    } catch {
      this.slowWindows = 0;
    }
  }

  observeSentSequence(seq: number): void {
    if (this.closed) return;
    this.reassembler.observeSentSequence(seq);
    this.watchMissingVideo(false);
  }

  private watchMissingVideo(progress: boolean): void {
    // Repeated pongs must not postpone recovery on a static desktop.
    if (this.gapTimer !== undefined && (progress || !this.reassembler.missingVideo)) {
      clearTimeout(this.gapTimer);
      this.gapTimer = undefined;
    }
    if (!this.reassembler.missingVideo || this.gapTimer !== undefined) return;
    this.gapTimer = setTimeout(() => {
      this.gapTimer = undefined;
      if (!this.closed && this.reassembler.expireMissingVideo()) this.options.onGapDetected();
    }, VIDEO_GAP_TIMEOUT_MS);
  }

  async start(): Promise<void> {
    if (this.closed || this.pc) return;
    const createPc = this.options.createPeerConnection
      ?? (typeof RTCPeerConnection !== 'undefined' ? (cfg: RTCConfiguration) => new RTCPeerConnection(cfg) : null);
    if (!createPc) {
      this.close('unsupported');
      return;
    }

    this.timeout = setTimeout(() => {
      if (!this.active && !this.closed) this.close('upgrade-timeout');
    }, UPGRADE_TIMEOUT_MS);

    try {
      const iceServers = this.options.iceServers?.length
        ? this.options.iceServers
        : [{ urls: 'stun:stun.cloudflare.com:3478' }];
      const pc = createPc({ iceServers });
      if (this.closed) {
        pc.close();
        return;
      }
      this.pc = pc;

      const videoKey = pc.createDataChannel(GATEWAY_MEDIA_CHANNELS.videoKey, { ordered: true });
      const videoDelta = pc.createDataChannel(GATEWAY_MEDIA_CHANNELS.videoDelta, {
        ordered: true,
        maxPacketLifeTime: VIDEO_DELTA_MAX_PACKET_LIFETIME_MS,
      });
      const audio = pc.createDataChannel(GATEWAY_MEDIA_CHANNELS.audio, {
        ordered: true,
        maxRetransmits: 0,
      });

      let keyOpen = false;
      let deltaOpen = false;
      const checkOpen = () => {
        if (this.closed || this.active) return;
        if (keyOpen && deltaOpen) {
          this.active = true;
          if (this.timeout !== undefined) {
            clearTimeout(this.timeout);
            this.timeout = undefined;
          }
        }
      };

      const bindVideoChannel = (channel: RTCDataChannel, markOpen: () => void) => {
        channel.binaryType = 'arraybuffer';
        channel.onopen = () => {
          markOpen();
          checkOpen();
        };
        channel.onmessage = event => {
          if (this.closed || !(event.data instanceof ArrayBuffer)) return;
          const frames = this.reassembler.push(new Uint8Array(event.data), event.data);
          // A gap requests a refresh without discarding a reliable key already in flight.
          if (channel === videoKey) {
            clearTimeout(this.keyTimer);
            if (this.reassembler.hasPendingKey) {
              this.keyTimer = setTimeout(() => this.reassembler.discardPendingKey(), KEY_FRAGMENT_IDLE_MS);
            }
          }
          this.watchMissingVideo(frames.length > 0 || channel === videoKey);
          for (const result of frames) {
            if (result.gapDetected) {
              // Drop the broken-GOP delta and notify the decoder to keep retrying keyframe refresh.
              this.options.onGapDetected();
              return;
            }
            this.options.onMediaFrame(result.frame);
          }
        };
        channel.onclose = () => {
          this.close('channel-closed');
        };
        channel.onerror = () => {
          this.close('channel-error');
        };
      };

      bindVideoChannel(videoKey, () => { keyOpen = true; });
      bindVideoChannel(videoDelta, () => { deltaOpen = true; });

      audio.binaryType = 'arraybuffer';
      audio.onmessage = event => {
        if (this.closed || !(event.data instanceof ArrayBuffer)) return;
        this.options.onMediaFrame(new Uint8Array(event.data));
      };

      pc.onicecandidate = event => {
        if (this.closed || !event.candidate?.candidate) return;
        const payload = {
          candidate: event.candidate.candidate,
          mid: event.candidate.sdpMid ?? '0',
        };
        if (!this.offerSent) {
          this.pendingLocalCandidates.push(payload);
          return;
        }
        try {
          this.options.sendSignal({ type: 'mediaIce', ...payload });
        } catch {
          this.close('signaling-failed');
        }
      };

      pc.onconnectionstatechange = () => {
        if (this.closed) return;
        if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected' || pc.connectionState === 'closed') {
          this.close(`pc-${pc.connectionState}`);
        }
      };
      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed') this.close('ice-failed');
      };

      const offer = await pc.createOffer();
      if (this.closed) return;
      await pc.setLocalDescription(offer);
      if (this.closed) return;
      if (!offer.sdp) return this.close('invalid-offer');
      this.options.sendSignal({ type: 'mediaOffer', sdp: offer.sdp });
      this.offerSent = true;
      for (const item of this.pendingLocalCandidates.splice(0)) {
        if (this.closed) return;
        this.options.sendSignal({ type: 'mediaIce', ...item });
      }
    } catch {
      this.close('setup-failed');
    }
  }

  async handleAnswer(sdp: string): Promise<void> {
    if (this.closed || !this.pc || this.remoteDescriptionApplied) return;
    try {
      await this.pc.setRemoteDescription({ type: 'answer', sdp });
      if (this.closed || !this.pc) return;
      this.remoteDescriptionApplied = true;
      for (const candidate of this.pendingRemoteCandidates.splice(0)) {
        if (this.closed) return;
        await this.pc.addIceCandidate(candidate).catch(() => {});
      }
    } catch {
      this.close('answer-failed');
    }
  }

  async handleIce(candidate: string, mid: string): Promise<void> {
    if (this.closed || !this.pc) return;
    const init: RTCIceCandidateInit = { candidate, sdpMid: mid };
    if (!this.remoteDescriptionApplied) {
      this.pendingRemoteCandidates.push(init);
      return;
    }
    try {
      await this.pc.addIceCandidate(init);
    } catch {
      // Ignore late or incompatible candidates.
    }
  }

  /** Normal disposal and server-initiated fallback omit the local failure reason. */
  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.active = false;
    if (this.timeout !== undefined) {
      clearTimeout(this.timeout);
      this.timeout = undefined;
    }
    this.pendingRemoteCandidates.length = 0;
    this.pendingLocalCandidates.length = 0;
    clearTimeout(this.gapTimer);
    this.gapTimer = undefined;
    clearTimeout(this.keyTimer);
    this.keyTimer = undefined;
    this.reassembler.reset();
    if (this.pc) {
      const pc = this.pc;
      this.pc = null;
      pc.onicecandidate = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      try { pc.close(); } catch { /* ignore */ }
    }
    if (!reason) return;
    this.options.onFailure?.(reason === 'upgrade-timeout' ? 'logMediaTimeout'
      : reason === 'ice-failed' || reason.startsWith('pc-') ? 'logMediaIce'
      : reason.startsWith('channel-') ? 'logMediaChannel' : 'logMediaSetup');
    if (this.offerSent) {
      try {
        this.options.sendSignal({ type: 'mediaFallback', reason });
      } catch {
        // Ignore signaling errors if the anchor WS is already closing.
      }
    }
  }
}
