import type { StreamActivityState } from './stats';

export const PING_INTERVAL_MS = 1000;
export const PING_TIMEOUT_MS = 2500;
export const MAX_DIAGNOSTIC_SAMPLES = 30;
export const SILENT_LINK_TIMEOUT_MS = 4500;
export const SILENT_LINK_MIN_UNANSWERED = 3;
export const FAST_SILENT_LINK_TIMEOUT_MS = 2000;
export const FAST_SILENT_LINK_MIN_UNANSWERED = 2;
export const FAST_PROBE_WINDOW_MS = 6000;

export interface FastProbeWindow {
  armedAt: number;
  until: number;
}

export interface PingProbe {
  seq: number;
  sentAt: number;
  rttMs: number | null;
  lost: boolean;
}

export interface DiagnosticsState {
  probes: PingProbe[];
  totalSent: number;
  totalReceived: number;
  totalLost: number;
  lastPongAt: number | null;
  /** Timestamps of trailing unanswered probes carried across a quality-window reset. */
  carriedUnansweredAt?: number[];
}

export type LinkHealth = 'waiting' | 'good' | 'fair' | 'poor';

export interface DiagnosticsSummary {
  /** The current probe can be pending. Sequence numbers survive quality-window resets. */
  latestProbe?: Pick<PingProbe, 'seq' | 'sentAt'>;
  currentRttMs: number | null;
  avgRttMs: number | null;
  minRttMs: number | null;
  maxRttMs: number | null;
  jitterMs: number | null;
  windowSent: number;
  windowReceived: number;
  windowLost: number;
  inFlight: number;
  packetLossPct: number;
  totalSent: number;
  totalReceived: number;
  totalLost: number;
  health: LinkHealth;
  history: Array<{ seq: number; rttMs: number | null; lost: boolean }>;
}

export function createDiagnosticsState(): DiagnosticsState {
  return {
    probes: [],
    totalSent: 0,
    totalReceived: 0,
    totalLost: 0,
    lastPongAt: null,
  };
}

export function recordPingSent(
  state: DiagnosticsState,
  seq: number,
  nowMs: number,
  maxSamples = MAX_DIAGNOSTIC_SAMPLES,
): DiagnosticsState {
  const nextProbes = [
    ...state.probes,
    { seq, sentAt: nowMs, rttMs: null, lost: false },
  ];
  const trimmed =
    nextProbes.length > maxSamples
      ? nextProbes.slice(nextProbes.length - maxSamples)
      : nextProbes;

  return {
    ...state,
    probes: trimmed,
    totalSent: state.totalSent + 1,
  };
}

export function recordPongReceived(
  state: DiagnosticsState,
  seq: number,
  nowMs: number,
): DiagnosticsState {
  let matched = false;
  let newlyLost = 0;

  const nextProbes = state.probes.map((probe) => {
    if (probe.seq === seq) {
      if (probe.rttMs !== null || probe.lost) {
        return probe;
      }
      matched = true;
      const rtt = Math.max(0, Math.round((nowMs - probe.sentAt) * 10) / 10);
      return { ...probe, rttMs: rtt, lost: false };
    }
    // Over an ordered WebSocket stream, any unanswered earlier probe skipped by a newer pong is lost
    if (probe.seq < seq && probe.rttMs === null && !probe.lost) {
      newlyLost += 1;
      return { ...probe, lost: true };
    }
    return probe;
  });

  // An unknown sequence (e.g. a closed panel's reply) cannot settle or
  // invalidate probes in the current window.
  if (!matched) return state;

  const next: DiagnosticsState = {
    ...state,
    probes: nextProbes,
    totalReceived: state.totalReceived + 1,
    totalLost: state.totalLost + newlyLost,
    lastPongAt: nowMs,
  };
  delete next.carriedUnansweredAt;
  return next;
}

/**
 * Clears RTT and route-quality sample history for a new network path while
 * preserving cumulative counters and trailing unanswered probe timestamps so
 * silent-link timeout detection is not reset back to zero across handoffs.
 * Trailing in-flight probes are moved into `carriedUnansweredAt` rather than
 * left in `probes` so pre-switch losses cannot pollute the new route's quality window.
 */
export function resetQualityWindow(
  state: DiagnosticsState,
  lastInboundAtMs?: number,
): DiagnosticsState {
  const minSentAt = lastInboundAtMs === undefined ? -Infinity : lastInboundAtMs - 1;
  const trailingUnansweredAt: number[] = [];
  let sawAnswered = false;
  for (let i = state.probes.length - 1; i >= 0; i--) {
    const probe = state.probes[i];
    if (probe.rttMs !== null) {
      sawAnswered = true;
      break;
    }
    if (probe.sentAt >= minSentAt) {
      trailingUnansweredAt.push(probe.sentAt);
    }
  }
  trailingUnansweredAt.reverse();
  const priorUnansweredAt = sawAnswered
    ? []
    : (state.carriedUnansweredAt ?? []).filter((ts) => ts >= minSentAt);
  const carriedUnansweredAt = [...priorUnansweredAt, ...trailingUnansweredAt].slice(-MAX_DIAGNOSTIC_SAMPLES);
  return {
    probes: [],
    totalSent: state.totalSent,
    totalReceived: state.totalReceived,
    totalLost: state.totalLost,
    lastPongAt: state.lastPongAt,
    ...(carriedUnansweredAt.length > 0 ? { carriedUnansweredAt } : {}),
  };
}

export type ProbeTickAction = 'normal' | 'brief-stall' | 'sleep-reset';

/**
 * Classifies an elapsed probe-interval gap so a single brief GC or network-switch
 * stall defers silent-link checks for queued inbound messages to drain, while
 * repeated stalls without new inbound traffic cannot suppress detection forever.
 */
export function evaluateProbeTickGap(params: {
  tickGapMs: number;
  lastInboundAtMs: number;
  deferredInboundAt: number | null;
}): {
  action: ProbeTickAction;
  skipSilentCheck: boolean;
  deferredInboundAt: number | null;
} {
  const { tickGapMs, lastInboundAtMs, deferredInboundAt } = params;
  if (tickGapMs > SILENT_LINK_TIMEOUT_MS) {
    return { action: 'sleep-reset', skipSilentCheck: false, deferredInboundAt: null };
  }
  if (tickGapMs > PING_TIMEOUT_MS) {
    const canDefer = deferredInboundAt === null || lastInboundAtMs > deferredInboundAt;
    return {
      action: 'brief-stall',
      skipSilentCheck: canDefer,
      deferredInboundAt: canDefer ? lastInboundAtMs : deferredInboundAt,
    };
  }
  return { action: 'normal', skipSilentCheck: false, deferredInboundAt: null };
}

export function armFastProbeWindow(
  nowMs: number,
  durationMs = FAST_PROBE_WINDOW_MS,
): FastProbeWindow {
  return { armedAt: nowMs, until: nowMs + durationMs };
}

/**
 * Computes active silent-link thresholds during a network-switch fast-probe window.
 * Gives the immediate post-switch probe one ping interval before tightening thresholds
 * so surviving links (e.g. VPN/TURN handoffs) are not dropped before they can reply.
 */
export function resolveSilentLinkThresholds(
  fastProbe: FastProbeWindow | null,
  state: DiagnosticsState,
  nowMs: number,
): { timeoutMs: number; minUnanswered: number; active: boolean } {
  const normal = {
    timeoutMs: SILENT_LINK_TIMEOUT_MS,
    minUnanswered: SILENT_LINK_MIN_UNANSWERED,
    active: false,
  };
  if (!fastProbe) return normal;
  if (state.lastPongAt !== null && state.lastPongAt >= fastProbe.armedAt) return normal;
  if (nowMs >= fastProbe.until) return normal;
  if (nowMs < fastProbe.armedAt + PING_INTERVAL_MS) {
    return { ...normal, active: true };
  }
  return {
    timeoutMs: FAST_SILENT_LINK_TIMEOUT_MS,
    minUnanswered: FAST_SILENT_LINK_MIN_UNANSWERED,
    active: true,
  };
}

export function sweepTimeouts(
  state: DiagnosticsState,
  nowMs: number,
  timeoutMs = PING_TIMEOUT_MS,
): DiagnosticsState {
  let newlyLost = 0;
  const nextProbes = state.probes.map((probe) => {
    if (probe.rttMs === null && !probe.lost && nowMs - probe.sentAt >= timeoutMs) {
      newlyLost += 1;
      return { ...probe, lost: true };
    }
    return probe;
  });

  if (newlyLost === 0) return state;

  return {
    ...state,
    probes: nextProbes,
    totalLost: state.totalLost + newlyLost,
  };
}

export function classifyLinkHealth(
  avgRttMs: number | null,
  packetLossPct: number,
  jitterMs: number | null,
): LinkHealth {
  if (avgRttMs === null && packetLossPct === 0) return 'waiting';
  if (packetLossPct >= 5 || (avgRttMs !== null && avgRttMs >= 200) || (jitterMs !== null && jitterMs >= 50)) {
    return 'poor';
  }
  if (packetLossPct > 0 || (avgRttMs !== null && avgRttMs >= 80) || (jitterMs !== null && jitterMs >= 20)) {
    return 'fair';
  }
  return 'good';
}

export const healthLabelKeys = {
  waiting: 'diagQualityWaiting', good: 'diagQualityGood', fair: 'diagQualityFair',
  poor: 'diagQualityPoor', recovering: 'diagRecovering',
} as const;

/** Gateway probes can remain fast while video from the host is delayed.
 * Use the worse signal, without adding round trips that may overlap. */
export function connectionHealth(
  reportedMs: number,
  probes: Pick<DiagnosticsSummary, 'avgRttMs' | 'currentRttMs' | 'packetLossPct' | 'jitterMs'> | undefined,
  video: {
    inFlightFrames?: number;
    oldestFrameAgeMs?: number;
    decodeLatencyMs?: number;
    streamState: StreamActivityState;
  } | null,
  recovering = false,
): LinkHealth | 'recovering' {
  if (recovering || ((video?.inFlightFrames ?? 0) > 0 && (video?.oldestFrameAgeMs ?? 0) >= 200)) {
    return 'recovering';
  }
  const remote = Number.isFinite(reportedMs) && reportedMs > 0 ? reportedMs : null;
  const samples = [remote, probes?.avgRttMs, probes?.currentRttMs].filter((ms): ms is number => ms != null);
  const delay = samples.length ? Math.max(...samples) : null;
  const link = classifyLinkHealth(delay, probes?.packetLossPct ?? 0, probes?.jitterMs ?? null);
  const decodeMs = video?.streamState === 'waiting' ? 0 : video?.decodeLatencyMs ?? 0;
  if (decodeMs >= 100 || link === 'poor') return 'poor';
  if (decodeMs >= 50 || link === 'fair') return 'fair';
  return link;
}

export function computeDiagnosticsSummary(
  state: DiagnosticsState,
  nowMs: number,
  timeoutMs = PING_TIMEOUT_MS,
): DiagnosticsSummary {
  const swept = sweepTimeouts(state, nowMs, timeoutMs);
  const rtts: number[] = [];
  let windowReceived = 0;
  let windowLost = 0;
  let inFlight = 0;

  for (const probe of swept.probes) {
    if (probe.rttMs !== null) {
      rtts.push(probe.rttMs);
      windowReceived += 1;
    } else if (probe.lost) {
      windowLost += 1;
    } else {
      inFlight += 1;
    }
  }

  const settled = windowReceived + windowLost;
  const packetLossPct =
    settled > 0 ? Math.round((windowLost / settled) * 1000) / 10 : 0;

  const currentRttMs = rtts.length > 0 ? rtts[rtts.length - 1] : null;
  const avgRttMs =
    rtts.length > 0
      ? Math.round((rtts.reduce((acc, v) => acc + v, 0) / rtts.length) * 10) / 10
      : null;
  const minRttMs = rtts.length > 0 ? Math.min(...rtts) : null;
  const maxRttMs = rtts.length > 0 ? Math.max(...rtts) : null;

  let jitterMs: number | null = null;
  if (rtts.length >= 2) {
    let deltaSum = 0;
    for (let i = 1; i < rtts.length; i++) {
      deltaSum += Math.abs(rtts[i] - rtts[i - 1]);
    }
    jitterMs = Math.round((deltaSum / (rtts.length - 1)) * 10) / 10;
  }

  const history = swept.probes
    .filter((p) => p.rttMs !== null || p.lost)
    .slice(-24)
    .map((p) => ({ seq: p.seq, rttMs: p.rttMs, lost: p.lost }));

  return {
    latestProbe: swept.probes.at(-1),
    currentRttMs,
    avgRttMs,
    minRttMs,
    maxRttMs,
    jitterMs,
    windowSent: swept.probes.length,
    windowReceived,
    windowLost,
    inFlight,
    packetLossPct,
    totalSent: swept.totalSent,
    totalReceived: swept.totalReceived,
    totalLost: swept.totalLost,
    health: classifyLinkHealth(avgRttMs, packetLossPct, jitterMs),
    history,
  };
}

/**
 * Detects a half-open / silent-blackhole link where outbound probes keep going
 * unanswered and zero inbound traffic has arrived for `timeoutMs`.
 * Requires either an endpoint guaranteed to reply (gateway WebSocket) or at least
 * one prior pong so legacy peers that ignore test_delay are never falsely dropped.
 */
export function isSilentLinkStalled(params: {
  state: DiagnosticsState;
  nowMs: number;
  lastInboundAtMs: number;
  peerAnswersPings: boolean;
  timeoutMs?: number;
  minUnanswered?: number;
}): boolean {
  const {
    state,
    nowMs,
    lastInboundAtMs,
    peerAnswersPings,
    timeoutMs = SILENT_LINK_TIMEOUT_MS,
    minUnanswered = SILENT_LINK_MIN_UNANSWERED,
  } = params;
  if (!peerAnswersPings && state.totalReceived === 0) return false;
  if (nowMs - lastInboundAtMs < timeoutMs) return false;
  let unanswered = 0;
  let sawAnswered = false;
  for (let i = state.probes.length - 1; i >= 0; i--) {
    const probe = state.probes[i];
    if (probe.rttMs !== null) {
      sawAnswered = true;
      break;
    }
    if (probe.sentAt >= lastInboundAtMs - 1) unanswered++;
  }
  if (!sawAnswered && state.carriedUnansweredAt) {
    for (const sentAt of state.carriedUnansweredAt) {
      if (sentAt >= lastInboundAtMs - 1) unanswered++;
    }
  }
  return unanswered >= minUnanswered;
}
