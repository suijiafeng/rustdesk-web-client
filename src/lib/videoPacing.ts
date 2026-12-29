import { VIDEO_QUEUE_LIMIT_BYTES, VIDEO_RESUME_BYTES } from '../../shared/videoBuffer';
import type { DiagnosticsSummary } from './diagnostics';
import type { QualityLevel } from './protocol';
import type { RxFrameSample, VideoDelivery } from './stats';

/** Receiver-side FPS and quality feedback. Times use the browser's monotonic clock only. */
export interface VideoPacingSample {
  nowMs: number;
  visible: boolean;
  decodedCount: number;
  receivedCount?: number;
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
  upstreamFps?: number;
  motion?: boolean;
  waitingForKey?: boolean;
}

type Pressure = 'decoder' | 'network' | 'source';
type DelayPlateau = { since: number; min: number; max: number };

export interface VideoReduction {
  cause: 'decoder' | 'source' | 'drops' | 'queue' | 'growth' | 'lag' | 'rtt' | 'combined';
  fps?: number;
  quality?: number;
  at: number;
}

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
  lastReceivedCount?: number;
  lastProgressAt: number | null;
  pressureSince: number | null;
  pressureReason?: Pressure;
  lastReduction?: Pressure;
  sourceCapacityFps?: number;
  baselineRttMs: number | null;
  rttAtReduction: number | null;
  lagAtReductionMs?: number;
  lagPlateau?: DelayPlateau;
  rttPlateau?: DelayPlateau;
  consumedProbeSeq?: number;
  probeUntil?: number;
  queueBudgetMs?: number;
  queuedMs?: number;
  lastQueuedBytes?: number;
  queueAtReductionBytes?: number;
  lastCut?: VideoReduction;
  lastNetworkDropAt: number | null;
  lastNetworkUpgradeAt: number | null;
  networkRecoveryMs: number;
  healthySince: number | null;
  lastAdjustmentAt: number;
  lastBacklogRecoveryCount: number | null;
  recentRecoveryTimes: number[];
  lastNetworkDroppedFrames: number | null;
  refreshDueAt?: number;
  lastQualityRefreshAt?: number;
}

export interface VideoPacingResult {
  state: VideoPacingState;
  fps?: number;
  quality?: QualityLevel;
  customQuality?: number;
  reason?: Pressure;
  cause?: VideoReduction['cause'];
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
const PROBE_OBSERVATION_MS = 1500;
const COMBINED_CONFIRM_MS = 250;

// Reserve part of a 100ms interaction budget for capture, decoding and display.
const MOBILE_LAG_MS = 50;
// Reserve a little more of the interaction budget for work still to come
// after the gateway. Only a growing upstream backlog uses this threshold.
const SOURCE_LAG_MS = 40;
const DELIVERY_GROWTH_MS = 150;
const DECODER_RECOVERY_MS = 8000;
const ACTIVITY_WINDOW_MS = 1000;
const COLD_START_GRACE_MS = 2000;
const REPEATED_RECOVERY_WINDOW_MS = 4000;
const MIN_RTT_INCREASE_MS = 100;
const PROBE_JITTER_MS = 50;
const ROUTE_REBASE_MS = 15_000;
const REFRESH_GRACE_MS = 750;
const REFRESH_COOLDOWN_MS = 5000;
// RustDesk Quality::ratio (libs/scrap/src/common/codec.rs), in percent.
// Reference percentages for pacing and diagnostics. Restore the actual preset on recovery.
const PRESET_RATIO = { low: 50, balanced: 67, best: 150 };
const MIN_CUSTOM_QUALITY = 20;

// Soft target for corroborated pressure. A slow or quiet desktop needs
// space for sparse frames. Keep the independent hard safety limits intact.
function queueBudget(fps: number, interactive: boolean) {
  const frames = interactive ? 3 : 5;
  return Math.min(QUEUE_DELAY_MS, Math.max(interactive ? 75 : 100, Math.ceil(frames * 1000 / fps)));
}

function queueGrew(queued: number, previous: number): boolean {
  return queued - previous >= Math.max(1024, previous * 0.05);
}

function observePlateau(prior: DelayPlateau | undefined, value: number, nowMs: number): DelayPlateau {
  const min = Math.min(prior?.min ?? value, value);
  const max = Math.max(prior?.max ?? value, value);
  return prior && max - min < PROBE_JITTER_MS / 2
    ? { since: prior.since, min, max } : { since: nowMs, min: value, max: value };
}

// A new delay step can arrive before the previous backlog has cleared.
// Require the whole confirmation window to exceed the last cut by this margin.
function lagRearmMs(state: VideoPacingState, mobile: boolean): number {
  return state.lagAtReductionMs === undefined ? 0
    : state.lagAtReductionMs + (mobile ? MOBILE_LAG_MS : DELIVERY_GROWTH_MS);
}

/** Check the actual arrivals, not repeated timer samples of one late frame. */
export function hasMobileDeliveryPressure(state: VideoPacingState, frames: readonly RxFrameSample[]): boolean {
  const last = frames.at(-1);
  const threshold = Math.max(MOBILE_LAG_MS, lagRearmMs(state, true));
  if (!last || last.lagMs === undefined || last.lagMs < threshold) return false;
  const cooldown = last.lagMs >= QUEUE_DELAY_MS ? URGENT_QUALITY_COOLDOWN_MS : ADJUSTMENT_COOLDOWN_MS;
  if (last.ts - state.lastAdjustmentAt < cooldown ||
      qualityRatio(state.effectiveQuality, state.effectiveCustomQuality) <= MIN_CUSTOM_QUALITY) return false;
  for (let i = frames.length - 2; i >= Math.max(0, frames.length - 16); i--) {
    const { ts, lagMs } = frames[i];
    const span = last.ts - ts;
    // Ignore sparse updates, a single burst, and a queue already draining.
    if (span > 180 || lagMs === undefined || lagMs < threshold || lagMs > last.lagMs + 10) return false;
    if (span >= 50 && i <= frames.length - 3) return true;
  }
  return false;
}

// Estimate throughput only on a run of fresh frames with increasing PTS
// drift. A single delay step or a steady offset cannot fill both halves.
// Direct sessions include the network path from the host in this estimate.
export function mobileUpstreamFps(state: VideoPacingState, frames: readonly RxFrameSample[]): number | undefined {
  const last = frames.at(-1);
  if (!last?.sentMs || state.effectiveFps <= 5 || last.upstreamLagMs === undefined || last.upstreamLagMs < SOURCE_LAG_MS) return;
  if (state.lastCut?.fps && last.ts - state.lastCut.at < ADJUSTMENT_COOLDOWN_MS) return;
  // While draining, a few milliseconds of jitter on a residual offset
  // shouldn't keep pushing an already reduced rate down.
  if (state.lastReduction === 'source' && state.lagAtReductionMs !== undefined &&
      last.upstreamLagMs < Math.min(1.5 * SOURCE_LAG_MS, state.lagAtReductionMs + 15)) return;

  // Don't mix different cadence settings, or let a quality-only cut mask
  // slow accumulation behind an otherwise empty transport queue.
  const since = Math.max(state.startedAt ?? 0, state.lastCut?.fps ? state.lastAdjustmentAt : 0);
  const end = frames.length - 1;
  for (let n = 1; n <= Math.min(end, 16); n++) {
    const first = frames[end - n];
    const next = frames[end - n + 1];
    if (first.ts < since || !first.sentMs || !next.sentMs || first.upstreamLagMs === undefined ||
        first.upstreamLagMs > last.upstreamLagMs + 10 ||
        next.sentMs <= first.sentMs || next.sentMs - first.sentMs > 1500 / state.effectiveFps ||
        next.ts <= first.ts || next.ts - first.ts > 250) return;

    // Large mismatches need a response within a few frames. Smaller ones
    // need a longer observation window to distinguish them from jitter.
    if (n !== 2 && n !== 4 && n !== 8 && n !== 16) continue;
    // sentMs has already been adjusted for upstream lag. Add the drift
    // back to measure throughput without including downstream jitter.
    const span = last.sentMs - first.sentMs + last.upstreamLagMs - first.upstreamLagMs;
    const mid = frames[end - n / 2].upstreamLagMs;
    // At high frame rates an extra 60% of one interval is already severe.
    const growth = n === 2 ? Math.min(20, 600 / state.effectiveFps) : n === 4 ? 12 : 7;
    if (span >= 50 && last.ts - first.ts >= 50 && mid !== undefined && mid - first.upstreamLagMs >= growth &&
        last.upstreamLagMs - mid >= growth) return n * 1000 / span;
  }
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

  // A static desktop may send nothing after a quality increase. Only the
  // final recovery step needs a refresh, and a natural frame cancels it.
  if (result.quality && !result.reason && state.effectiveQuality === state.targetQuality &&
      state.effectiveCustomQuality === state.targetCustomQuality) {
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
  // Recovery must not replace the last cut. The caller commits state after send.
  if (result.cause && result.fps !== undefined) {
    state.lastCut = {
      cause: result.cause, at: nowMs,
      fps: result.fps < previous.effectiveFps ? result.fps : undefined,
      quality: result.customQuality,
    };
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
  // Only consecutive, healthy samples may extend the route observation windows.
  const state: VideoPacingState = { ...previous, rttPlateau: undefined, lagPlateau: undefined };
  const freshOutput = decodedCount > previous.lastDecodedCount;
  const clockGap = previous.lastSampleAt !== null &&
    (nowMs < previous.lastSampleAt || nowMs - previous.lastSampleAt > 1500);
  state.lastSampleAt = nowMs;
  state.lastDecodedCount = decodedCount;
  state.lastReceivedCount = sample.receivedCount;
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
    state.probeUntil = state.queuedMs = state.queueBudgetMs = state.lastQueuedBytes = undefined;
    state.lastNetworkDropAt = state.baselineRttMs = state.rttAtReduction = null;
    state.lagAtReductionMs = state.queueAtReductionBytes = undefined;
    state.lastNetworkUpgradeAt = null;
    state.networkRecoveryMs = NETWORK_RECOVERY_MS;
    state.startedAt = nowMs;
    return { state };
  }
  if (freshOutput) state.lastProgressAt = nowMs;
  const active = state.lastProgressAt !== null && nowMs - state.lastProgressAt <= ACTIVITY_WINDOW_MS;
  if (!active || previous.lastSampleAt === null) state.consumedProbeSeq = sample.networkProbes?.at(-1)?.seq;
  // Heartbeat timeouts are not media packet loss. A fresh bad window
  // pauses upgrades and may corroborate video pressure, never cut alone.
  if (!active || nowMs >= (state.probeUntil ?? 0)) state.probeUntil = undefined;
  if (active && consumeProbePressure(state, sample.networkProbes)) {
    state.probeUntil = nowMs + PROBE_OBSERVATION_MS;
  }
  const observing = state.probeUntil !== undefined;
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
  const queued = sample.networkQueuedBytes ?? 0;
  state.lastQueuedBytes = active ? sample.networkQueuedBytes : undefined;
  // Throughput is content-dependent. Use it to estimate an actual backlog
  // in milliseconds, never to classify a low-bitrate static screen as slow.
  const bps = sample.delivery?.bitsPerSecond ?? 0;
  const measured = active && Number.isFinite(bps) && bps > 0;
  const budget = queueBudget(state.effectiveFps, !!(sample.mobile || sample.motion));
  state.queueBudgetMs = budget;
  state.queuedMs = measured && sample.networkQueuedBytes !== undefined ? Math.round(queued * 8000 / bps) : undefined;
  const freshInput = sample.receivedCount === undefined || sample.receivedCount > (previous.lastReceivedCount ?? 0);
  // Half a budget of traffic can be much less than 32 KiB on a slow link.
  // Keep a noise floor for tiny updates and the original fallback without a rate.
  const queueFloor = measured
    ? Math.min(MIN_MEASURED_QUEUE_BYTES, Math.max(1024, bps * (budget / 2) / 8000))
    : MIN_MEASURED_QUEUE_BYTES;
  const queueMs = queued >= queueFloor ? (state.queuedMs ?? 0) : 0;
  // At low rates a small, unchanged byte count can look like many frames
  // after a bitrate cut. Wait for new backlog before acting on it again.
  if (queued === 0 || (measured && queued < queueFloor)) state.queueAtReductionBytes = undefined;
  const liveQueue = queued >= MIN_MEASURED_QUEUE_BYTES || (freshInput && freshOutput && !decoderOverloaded);
  const growingQueue = liveQueue && previous.lastQueuedBytes !== undefined && queued >= queueFloor &&
    queueGrew(queued, previous.lastQueuedBytes);
  const rttSlow = active && !decoderOverloaded && growingQueue && extraDelay >= delayThreshold &&
    (state.rttAtReduction === null || rtt >= state.rttAtReduction + delayThreshold / 2);
  // Discarding stale input can leave the decoder waiting for a key with
  // zero output. Delivery still requires a continuous, recent packet window.
  const growth = freshInput && (active || sample.waitingForKey) && !decoderOverloaded
    ? sample.delivery?.delayGrowthMs ?? 0 : 0;
  const fallingBehind = growth >= DELIVERY_GROWTH_MS;
  // A queue can keep delivering at full FPS after a stall. Growth then
  // returns to zero even though every frame is late. Cut once per delay step.
  const lag = sample.deliveryLagMs;
  const lagThreshold = sample.mobile ? MOBILE_LAG_MS : QUEUE_DELAY_MS;
  const lagBudget = Math.min(lagThreshold, budget);
  if (freshInput && lag !== undefined && lag < lagBudget / 2) state.lagAtReductionMs = undefined;
  const newLag = lag !== undefined && lag >= lagRearmMs(state, !!sample.mobile);
  const delayed = lag !== undefined && lag >= lagThreshold;
  const ratio = qualityRatio(state.effectiveQuality, state.effectiveCustomQuality);
  // One frame after an empty poll cannot establish sustained lag. Treat it
  // as an observation so a sparse desktop can still establish a stable route.
  const isolatedFrame = previous.lastProgressAt !== previous.lastSampleAt &&
    sample.receivedCount === (previous.lastReceivedCount ?? 0) + 1;
  const lateFrames = freshInput && delayed && newLag && !decoderOverloaded && ratio > MIN_CUSTOM_QUALITY &&
    ((freshOutput && !isolatedFrame) || (active && sample.confirmedFrameLag === true));
  const networkSlow = rttSlow || lateFrames;
  const nearFull = queued >= VIDEO_QUEUE_LIMIT_BYTES * 0.75;
  // Let a queue empty after a burst. A higher throughput estimate alone
  // can shorten the projected delay without draining any actual bytes.
  const draining = previous.lastQueuedBytes !== undefined &&
    previous.lastQueuedBytes - queued >= Math.max(1024, previous.lastQueuedBytes / 10) &&
    (previous.queuedMs === undefined || state.queuedMs === undefined || state.queuedMs <= previous.queuedMs);
  // A substantial queue can still push quality to its floor. Once there,
  // require fresh accumulation or transport backpressure to keep cutting FPS.
  const queueAdvanced = state.queueAtReductionBytes === undefined || queueGrew(queued, state.queueAtReductionBytes);
  const sustainedQueue = queued >= VIDEO_RESUME_BYTES ||
    (queued >= MIN_MEASURED_QUEUE_BYTES && ratio > MIN_CUSTOM_QUALITY);
  const backlog = !draining && (nearFull || (measured
    ? liveQueue && (queueAdvanced || sustainedQueue) && queueMs >= QUEUE_DELAY_MS
    : queued >= VIDEO_RESUME_BYTES));
  const repeatedDrops = newNetworkDrops > 0 && previous.lastNetworkDropAt !== null &&
    nowMs - previous.lastNetworkDropAt <= NETWORK_QUEUE_ONLY_CONFIRM_MS;
  if (newNetworkDrops > 0) state.lastNetworkDropAt = nowMs;
  const shedding = newNetworkDrops > 0 || (active && sample.networkRecovering === true);
  // Earlier than the hard thresholds only when independent evidence agrees.
  // Lag and growth both derive from delivery timestamps, so never count them
  // as separate votes. Require new video, not repeated polls of a stalled frame.
  const queuePressure = queueMs >= budget;
  const risingDelay = growth >= budget / 2;
  const transitPressure = risingDelay || (newLag && lag >= budget);
  const pathPressure = observing || extraDelay >= Math.max(40, delayThreshold / 2);
  // Estimate the volume that could have accumulated during this delay
  // increase. A busy sender alone never means the link is congested.
  const sendBps = sample.delivery?.sustainedSendBps ?? 0;
  const loadedPath = Number.isFinite(sendBps) && risingDelay &&
    sendBps * growth / 8000 >= MIN_MEASURED_QUEUE_BYTES;
  const queueAndDelay = queuePressure && (transitPressure || (pathPressure && growingQueue));
  // A steady offset on an empty queue does not corroborate a noisy probe.
  const combined = measured && freshInput && freshOutput && !draining && !decoderOverloaded &&
    (loadedPath || queueAndDelay || (pathPressure && risingDelay));
  const networkOverloaded = fallingBehind || (!warmingUp && (shedding || backlog || networkSlow || combined));

  // Upstream delay also includes the path from the peer. Prefer the existing
  // congestion controller when the transport reports independent pressure.
  const measuredFps = sample.upstreamFps;
  if (sample.mobile && state.effectiveFps > 5 && measuredFps !== undefined && measuredFps > 0 && measuredFps < state.effectiveFps &&
      freshInput && active && !sample.waitingForKey && !decoderOverloaded && !shedding &&
      !backlog && !queuePressure && !growingQueue && !observing && delayHealthy) {
    // Aim to drain the extra delay over eight output intervals. Bound the
    // reserve to keep motion responsive even during a large delay spike.
    const backlogFrames = (lag ?? 0) * measuredFps / 1000;
    const reserve = Math.min(0.35, Math.max(0.15, backlogFrames / 8));
    const sourceFps = Math.max(5, Math.floor(measuredFps * (1 - reserve)));
    state.sourceCapacityFps = measuredFps;
    state.effectiveFps = sourceFps;
    state.lastReduction = 'source';
    state.lagAtReductionMs = lag;
    state.lastAdjustmentAt = nowMs;
    state.pressureSince = state.healthySince = null;
    return { state, fps: sourceFps, reason: 'source', cause: 'source' };
  }

  if (networkOverloaded || decoderOverloaded) {
    const reason = networkOverloaded ? 'network' : 'decoder';
    const urgent = networkOverloaded && (shedding || nearFull || queueMs >= 2 * QUEUE_DELAY_MS ||
      (sample.mobile === true && lateFrames && lag >= QUEUE_DELAY_MS));
    const queueOnly = backlog && !networkSlow && !fallingBehind;
    const confirmMs = urgent || lateFrames ? URGENT_CONFIRM_MS
      : combined ? COMBINED_CONFIRM_MS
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
      ? repeatedDrops || (lateFrames && sample.confirmedFrameLag)
      : repeatedRecovery || slowMobileDecoder;
    if ((!confirmed && nowMs - state.pressureSince < confirmMs) ||
        nowMs - state.lastAdjustmentAt < cooldownMs) return { state };

    state.pressureSince = state.lastNetworkDropAt = null;
    state.recentRecoveryTimes = [];
    if (networkOverloaded && !delayHealthy) state.rttAtReduction = rtt;
    if (networkOverloaded && queuePressure) state.queueAtReductionBytes = queued;
    // If an upgrade promptly congested the link, wait longer before probing
    // again. Continuing loss at the same level cannot compound this penalty.
    if (state.lastNetworkUpgradeAt !== null) {
      state.networkRecoveryMs = networkOverloaded && nowMs - state.lastNetworkUpgradeAt <= NETWORK_RECOVERY_MS
        ? Math.min(MAX_NETWORK_RECOVERY_MS, state.networkRecoveryMs * 2) : NETWORK_RECOVERY_MS;
      state.lastNetworkUpgradeAt = null;
    }
    // Sending fewer bits helps a congested link. A backed-up local decoder
    // needs fewer frames, even when the user chose a high quality preset.
    const cause: VideoReduction['cause'] = !networkOverloaded ? 'decoder'
      : shedding ? 'drops' : nearFull ? 'queue' : fallingBehind ? 'growth'
      : lateFrames ? 'lag' : rttSlow ? 'rtt' : combined ? 'combined' : 'queue';
    if (reduceQuality) {
      if (delayed || (combined && lag !== undefined && lag >= budget)) state.lagAtReductionMs = lag;
      state.lastReduction = reason;
      return { ...adjustQuality(state, nowMs, 'custom', reducedRatio(ratio, urgent), reason), cause };
    }

    // Leave headroom to drain queued work, but bound any single reduction.
    const limit = slowMobileDecoder && !networkOverloaded
      ? Math.max(state.effectiveFps / 4, mobileDecodeFps * 0.8) : Infinity;
    const fps = Math.max(5, Math.floor(Math.min(state.effectiveFps * 0.75, limit)));
    if (fps === state.effectiveFps) return { state };
    state.effectiveFps = fps;
    state.lastReduction = reason;
    state.lastAdjustmentAt = nowMs;
    return { state, fps, reason, cause };
  }

  state.pressureSince = null;
  const recoveringNetwork = state.lastReduction === 'network';
  const target = qualityRatio(state.targetQuality, state.targetCustomQuality);
  const current = state.effectiveCustomQuality;
  const raiseQuality = current !== undefined && current < target;
  const recoveringSource = state.lastReduction === 'source';
  const cautious = recoveringSource && state.sourceCapacityFps !== undefined;
  const step = cautious ? 1 : recoveringNetwork || recoveringSource ? Math.max(2, Math.ceil(state.effectiveFps / 4)) : 2;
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
    !sample.networkRecovering && !lostProbe && !observing &&
    (measured ? queueMs < budget / 2 : queued < MIN_MEASURED_QUEUE_BYTES) &&
    growth < Math.min(DELIVERY_GROWTH_MS, budget) / 2;
  if (!healthy) {
    state.healthySince = null;
    return { state };
  }
  // Flat delay growth alone cannot prove recovery. A persistent route
  // change can qualify after a narrow plateau of fresh video, like RTT.
  const lagHigh = (networkLimited || recoveringSource) && lag !== undefined && lag >= lagBudget;
  if (lagHigh && active) {
    // Sparse desktops can skip a poll between frames. Preserve the window
    // while output is recent but only a new arrival can confirm it.
    state.lagPlateau = freshInput ? observePlateau(previous.lagPlateau, lag, nowMs) : previous.lagPlateau;
  }
  if (!delayHealthy) {
    state.rttPlateau = observePlateau(previous.rttPlateau, rtt, nowMs);
    if (nowMs - state.rttPlateau.since >= ROUTE_REBASE_MS) {
      state.baselineRttMs = state.rttPlateau.min;
      state.rttAtReduction = null;
    }
  }
  if ((lagHigh && (!state.lagPlateau || nowMs - state.lagPlateau.since < ROUTE_REBASE_MS)) ||
      (state.rttPlateau && nowMs - state.rttPlateau.since < ROUTE_REBASE_MS)) {
    state.healthySince = null;
    return { state };
  }
  if (lagHigh && !freshInput) return { state };
  state.healthySince ??= nowMs;
  const networkWait = state.lastNetworkUpgradeAt === null ? state.networkRecoveryMs : NETWORK_RECOVERY_MS;
  // Probe beyond the last observed throughput more slowly. Immediately
  // returning to the overloaded rate can refill the same queue.
  const probeSource = cautious && !raiseQuality && nextFps > (state.sourceCapacityFps ?? Infinity);
  const recoveryMs = recoveringNetwork ? networkWait : probeSource ? 2 * DECODER_RECOVERY_MS : DECODER_RECOVERY_MS;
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
  // Restore bitrate even if the host cannot sustain the requested FPS.
  if (nextFps > state.effectiveFps && !(recoveringSource && raiseQuality)) {
    if (probeSource) state.sourceCapacityFps = undefined;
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

export function qualityRatio(quality?: QualityLevel, custom?: number): number {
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
