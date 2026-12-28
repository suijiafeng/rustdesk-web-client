import { addressFamily, DIRECT_CANDIDATE_TYPES } from './transport';
import type { IpFamily } from '../protocol';
import { tryCandidate } from '../../../shared/webrtc';

// All modes share one deadline for the peer's answer, ICE and DataChannel setup.
export const WEBRTC_DIAL_TIMEOUT_MS = 12_000;

export interface WebRtcDialOptions {
  directOnly?: boolean;
  preferFamily?: IpFamily;
  pendingIce?: Promise<RTCConfiguration>;
}

// Gathering starts at setLocalDescription, after both the offer and gateway configuration are ready.
export async function prepareOffer(pc: RTCPeerConnection, { pendingIce, directOnly }: WebRtcDialOptions) {
  const [offer, configuration] = await Promise.all([pc.createOffer(), pendingIce]);
  if (configuration && pc.connectionState !== 'closed') {
    pc.setConfiguration(directOnly ? directIceConfiguration(configuration) : configuration);
  }
  return offer;
}

/** Avoid allocating a local TURN relay, including mixed STUN/TURN URL lists. */
export function directIceConfiguration(configuration?: RTCConfiguration): RTCConfiguration {
  const iceServers = (configuration?.iceServers ?? []).flatMap(({ urls }) =>
    (Array.isArray(urls) ? urls : [urls])
      .filter(url => /^stuns?:[^\s,]+$/i.test(url))
      .map(url => ({ urls: url })));
  return { ...configuration, iceServers, iceTransportPolicy: 'all' };
}

// ICE transport policy controls local gathering only. Check the mandatory
// candidate type field on the peer's SDP and trickled candidates as well.
export function isDirectCandidate(candidate: string | undefined): boolean {
  if (candidate === '') return true; // End of candidates.
  if (!candidate) return false;
  const fields = candidate.trim().toLowerCase().split(/\s+/);
  return fields[6] === 'typ' && DIRECT_CANDIDATE_TYPES.has(fields[7]) && !fields.includes('typ', 8);
}

export function remoteCandidate(raw: unknown, directOnly: boolean): RTCIceCandidateInit | undefined {
  const valid = tryCandidate(raw);
  if (!valid) return undefined;
  const candidate: RTCIceCandidateInit = JSON.parse(valid);
  return !directOnly || isDirectCandidate(candidate.candidate) ? candidate : undefined;
}

export async function applyRemoteCandidate(pc: RTCPeerConnection, candidate: RTCIceCandidateInit): Promise<boolean> {
  try {
    await pc.addIceCandidate(candidate);
    return true;
  } catch {
    // An obsolete ICE generation or unknown mid invalidates only this candidate.
    return false;
  }
}

export function directAnswerSdp(sdp: string): string {
  return sdp.split(/\r?\n/).filter(line => {
    const candidate = /^\s*a\s*=\s*(candidate\s*:.*)$/i.exec(line);
    return !candidate || isDirectCandidate(candidate[1]);
  }).join('\r\n');
}

/** Give a previously better address family a short head start on trickle ICE.
 * If it connects, hold late alternatives until a disconnect so ICE does not
 * immediately renominate the slow path. Never modify SDP or extend the deadline. */
export class CandidatePreference {
  private queue: Array<() => void> = [];
  private timer?: ReturnType<typeof setTimeout>;
  private released = false;

  constructor(
    private readonly preferred?: IpFamily,
    private readonly pc?: Pick<RTCPeerConnection, 'connectionState' | 'iceConnectionState'>,
  ) {}

  checkConnection() {
    if (this.pc?.connectionState === 'disconnected' || this.pc?.iceConnectionState === 'disconnected') {
      this.release();
    }
  }

  private release() {
    clearTimeout(this.timer);
    this.released = true;
    for (const run of this.queue.splice(0)) run();
  }

  defer(candidate: string | undefined, apply: () => void): boolean {
    if (this.released || !this.preferred || !candidate) return false;
    const fields = candidate.trim().split(/\s+/);
    const family = addressFamily(fields[4]);
    if (!family || family === this.preferred || !DIRECT_CANDIDATE_TYPES.has(fields[7])) return false;
    this.queue.push(apply);
    if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        if (this.pc?.connectionState !== 'connected' && this.pc?.iceConnectionState !== 'connected' &&
            this.pc?.iceConnectionState !== 'completed') this.release();
      }, 160);
    }
    return true;
  }

  send(candidate: string, transmit: (encoded: string) => void, fail: (error: unknown) => void) {
    const send = () => {
      try { transmit(candidate); } catch (error) { fail(error); }
    };
    // All local candidates have already passed tryCandidate.
    if (!this.preferred || !this.defer(JSON.parse(candidate).candidate, send)) send();
  }

  async add(pc: RTCPeerConnection, candidate: RTCIceCandidateInit, onApplied?: () => void) {
    const apply = async () => {
      if (await applyRemoteCandidate(pc, candidate)) onApplied?.();
    };
    if (!this.defer(candidate.candidate, () => void apply())) await apply();
  }

  close() {
    clearTimeout(this.timer);
    this.queue.length = 0;
    this.released = true;
  }
}
