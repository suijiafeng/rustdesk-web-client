import { sameIcePath } from './webrtc/transport';
import { useSyncExternalStore } from 'react';
import type { DiagnosticsSummary } from './diagnostics';
import { recordDiagnosticSample, type DiagnosticSample } from './diagnosticTrends';
import type { GatewayVideoStats, IcePath } from './protocol';
import type { StreamActivityState } from './stats';

export interface SessionStats {
  codec: string;
  width: number;
  height: number;
  fps: number;
  rxFps: number;
  renderFps: number;
  decodeQueueSize: number;
  inFlightFrames?: number;
  oldestFrameAgeMs?: number;
  decodeLatencyMs?: number;
  effectiveFps?: number;
  requestedQualityRatio?: number;
  targetQualityRatio?: number;
  delayMs: number;
  bitrate: number;
  targetBitrate?: number;
  decoded: number;
  dropped: number;
  streamState: StreamActivityState;
}

export const EMPTY_STATS: SessionStats = {
  codec: '—', width: 0, height: 0, fps: 0, rxFps: 0, renderFps: 0,
  decodeQueueSize: 0, delayMs: 0, bitrate: 0, decoded: 0, dropped: 0, streamState: 'waiting',
  inFlightFrames: 0, oldestFrameAgeMs: 0, decodeLatencyMs: 0, effectiveFps: 0,
  requestedQualityRatio: undefined, targetQualityRatio: undefined, targetBitrate: undefined,
};
export type VideoLayout = Pick<SessionStats, 'width' | 'height' | 'codec'>;

export function createSessionStatsStore() {
  let stats = EMPTY_STATS;
  let layout: VideoLayout = { width: stats.width, height: stats.height, codec: stats.codec };
  const subscribers = new Set<() => void>();
  const layoutSubscribers = new Set<() => void>();
  const subscribeTo = (listeners: Set<() => void>) => (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  return {
    getSnapshot: () => stats,
    getLayoutSnapshot: () => layout,
    subscribe: subscribeTo(subscribers),
    subscribeLayout: subscribeTo(layoutSubscribers),
    setStats(update: SessionStats | ((previous: SessionStats) => SessionStats)): void {
      const next = typeof update === 'function' ? update(stats) : update;
      if ((Object.keys(EMPTY_STATS) as Array<keyof SessionStats>).every(key => next[key] === stats[key])) return;
      stats = next;
      if (layout.width !== next.width || layout.height !== next.height || layout.codec !== next.codec) {
        layout = { width: next.width, height: next.height, codec: next.codec };
        layoutSubscribers.forEach(notify => notify());
      }
      subscribers.forEach(notify => notify());
    },
  };
}

export type SessionStatsStore = ReturnType<typeof createSessionStatsStore>;

export function useSessionStats(store: SessionStatsStore): SessionStats {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

// Cumulative times from the start of this login attempt, on the page clock.
interface ConnectionTimings {
  loginMs?: number;
  firstPaintMs?: number;
  readyMs?: number;
}

export interface TelemetrySnapshot {
  samples: readonly DiagnosticSample[];
  timings?: ConnectionTimings;
  rtt: number;
  pacingRtt: number;
  gatewayVideo?: GatewayVideoStats;
  icePath?: IcePath;
  mediaTransport?: 'ws' | 'webrtc';
  diagSummary: DiagnosticsSummary;
}

export interface TelemetryBadgeSnapshot {
  rtt: number;
  recovering: boolean;
  avgRttMs: number | null;
  currentRttMs: number | null;
  packetLossPct: number;
  jitterMs: number | null;
}

function diagnosticsSummariesEqual(a: DiagnosticsSummary, b: DiagnosticsSummary): boolean {
  if (
    a.latestProbe?.seq !== b.latestProbe?.seq ||
    a.latestProbe?.sentAt !== b.latestProbe?.sentAt ||
    !Object.is(a.currentRttMs, b.currentRttMs) ||
    !Object.is(a.avgRttMs, b.avgRttMs) ||
    !Object.is(a.minRttMs, b.minRttMs) ||
    !Object.is(a.maxRttMs, b.maxRttMs) ||
    !Object.is(a.jitterMs, b.jitterMs) ||
    a.windowSent !== b.windowSent ||
    a.windowReceived !== b.windowReceived ||
    a.windowLost !== b.windowLost ||
    a.inFlight !== b.inFlight ||
    !Object.is(a.packetLossPct, b.packetLossPct) ||
    a.totalSent !== b.totalSent ||
    a.totalReceived !== b.totalReceived ||
    a.totalLost !== b.totalLost ||
    a.health !== b.health ||
    a.history.length !== b.history.length
  ) {
    return false;
  }
  for (let i = 0; i < a.history.length; i++) {
    const left = a.history[i];
    const right = b.history[i];
    if (left.seq !== right.seq || !Object.is(left.rttMs, right.rttMs) || left.lost !== right.lost) {
      return false;
    }
  }
  return true;
}

export function createTelemetryStore(initialDiagSummary: DiagnosticsSummary) {
  const statsStore = createSessionStatsStore();
  let connectionStart: number | undefined;
  let snapshot: TelemetrySnapshot = {
    samples: [],
    rtt: 0,
    pacingRtt: 0,
    gatewayVideo: undefined,
    mediaTransport: undefined,
    diagSummary: initialDiagSummary,
  };
  let linkSnapshot: TelemetryBadgeSnapshot = {
    rtt: 0,
    recovering: false,
    avgRttMs: null,
    currentRttMs: null,
    packetLossPct: 0,
    jitterMs: null,
  };
  let badgeSnapshot: TelemetryBadgeSnapshot = {
    rtt: 0,
    recovering: false,
    avgRttMs: initialDiagSummary.avgRttMs,
    currentRttMs: initialDiagSummary.currentRttMs,
    packetLossPct: initialDiagSummary.packetLossPct,
    jitterMs: initialDiagSummary.jitterMs,
  };
  const subscribers = new Set<() => void>();
  const rttSubscribers = new Set<() => void>();
  const linkSubscribers = new Set<() => void>();
  const badgeSubscribers = new Set<() => void>();
  const subscribeTo = (listeners: Set<() => void>) => (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const notifyAll = () => { subscribers.forEach(notify => notify()); };
  const notifyRtt = () => { rttSubscribers.forEach(notify => notify()); };
  const syncDerived = () => {
    const nextRtt = snapshot.rtt;
    const nextRecovering = Boolean(snapshot.gatewayVideo?.recovering);
    if (!Object.is(nextRtt, linkSnapshot.rtt) || nextRecovering !== linkSnapshot.recovering) {
      linkSnapshot = {
        rtt: nextRtt,
        recovering: nextRecovering,
        avgRttMs: null,
        currentRttMs: null,
        packetLossPct: 0,
        jitterMs: null,
      };
      linkSubscribers.forEach(notify => notify());
    }
    const diag = snapshot.diagSummary;
    if (
      !Object.is(nextRtt, badgeSnapshot.rtt) ||
      nextRecovering !== badgeSnapshot.recovering ||
      !Object.is(diag.avgRttMs, badgeSnapshot.avgRttMs) ||
      !Object.is(diag.currentRttMs, badgeSnapshot.currentRttMs) ||
      !Object.is(diag.packetLossPct, badgeSnapshot.packetLossPct) ||
      !Object.is(diag.jitterMs, badgeSnapshot.jitterMs)
    ) {
      badgeSnapshot = {
        rtt: nextRtt,
        recovering: nextRecovering,
        avgRttMs: diag.avgRttMs,
        currentRttMs: diag.currentRttMs,
        packetLossPct: diag.packetLossPct,
        jitterMs: diag.jitterMs,
      };
      badgeSubscribers.forEach(notify => notify());
    }
  };
  return {
    statsStore,
    getSnapshot: () => snapshot,
    getRttSnapshot: () => snapshot.rtt,
    getLinkSnapshot: () => linkSnapshot,
    getBadgeSnapshot: () => badgeSnapshot,
    subscribe: subscribeTo(subscribers),
    subscribeRtt: subscribeTo(rttSubscribers),
    subscribeLink: subscribeTo(linkSubscribers),
    subscribeBadge: subscribeTo(badgeSubscribers),
    beginConnection(startedAt: number): void {
      connectionStart = startedAt;
      snapshot = { ...snapshot, timings: {} };
      notifyAll();
    },
    markConnection(stage: keyof ConnectionTimings, at: number): void {
      if (connectionStart === undefined || !Number.isFinite(at) || at < connectionStart ||
          snapshot.timings?.[stage] !== undefined) return;
      const timings = { ...snapshot.timings, [stage]: Math.round(at - connectionStart) };
      snapshot = { ...snapshot, timings };
      notifyAll();
    },
    setRtt(update: number | ((previous: number) => number), pacingMs?: number): void {
      const next = typeof update === 'function' ? update(snapshot.rtt) : update;
      const pacingRtt = pacingMs ?? next;
      const changed = next !== snapshot.rtt;
      if (!changed && pacingRtt === snapshot.pacingRtt) return;
      snapshot = { ...snapshot, rtt: next, pacingRtt };
      syncDerived();
      if (changed) notifyRtt();
      notifyAll();
    },
    setGatewayVideo(
      update: GatewayVideoStats | undefined | ((previous: GatewayVideoStats | undefined) => GatewayVideoStats | undefined),
    ): void {
      const next = typeof update === 'function' ? update(snapshot.gatewayVideo) : update;
      if (next === snapshot.gatewayVideo) return;
      snapshot = { ...snapshot, gatewayVideo: next };
      syncDerived();
      notifyAll();
    },
    setDiagSummary(update: DiagnosticsSummary | ((previous: DiagnosticsSummary) => DiagnosticsSummary)): void {
      const next = typeof update === 'function' ? update(snapshot.diagSummary) : update;
      if (next === snapshot.diagSummary || diagnosticsSummariesEqual(snapshot.diagSummary, next)) return;
      const samples = recordDiagnosticSample(snapshot.samples, statsStore.getSnapshot(), next);
      snapshot = { ...snapshot, diagSummary: next, samples };
      syncDerived();
      notifyAll();
    },
    setIcePath(path?: IcePath): void {
      const prev = snapshot.icePath;
      if (sameIcePath(prev, path) && prev?.alternateFamily === path?.alternateFamily) return;
      snapshot = { ...snapshot, icePath: path };
      notifyAll();
    },
    setMediaTransport(kind: 'ws' | 'webrtc' | undefined): void {
      if (snapshot.mediaTransport === kind) return;
      snapshot = { ...snapshot, mediaTransport: kind };
      notifyAll();
    },
  };
}

export type TelemetryStore = ReturnType<typeof createTelemetryStore>;

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_TELEMETRY = () => null;

export function useTelemetry(store?: TelemetryStore): TelemetrySnapshot | null {
  return useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    store ? store.getSnapshot : EMPTY_TELEMETRY,
    store ? store.getSnapshot : EMPTY_TELEMETRY,
  );
}

export function useTelemetryBadge(
  store: TelemetryStore | undefined,
  includeSummary: boolean,
): TelemetryBadgeSnapshot | null {
  return useSyncExternalStore(
    store ? (includeSummary ? store.subscribeBadge : store.subscribeLink) : NOOP_SUBSCRIBE,
    store ? (includeSummary ? store.getBadgeSnapshot : store.getLinkSnapshot) : EMPTY_TELEMETRY,
    store ? (includeSummary ? store.getBadgeSnapshot : store.getLinkSnapshot) : EMPTY_TELEMETRY,
  );
}
