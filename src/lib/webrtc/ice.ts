import { tryCandidate } from '../../../shared/webrtc';

// All modes share one deadline for the peer's answer, ICE and DataChannel setup.
export const WEBRTC_DIAL_TIMEOUT_MS = 12_000;

export interface WebRtcDialOptions {
  directOnly?: boolean;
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

export const DIRECT_CANDIDATE_TYPES = new Set(['host', 'srflx', 'prflx']);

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
