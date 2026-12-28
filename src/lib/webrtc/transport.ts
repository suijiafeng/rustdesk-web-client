import type { IcePath, IpFamily, KnownWebRtcRoute } from '../protocol';

export const DIRECT_CANDIDATE_TYPES = new Set(['host', 'srflx', 'prflx']);

export const ROUTE_STATS_TIMEOUT_MS = 300;

export function sameIcePath(a?: IcePath, b?: IcePath) {
  return a?.family === b?.family && a?.protocol === b?.protocol && a?.lan === b?.lan;
}

interface Candidate {
  candidateType?: string;
  address?: string;
  ip?: string;
  protocol?: string;
  relayProtocol?: string;
}

export function addressFamily(address?: string): IpFamily | undefined {
  if (typeof address !== 'string' || !address) return;
  if (address.includes(':') && /^[a-f0-9:.]+$/i.test(address)) {
    try { new URL('http://[' + address + ']/'); return 'IPv6'; } catch { return; }
  }
  const parts = address.split('.');
  if (parts.length === 4 && parts.every(n => /^\d{1,3}$/.test(n) && Number(n) <= 255)) return 'IPv4';
}

// A private host pair on a matching prefix is a LAN hint, not proof of physical proximity.
function localPrefix(ip: string, family: IpFamily) {
  if (family === 'IPv4') {
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip)) return ip.slice(0, ip.lastIndexOf('.'));
  } else if (/^(f[cd]|fe[89ab])/i.test(ip)) {
    const [left, right] = ip.toLowerCase().split('::');
    const start = left.split(':');
    const end = right ? right.split(':') : [];
    return [...start, ...Array(8 - start.length - end.length).fill('0'), ...end]
      .slice(0, 4).map(n => parseInt(n, 16)).join(':');
  }
}

function protocol(value?: string) {
  switch (value?.toLowerCase()) {
    case 'tcp': case 'tls': return 'TCP';
    case 'udp': return 'UDP';
  }
}

// Never pass candidate addresses, IDs or raw stats into the session or UI.
function describePair(local?: Candidate, remote?: Candidate): IcePath {
  const a = local?.address || local?.ip;
  const b = remote?.address || remote?.ip;
  const left = addressFamily(a);
  const right = addressFamily(b);
  const family = left && right && left !== right ? undefined : left ?? right;
  const prefix = family && a && b && local?.candidateType === 'host' && remote?.candidateType === 'host'
    ? localPrefix(a, family) : undefined;
  const lan = !!(prefix && family && b && prefix === localPrefix(b, family));
  // For local TURN the browser-to-server hop can be TCP/TLS even when the
  // allocated candidate speaks UDP. Its server address family isn't exposed.
  if (local?.candidateType === 'relay') return { protocol: protocol(local.relayProtocol) };
  const outgoing = protocol(local?.protocol);
  const incoming = protocol(remote?.protocol);
  return { family, lan, protocol: outgoing && incoming && outgoing !== incoming ? undefined : outgoing ?? incoming };
}

interface CandidatePairStat {
  localCandidateId: string;
  remoteCandidateId: string;
  currentRoundTripTime?: number;
}

function findSelectedCandidatePair(stats: RTCStatsReport): CandidatePairStat | undefined {
  let selectedId: string | undefined;
  let nominatedPair: CandidatePairStat | undefined;
  let multipleNominations = false;
  stats.forEach(report => {
    if (report.type === 'transport' && report.selectedCandidatePairId) {
      selectedId = report.selectedCandidatePairId;
    } else if (report.type === 'candidate-pair' && report.nominated && report.state === 'succeeded') {
      if (nominatedPair) multipleNominations = true;
      nominatedPair = report;
    }
  });
  // Never infer a direct connection from an old nomination during an ICE switch.
  if (selectedId) return stats.get(selectedId);
  return multipleNominations ? undefined : nominatedPair;
}

export async function readSelectedTransport(
  pc: Pick<RTCPeerConnection, 'getStats'>,
  timeoutMs = ROUTE_STATS_TIMEOUT_MS,
): Promise<{ route?: KnownWebRtcRoute; path: IcePath; rttSeconds?: number } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const stats = await Promise.race([pc.getStats(), timeout]);
    if (!stats) return null;

    const selected = findSelectedCandidatePair(stats);
    if (!selected) return null;

    const local = stats.get(selected.localCandidateId);
    const remote = stats.get(selected.remoteCandidateId);
    const route = local?.candidateType === 'relay' || remote?.candidateType === 'relay' ? 'webrtc-relay'
      : DIRECT_CANDIDATE_TYPES.has(local?.candidateType) && DIRECT_CANDIDATE_TYPES.has(remote?.candidateType)
        ? 'webrtc-direct' : undefined;
    const path = describePair(local, remote);
    if (route === 'webrtc-direct' && path.family) {
      stats.forEach(report => {
        if (report.type !== 'candidate-pair' || report.state !== 'succeeded' || report === selected) return;
        const a = stats.get(report.localCandidateId);
        const b = stats.get(report.remoteCandidateId);
        if (!DIRECT_CANDIDATE_TYPES.has(a?.candidateType) || !DIRECT_CANDIDATE_TYPES.has(b?.candidateType)) return;
        const other = describePair(a, b);
        if (other.family && other.family !== path.family) path.alternateFamily = other.family;
      });
    }
    return { route, path, rttSeconds: selected.currentRoundTripTime };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
