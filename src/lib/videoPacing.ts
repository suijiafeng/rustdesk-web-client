import { VIDEO_QUEUE_LIMIT_BYTES, VIDEO_RESUME_BYTES } from '../../shared/videoBuffer';
import type { DiagnosticsSummary } from './diagnostics';
import type { QualityLevel } from './protocol';
import type { RxFrameSample, VideoDelivery } from './stats';

/** Receiver-side FPS and quality feedback. Times use the browser's monotonic clock only. */
export interface VideoPacingSample {
  nowMs: number;
  visible: boolean;
  decodedCount: number;
  inFlightFrames: number;
  oldestFrameAgeMs: number;
  decodeLatencyMs: number;
  backlogRecoveryCount: number;
  networkRttMs?: number;
  networkProbes?: DiagnosticsSummary['history'];
  networkDroppedFrames?: number;
  networkRecovering?: boolean;
  networkQueuedBytes?: number;
  delivery?: VideoDelivery;
  deliveryLagMs?: number;
  mobile?: boolean;
  confirmedFrameLag?: boolean;
  motion?: boolean;
  waitingForKey?: boolean;
}

type Pressure = 'decoder' | 'network';

export interface VideoPacingState {
  targetFps: number;
  effectiveFps: number;
  targetQuality?: QualityLevel;
  effectiveQuality?: QualityLevel;
  targetCustomQuality?: number;
  effectiveCustomQuality?: number;
  startedAt: number | null;
  lastSampleAt: number | null;
  lastDecodedCount: number;
  lastProgressAt: number | null;
  pressureSince: number | null;
  pressureReason?: Pressure;
  lastReduction?: Pressure;
  baselineRttMs: number | null;
  rttAtReduction: number | null;
  deliveryLagReduced?: boolean;
  rttPlateau?: { since: number; min: number; max: number };
  consumedProbeSeq?: number;
  lastNetworkDropAt: number | null;
  lastNetworkUpgradeAt: number | null;
  networkRecoveryMs: number;
  healthySince: number | null;
  lastAdjustmentAt: number;
  lastBacklogRecoveryCount: number | null;
  recentRecoveryTimes: number[];
  lastNetworkDroppedFrames: number | null;
  motion?: { cap: number; decodedAtStart: number };
  refreshDueAt?: number;
  lastQualityRefreshAt?: number;
}

export interface VideoPacingResult {
  state: VideoPacingState;
  fps?: number;
  quality?: QualityLevel;
  customQuality?: number;
  reason?: Pressure;
  refresh?: boolean;
}

const OVERLOAD_CONFIRM_MS = 750;
const NETWORK_QUEUE_ONLY_CONFIRM_MS = 1500;
const ADJUSTMENT_COOLDOWN_MS = 2000;
const URGENT_CONFIRM_MS = 500;
const URGENT_QUALITY_COOLDOWN_MS = 1000;
const NETWORK_RECOVERY_MS = 4000;
const MAX_NETWORK_RECOVERY_MS = 16000;
const MIN_MEASURED_QUEUE_BYTES = 32 * 1024;
const QUEUE_DELAY_MS = 250;
// Reserve part of a 100ms interaction budget for capture, decoding and display.
const MOBILE_LAG_MS = 50;
const DELIVERY_GROWTH_MS = 150;
const DECODER_RECOVERY_MS = 8000;
const ACTIVITY_WINDOW_MS = 1000;
const COLD_START_GRACE_MS = 2000;
const REPEATED_RECOVERY_WINDOW_MS = 4000;
const MIN_RTT_INCREASE_MS = 100;
const PROBE_JITTER_MS = 50;
const RTT_REBASE_MS = 15_000;
const REFRESH_GRACE_MS = 750;
const REFRESH_COOLDOWN_MS = 5000;
// RustDesk Quality::ratio (libs/scrap/src/common/codec.rs), in percent.
// Use these only to size temporary reductions. Restore the actual preset on recovery.
const PRESET_RATIO = { low: 50, balanced: 67, best: 150 };
const MIN_CUSTOM_QUALITY = 20;

/** Check the actual arrivals, not repeated timer samples of one late frame. */
export function hasMobileDeliveryPressure(state: VideoPacingState, frames: readonly RxFrameSample[]): boolean {
  const last = frames.at(-1);
  if (!last || last.lagMs === undefined || last.lagMs < MOBILE_LAG_MS) return false;
  const cooldown = last.lagMs >= QUEUE_DELAY_MS ? URGENT_QUALITY_COOLDOWN_MS : ADJUSTMENT_COOLDOWN_MS;
  if (state.deliveryLagReduced || last.ts - state.lastAdjustmentAt < cooldown ||
      qualityRatio(state.effectiveQuality, state.effectiveCustomQuality) <= MIN_CUSTOM_QUALITY) return false;
  for (let i = frames.length - 2; i >= Math.max(0, frames.length - 16); i--) {
    const { ts, lagMs } = frames[i];
    const span = last.ts - ts;
    // Ignore sparse updates, a single burst, and a queue already draining.
    if (span > 180 || lagMs === undefined || lagMs < MOBILE_LAG_MS || lagMs > last.lagMs + 10) return false;
    if (span >= 50 && i <= frames.length - 3) return true;
  }
  return false;
}

function clampCustomQuality(value: number | undefined): number {
  const n = Number.isFinite(value) ? Math.round(value!) : 50;
  return Math.min(200, Math.max(MIN_CUSTOM_QUALITY, Math.round(n / 2) * 2));
}

export function createVideoPacing(
  targetFps: number,
  targetQuality?: QualityLevel,
  targetCustomQuality?: number,
): VideoPacingState {
  const cap = Number.isFinite(targetFps) ? Math.max(5, Math.min(120, Math.round(targetFps))) : 30;
  const customCap = targetQuality === 'custom' ? clampCustomQuality(targetCustomQuality) : undefined;
  return {
    targetFps: cap, effectiveFps: cap,
    targetQuality, effectiveQuality: targetQuality,
    targetCustomQuality: customCap, effectiveCustomQuality: customCap,
    startedAt: null, lastSampleAt: null,
    lastDecodedCount: 0, lastProgressAt: null, pressureSince: null,
    healthySince: null, lastAdjustmentAt: -Infinity,
    lastBacklogRecoveryCount: null, recentRecoveryTimes: [],
    lastNetworkDroppedFrames: null, lastNetworkDropAt: null,
    lastNetworkUpgradeAt: null, networkRecoveryMs: NETWORK_RECOVERY_MS,
    baselineRttMs: null, rttAtReduction: null,
  };
}

// A drag may begin between samples. Leave the decoder throughput window intact.
export function startVideoMotion(state: VideoPacingState, decodedCount: number): VideoPacingResult | undefined {
  const ratio = qualityRatio(state.effectiveQuality, state.effectiveCustomQuality);
  if (state.motion || decodedCount <= 0 || ratio <= MIN_CUSTOM_QUALITY) return;
  const cap = reducedRatio(ratio, false);
  return {
    state: { ...state, motion: { cap, decodedAtStart: decodedCount }, refreshDueAt: undefined },
    fps: state.effectiveFps, quality: 'custom', customQuality: cap,
  };
}

export function advanceVideoPacing(
  previous: VideoPacingState,
  sample: VideoPacingSample,
): VideoPacingResult {
  const result = advanceAdaptivePacing(previous, sample);
  const { state } = result;
  const { nowMs, decodedCount } = sample;
  if (!sample.visible) {
    state.refreshDueAt = undefined;
    return result;
  }

  // Apply one temporary cap per gesture. Network feedback can go below it,
  // and releasing it must never undo an independent network reduction.
  const before = qualityRatio(previous.effectiveQuality, previous.effectiveCustomQuality);
  const current = qualityRatio(state.effectiveQuality, state.effectiveCustomQuality);
  if (sample.motion && !previous.motion) {
    state.motion = startVideoMotion(previous, decodedCount)?.state.motion;
  } else if (!sample.motion && !(state.pressureSince !== null && state.pressureReason === 'network')) {
    state.motion = undefined;
  }
  if (previous.motion || state.motion) {
    const oldRatio = Math.min(before, previous.motion?.cap ?? before);
    const newRatio = Math.min(current, state.motion?.cap ?? current);
    if (newRatio !== oldRatio) {
      result.fps = state.effectiveFps;
      result.quality = newRatio < current ? 'custom' : state.effectiveQuality;
      result.customQuality = newRatio < current ? newRatio : state.effectiveCustomQuality;
      if (newRatio > oldRatio && previous.motion && decodedCount > previous.motion.decodedAtStart) {
        state.refreshDueAt = nowMs + REFRESH_GRACE_MS;
      }
    } else if (result.quality !== undefined && state.effectiveFps === previous.effectiveFps) {
      // Network control took over at exactly the same ratio.
      return { state, reason: result.reason };
    }
  }

  // A static desktop may send nothing after a quality increase. Only the
  // final recovery step needs a refresh, and a natural frame cancels it.
  if (current > before && current === qualityRatio(state.targetQuality, state.targetCustomQuality) && !state.motion) {
    state.refreshDueAt = nowMs + REFRESH_GRACE_MS;
  }
  if (previous.refreshDueAt !== undefined) {
    if (sample.motion || decodedCount !== previous.lastDecodedCount || sample.waitingForKey ||
        sample.inFlightFrames || state.pressureSince !== null || result.reason ||
        sample.networkRecovering || sample.networkQueuedBytes || state.startedAt === nowMs) {
      state.refreshDueAt = undefined;
    } else if (nowMs >= previous.refreshDueAt) {
      state.refreshDueAt = undefined;
      if (nowMs - (previous.lastQualityRefreshAt ?? -Infinity) >= REFRESH_COOLDOWN_MS) {
        result.refresh = true;
        state.lastQualityRefreshAt = nowMs;
      }
    }
  }
  return result;
}

// A single RTT spike can produce two large deltas. Require three in a row,
// or two lost probes among the last three with evidence the peer answers pings.
function consumeProbePressure(state: VideoPacingState, probes: VideoPacingSample['networkProbes']): boolean {
  const latest = probes?.at(-1);
  if (!probes || !latest || latest.seq <= (state.consumedProbeSeq ?? 0)) return false;
  const recent = probes.slice(-4).filter(p => p.seq > (state.consumedProbeSeq ?? 0));
  const loss = recent.some(p => p.rttMs !== null) && recent.slice(-3).filter(p => p.lost).length >= 2;
  const jitter = recent.length === 4 && recent.every(({ rttMs }, i) => {
    if (i === 0) return true;
    const before = recent[i - 1].rttMs;
    return before !== null && rttMs !== null && Math.abs(rttMs - before) >= PROBE_JITTER_MS;
  });
  if (!loss && !jitter) return false;
  // The video controller runs more often than probes. Never reuse a bad
  // window to cut quality again, even after the adjustment cooldown expires.
  state.consumedProbeSeq = latest.seq;
  return true;
}

function advanceAdaptivePacing(
  previous: VideoPacingState,
  sample: VideoPacingSample,
): VideoPacingResult {
  const { nowMs, decodedCount, inFlightFrames, oldestFrameAgeMs, decodeLatencyMs } = sample;
  // Only consecutive, healthy samples may extend the RTT observation window.
  const state: VideoPacingState = { ...previous, rttPlateau: undefined };
  const freshOutput = decodedCount > previous.lastDecodedCount;
  const clockGap = previous.lastSampleAt !== null &&
    (nowMs < previous.lastSampleAt || nowMs - previous.lastSampleAt > 1500);
  state.lastSampleAt = nowMs;
  state.lastDecodedCount = decodedCount;
  state.startedAt ??= nowMs;
  const recoveryCount = sample.backlogRecoveryCount;
  const newRecoveries = previous.lastBacklogRecoveryCount === null
    ? 0 : Math.max(0, recoveryCount - previous.lastBacklogRecoveryCount);
  state.lastBacklogRecoveryCount = recoveryCount;
  const networkDrops = sample.networkDroppedFrames;
  const newNetworkDrops = networkDrops !== undefined && previous.lastNetworkDroppedFrames !== null
    ? Math.max(0, networkDrops - previous.lastNetworkDroppedFrames)
    : 0;
  state.lastNetworkDroppedFrames = networkDrops ?? previous.lastNetworkDroppedFrames ?? 0;

  // Never count background time or an idle scheduler gap as evidence of load/recovery.
  if (!sample.visible || clockGap || decodedCount < previous.lastDecodedCount ||
    (previous.lastBacklogRecoveryCount !== null && recoveryCount < previous.lastBacklogRecoveryCount)) {
    state.pressureSince = state.healthySince = state.lastProgressAt = null;
    state.recentRecoveryTimes = [];
    state.lastNetworkDroppedFrames = networkDrops ?? null;
    state.consumedProbeSeq = sample.networkProbes?.at(-1)?.seq;
    state.lastNetworkDropAt = state.baselineRttMs = state.rttAtReduction = null;
    state.deliveryLagReduced = false;
    state.lastNetworkUpgradeAt = null;
    state.networkRecoveryMs = NETWORK_RECOVERY_MS;
    state.startedAt = nowMs;
    return { state };
  }
  if (freshOutput) state.lastProgressAt = nowMs;
  const active = state.lastProgressAt !== null && nowMs - state.lastProgressAt <= ACTIVITY_WINDOW_MS;
  if (!active || previous.lastSampleAt === null) state.consumedProbeSeq = sample.networkProbes?.at(-1)?.seq;
  const probePressure = active && consumeProbePressure(state, sample.networkProbes);
  const warmingUp = decodedCount === 0 && nowMs - state.startedAt < COLD_START_GRACE_MS;
  state.recentRecoveryTimes = previous.recentRecoveryTimes
    .filter(time => nowMs - time <= REPEATED_RECOVERY_WINDOW_MS);
  for (let index = 0; index < Math.min(newRecoveries, 2); index++) state.recentRecoveryTimes.push(nowMs);
  state.recentRecoveryTimes = state.recentRecoveryTimes.slice(-2);
  // A successful keyframe recovery clears pending age/size. Repeated recoveries
  // are still overload, even when every 250ms sample catches a freshly empty codec.
  const repeatedRecovery = !warmingUp && state.recentRecoveryTimes.length >= 2;
  // Estimate sustainable throughput only while work is actually queued.
  // A lone slow keyframe or a quiet desktop says little about decoder speed.
  const elapsed = nowMs - (previous.lastSampleAt ?? nowMs);
  const outputs = decodedCount - previous.lastDecodedCount;
  const mobileDecodeFps = sample.mobile && elapsed >= 150 && elapsed <= 500 && outputs >= 3
    ? outputs * 1000 / elapsed : undefined;
  const slowMobileDecoder = mobileDecodeFps !== undefined && inFlightFrames >= 2 &&
    oldestFrameAgeMs >= MOBILE_LAG_MS && decodeLatencyMs >= MOBILE_LAG_MS &&
    mobileDecodeFps < state.effectiveFps;
  const decoderOverloaded = repeatedRecovery || slowMobileDecoder || (!warmingUp && inFlightFrames > 0 && (
    oldestFrameAgeMs >= 200 ||
    (inFlightFrames >= 4 && oldestFrameAgeMs >= 80) ||
    (freshOutput && inFlightFrames >= 2 && decodeLatencyMs >= 120)
  ));
  // Long-distance links can have a high but stable RTT. Look for extra
  // delay above this session's baseline, with a lower threshold for recovery.
  const rtt = sample.networkRttMs ?? 0;
  if (rtt > 0) state.baselineRttMs = Math.min(previous.baselineRttMs ?? rtt, rtt);
  const extraDelay = rtt - (state.baselineRttMs ?? 0);
  const delayThreshold = Math.max(MIN_RTT_INCREASE_MS, (state.baselineRttMs ?? 0) / 2);
  const delayHealthy = extraDelay < delayThreshold / 2;
  if (rtt > 0 && delayHealthy) state.rttAtReduction = null;
  // The 250ms sampler can read the same measurement many times. Without
  // queue or loss evidence, only back off again if delay keeps rising.
  const rttSlow = active && extraDelay >= delayThreshold &&
    (state.rttAtReduction === null || rtt >= state.rttAtReduction + delayThreshold / 2);
  const queued = sample.networkQueuedBytes ?? 0;
  // Throughput is content-dependent. Use it to estimate an actual backlog
  // in milliseconds, never to classify a low-bitrate static screen as slow.
  const bps = sample.delivery?.bitsPerSecond ?? 0;
  const measured = active && Number.isFinite(bps) && bps > 0;
  const queueMs = measured && queued >= MIN_MEASURED_QUEUE_BYTES ? queued * 8000 / bps : 0;
  // Discarding stale input can leave the decoder waiting for a key with
  // zero output. Delivery still requires a continuous, recent packet window.
  const growth = (active || sample.waitingForKey) && !decoderOverloaded
    ? sample.delivery?.delayGrowthMs ?? 0 : 0;
  const fallingBehind = growth >= DELIVERY_GROWTH_MS;
  // A queue can keep delivering at full FPS after a stall. Growth then
  // returns to zero even though every frame is late. Try one bitrate cut
  // per episode, without repeatedly penalizing a permanent route change.
  const lag = sample.deliveryLagMs;
  const lagThreshold = sample.mobile ? MOBILE_LAG_MS : QUEUE_DELAY_MS;
  if (lag !== undefined && lag < lagThreshold / 2) state.deliveryLagReduced = false;
  const delayed = lag !== undefined && lag >= lagThreshold;
  const ratio = qualityRatio(state.effectiveQuality, state.effectiveCustomQuality);
  const lateFrames = delayed && (freshOutput || (active && sample.confirmedFrameLag === true)) && !decoderOverloaded &&
    !state.deliveryLagReduced && ratio > MIN_CUSTOM_QUALITY;
  const networkSlow = rttSlow || lateFrames;
  const nearFull = queued >= VIDEO_QUEUE_LIMIT_BYTES * 0.75;
  const backlog = nearFull || (measured ? queueMs >= QUEUE_DELAY_MS : queued >= VIDEO_RESUME_BYTES);
  const repeatedDrops = newNetworkDrops > 0 && previous.lastNetworkDropAt !== null &&
    nowMs - previous.lastNetworkDropAt <= NETWORK_QUEUE_ONLY_CONFIRM_MS;
  if (newNetworkDrops > 0) state.lastNetworkDropAt = nowMs;
  const shedding = newNetworkDrops > 0 || (active && sample.networkRecovering === true);
  const networkOverloaded = fallingBehind || (!warmingUp && (shedding || backlog || networkSlow || probePressure));

  if (networkOverloaded || decoderOverloaded) {
    const reason = networkOverloaded ? 'network' : 'decoder';
    const urgent = networkOverloaded && (shedding || nearFull || (sample.mobile === true && lateFrames && lag >= QUEUE_DELAY_MS) ||
      (queueMs >= 2 * QUEUE_DELAY_MS && (fallingBehind || networkSlow)));
    const queueOnly = backlog && !networkSlow && !fallingBehind && queueMs < 2 * QUEUE_DELAY_MS;
    const confirmMs = urgent || lateFrames ? URGENT_CONFIRM_MS
      : queueOnly ? NETWORK_QUEUE_ONLY_CONFIRM_MS : OVERLOAD_CONFIRM_MS;
    const reduceQuality = networkOverloaded && ratio > MIN_CUSTOM_QUALITY;
    // Give each bitrate change time to drain the queue before cutting the frame rate.
    const cooldownMs = slowMobileDecoder && !networkOverloaded ? 750
      : urgent && reduceQuality ? URGENT_QUALITY_COOLDOWN_MS : ADJUSTMENT_COOLDOWN_MS;
    state.healthySince = null;
    if (state.pressureReason !== reason) state.pressureSince = null;
    state.pressureReason = reason;
    state.pressureSince ??= nowMs;
    const confirmed = networkOverloaded
      ? repeatedDrops || probePressure || (lateFrames && sample.confirmedFrameLag)
      : repeatedRecovery || slowMobileDecoder;
    if ((!confirmed && nowMs - state.pressureSince < confirmMs) ||
        nowMs - state.lastAdjustmentAt < cooldownMs) return { state };

    state.pressureSince = state.lastNetworkDropAt = null;
    state.recentRecoveryTimes = [];
    if (networkOverloaded && !delayHealthy) state.rttAtReduction = rtt;
    // If an upgrade promptly congested the link, wait longer before probing
    // again. Continuing loss at the same level cannot compound this penalty.
    if (state.lastNetworkUpgradeAt !== null) {
      state.networkRecoveryMs = networkOverloaded && nowMs - state.lastNetworkUpgradeAt <= NETWORK_RECOVERY_MS
        ? Math.min(MAX_NETWORK_RECOVERY_MS, state.networkRecoveryMs * 2) : NETWORK_RECOVERY_MS;
      state.lastNetworkUpgradeAt = null;
    }
    // Sending fewer bits helps a congested link. A backed-up local decoder
    // needs fewer frames, even when the user chose a high quality preset.
    if (reduceQuality) {
      if (delayed) state.deliveryLagReduced = true;
      state.lastReduction = reason;
      // During mobile motion the host is already encoding at the temporary cap.
      // Spending the one lag reduction on that same cap would change nothing.
      const applied = sample.mobile && sample.motion && state.motion && delayed
        ? Math.min(ratio, state.motion.cap) : ratio;
      return adjustQuality(state, nowMs, 'custom', reducedRatio(applied, urgent), reason);
    }

    // Leave headroom to drain queued work, but bound any single reduction.
    const limit = slowMobileDecoder && !networkOverloaded
      ? Math.max(state.effectiveFps / 4, mobileDecodeFps * 0.8) : Infinity;
    const fps = Math.max(5, Math.floor(Math.min(state.effectiveFps * 0.75, limit)));
    if (fps === state.effectiveFps) return { state };
    state.effectiveFps = fps;
    state.lastReduction = reason;
    state.lastAdjustmentAt = nowMs;
    return { state, fps, reason };
  }

  state.pressureSince = null;
  const recoveringNetwork = state.lastReduction === 'network';
  const target = qualityRatio(state.targetQuality, state.targetCustomQuality);
  const current = state.effectiveCustomQuality;
  const raiseQuality = current !== undefined && current < target;
  const step = recoveringNetwork ? Math.max(2, Math.ceil(state.effectiveFps / 4)) : 2;
  const nextFps = active ? Math.min(state.targetFps, state.effectiveFps + step) : state.effectiveFps;
  // A slow device can recover from 5 FPS if its decode time fits the next frame interval.
  const recoveryLatencyMs = sample.mobile && !recoveringNetwork
    ? Math.max(20, 950 / nextFps) : Math.max(80, 800 / nextFps);
  // A quiet desktop can restore quality between frames. Only recent decoder
  // output establishes enough headroom to raise the frame rate.
  const latestProbe = sample.networkProbes?.at(-1);
  // Some hosts never answer probes. Keep using decoder output in that case.
  const lostProbe = latestProbe?.lost && sample.networkProbes?.some(probe => probe.rttMs !== null);
  const networkLimited = raiseQuality || (recoveringNetwork && state.effectiveFps < state.targetFps);
  const quiet = !active && networkLimited && decodedCount > 0 && !inFlightFrames && !queued;
  const healthy = (quiet || (active && decodeLatencyMs < recoveryLatencyMs)) &&
    newRecoveries === 0 && inFlightFrames <= 1 && oldestFrameAgeMs < 80 && !sample.waitingForKey &&
    !sample.networkRecovering && !lostProbe && (measured ? queueMs < QUEUE_DELAY_MS / 2 : queued < MIN_MEASURED_QUEUE_BYTES) &&
    growth < DELIVERY_GROWTH_MS / 2;
  if (!healthy || (sample.motion && nextFps === state.effectiveFps)) {
    state.healthySince = null;
    return { state };
  }
  if (!delayHealthy) {
    // A route change can permanently raise the minimum RTT. Relearn it only
    // after a narrow, sustained plateau with no other signs of congestion.
    const prior = previous.rttPlateau;
    const min = Math.min(prior?.min ?? rtt, rtt);
    const max = Math.max(prior?.max ?? rtt, rtt);
    const plateau = prior && max - min < PROBE_JITTER_MS / 2
      ? { since: prior.since, min, max } : { since: nowMs, min: rtt, max: rtt };
    if (nowMs - plateau.since < RTT_REBASE_MS) {
      state.rttPlateau = plateau;
      state.healthySince = null;
      return { state };
    }
    state.baselineRttMs = plateau.min;
    state.rttAtReduction = null;
  }
  state.healthySince ??= nowMs;
  const networkWait = state.lastNetworkUpgradeAt === null ? state.networkRecoveryMs : NETWORK_RECOVERY_MS;
  const recoveryMs = recoveringNetwork ? networkWait : DECODER_RECOVERY_MS;
  if (nowMs - state.healthySince < recoveryMs) return { state };

  // Silence alone cannot confirm recovery. A new frame or a successful
  // latency reading can confirm it without restarting the whole window.
  if (quiet && !rtt && (latestProbe?.rttMs == null || latestProbe.seq <= (previous.consumedProbeSeq ?? 0))) {
    return { state };
  }
  if (recoveringNetwork && (nextFps > state.effectiveFps || raiseQuality)) {
    if (state.lastNetworkUpgradeAt !== null) state.networkRecoveryMs = NETWORK_RECOVERY_MS;
    state.lastNetworkUpgradeAt = nowMs;
  }
  if (nextFps > state.effectiveFps) {
    state.effectiveFps = nextFps;
    state.lastAdjustmentAt = state.healthySince = nowMs;
    return { state, fps: nextFps };
  }
  if (state.targetQuality && raiseQuality) {
    const next = current + (current < 50 ? 10 : 20);
    if (next >= target) return adjustQuality(state, nowMs, state.targetQuality, state.targetCustomQuality);
    return adjustQuality(state, nowMs, 'custom', next);
  }
  return { state };
}

function reducedRatio(ratio: number, urgent: boolean): number {
  return Math.max(MIN_CUSTOM_QUALITY, Math.floor(ratio * (urgent ? 0.5 : 0.75) / 2) * 2);
}

function qualityRatio(quality?: QualityLevel, custom?: number): number {
  if (!quality) return 0;
  return quality === 'custom' ? custom ?? MIN_CUSTOM_QUALITY : PRESET_RATIO[quality];
}

function adjustQuality(
  state: VideoPacingState, nowMs: number, quality: QualityLevel, customQuality?: number, reason?: Pressure,
): VideoPacingResult {
  state.effectiveQuality = quality;
  state.effectiveCustomQuality = customQuality;
  state.lastAdjustmentAt = nowMs;
  state.healthySince = reason ? null : nowMs;
  return { state, fps: state.effectiveFps, quality, customQuality, reason };
}
