export interface RxFrameSample {
  ts: number;
  bytes: number;
  sentMs?: number;
  lagMs?: number;
  /** Continuous PTS drift up to the gateway (or browser for direct sessions). */
  upstreamLagMs?: number;
}

export interface RenderFrameSample {
  ts: number;
}

export type StreamActivityState = 'waiting' | 'active' | 'idle';

export interface FrameStatsState {
  rxSamples: RxFrameSample[];
  renderSamples: RenderFrameSample[];
  /** Exponentially weighted moving average of active inter-frame interval (ms). */
  emaIntervalMs: number | null;
  lastRxTs: number | null;
  lastRenderTs: number | null;
  totalRx: number;
  totalRendered: number;
}

export interface FrameRatesSnapshot {
  /** Primary real-time FPS (uses decoded/rendered sampling rate when available, else incoming rate). */
  fps: number;
  /** Incoming encoded packet sampling rate (fps). */
  rxFps: number;
  /** Decoded & painted canvas frame sampling rate (fps). */
  renderFps: number;
  /** Real-time video bitrate in bits/sec. */
  bitrate: number;
  /** Recent video delivery, only when enough fresh frames span the sample window. */
  delivery?: VideoDelivery;
  /** Extra transit time relative to the fastest observed delivery, excluding clock offsets. */
  deliveryLagMs?: number;
  /** Current stream activity: waiting for first frame, actively updating, or static/idle. */
  streamState: StreamActivityState;
  /** Number of samples currently inside the active window. */
  sampleCount: number;
}

export interface VideoDelivery {
  bitsPerSecond: number;
  delayGrowthMs: number;
  /** Conservative source rate during a rise in delay, estimated on the sender timeline. */
  sustainedSendBps?: number;
}

export const DEFAULT_STATS_WINDOW_MS = 1500;
export const IDLE_SILENCE_MS = 1000;
export const MAX_ACTIVE_INTERVAL_MS = 500;
export const EMA_ALPHA = 0.28;
export const MAX_REPORTED_FPS = 120;

// PTS has no shared epoch with the gateway. Only compare elapsed time in
// one continuous stream, and require several plausible frame intervals
// before using a millisecond or microsecond timebase.
export function createSourceClock() {
  let previous: { pts: number; sent: number; display: number; codec: number; receivedMs: number } | undefined;
  let scale = 0;
  let samples = 0;
  let continuousSamples = 0;
  let lag = 0;
  let continuousLag = 0;
  return (packet: { pts: number; gatewayUnixMs: number; display: number; codec: number }, receivedMs: number) => {
    const { pts, gatewayUnixMs: sent, display, codec } = packet;
    const last = previous;
    previous = Number.isSafeInteger(pts) && pts > 0 && Number.isSafeInteger(sent) && sent > 0
      ? { pts, sent, display, codec, receivedMs } : undefined;
    const step = last ? pts - last.pts : 0;
    const elapsed = last ? sent - last.sent : 0;
    const unit = step >= 4 && step <= MAX_ACTIVE_INTERVAL_MS ? 1
      : step >= 4000 && step <= MAX_ACTIVE_INTERVAL_MS * 1000 ? 1000 : 0;
    // A stalled link can resume one source frame after the last packet.
    // Preserve its backlog only on an established PTS timeline and when
    // the browser's monotonic clock corroborates the gap in gateway time.
    const gap = elapsed > IDLE_SILENCE_MS;
    const stalled = samples >= 3 && last && receivedMs - last.receivedMs >= elapsed - MAX_ACTIVE_INTERVAL_MS;
    if (!last || !previous || last.display !== display || last.codec !== codec ||
        !unit || elapsed < 0 || (gap && !stalled) || (scale && scale !== unit)) {
      scale = samples = continuousSamples = lag = continuousLag = 0;
      return { lagMs: 0, continuousLagMs: 0 };
    }
    scale = unit;
    // Fast arrivals pay down the backlog. Allow a little clock drift.
    const growth = elapsed - step / scale * 1.001;
    lag = Math.max(0, lag + growth);
    samples++;
    // A source can pause its PTS while our clock keeps running. A gap is
    // useful for feedback, but cannot expire every subsequent recovery key.
    continuousLag = gap ? 0 : Math.max(0, continuousLag + growth);
    continuousSamples = gap ? 0 : continuousSamples + 1;
    return {
      lagMs: samples >= 3 ? Math.floor(lag) : 0,
      continuousLagMs: continuousSamples >= 3 ? Math.floor(continuousLag) : 0,
    };
  };
}

// Each socket has its own clock offset. Keep the fastest observed delivery
// across decoder resets so a late key cannot establish a new baseline.
export function createDeliveryClock() {
  let fastest = Infinity;
  return (sentMs: number, nowMs: number, probeSentMs?: number) => {
    if (!Number.isSafeInteger(sentMs) || sentMs <= 0) return 0;
    const offset = nowMs - sentMs;
    fastest = Math.min(fastest, offset);
    // A gateway builds a pong after our ping. This lower bound lets a
    // backwards server clock adjustment recover without trusting a late key.
    if (probeSentMs !== undefined) fastest = Math.max(fastest, probeSentMs - sentMs);
    return offset - fastest;
  };
}

export function createFrameStats(): FrameStatsState {
  return {
    rxSamples: [],
    renderSamples: [],
    emaIntervalMs: null,
    lastRxTs: null,
    lastRenderTs: null,
    totalRx: 0,
    totalRendered: 0,
  };
}

function firstSampleInWindow(
  samples: readonly { ts: number }[],
  nowMs: number,
  windowMs: number,
): number {
  const cutoff = nowMs - windowMs;
  let firstValid = 0;
  while (firstValid < samples.length && samples[firstValid].ts < cutoff) {
    firstValid += 1;
  }
  return firstValid;
}

function pruneSamplesInPlace(samples: { ts: number }[], nowMs: number, windowMs: number): void {
  const firstValid = firstSampleInWindow(samples, nowMs, windowMs);
  if (firstValid > 0) {
    const remaining = samples.length - firstValid;
    for (let i = 0; i < remaining; i += 1) {
      samples[i] = samples[i + firstValid];
    }
    samples.length = remaining;
  }
}

function updateEmaInterval(prevEma: number | null, prevTs: number | null, nowMs: number): number | null {
  if (prevTs === null) return prevEma;
  const dt = nowMs - prevTs;
  if (dt <= 0) return prevEma;
  if (dt > MAX_ACTIVE_INTERVAL_MS) {
    // Gap was too long (returning from static/idle screen); reset EMA so stale cadence does not bias the new burst.
    return null;
  }
  if (prevEma === null) return dt;
  return prevEma * (1 - EMA_ALPHA) + dt * EMA_ALPHA;
}

export function recordRxFrame(
  state: FrameStatsState,
  nowMs: number,
  bytes: number,
  windowMs = DEFAULT_STATS_WINDOW_MS,
  sentMs?: number,
  lagMs?: number,
  upstreamLagMs?: number,
): void {
  pruneSamplesInPlace(state.rxSamples, nowMs, windowMs);
  state.rxSamples.push({ ts: nowMs, bytes: Math.max(0, bytes), sentMs, lagMs, upstreamLagMs });
  if (state.totalRendered === 0) {
    state.emaIntervalMs = updateEmaInterval(state.emaIntervalMs, state.lastRxTs, nowMs);
  }
  state.lastRxTs = nowMs;
  state.totalRx += 1;
}

// Compare elapsed intervals, never absolute browser and gateway clocks.
// Require lag to grow on both sides of the midpoint so one burst, a clock
// correction or a consistently long route cannot look like growing delay.
function deliveryGrowth(samples: RxFrameSample[], first: number): number {
  const start = samples[first];
  const end = samples[samples.length - 1];
  const middle = samples[Math.floor((first + samples.length - 1) / 2)];
  if (!start.sentMs || !middle.sentMs || !end.sentMs ||
      start.sentMs >= middle.sentMs || middle.sentMs >= end.sentMs) return 0;
  const early = middle.ts - start.ts - (middle.sentMs - start.sentMs);
  const late = end.ts - middle.ts - (end.sentMs - middle.sentMs);
  return Math.max(0, 2 * Math.min(early, late));
}

// Match the two intervals used for delay growth. Exclude the frame at the
// start of each interval and take the lower rate so a single large frame
// cannot imply sustained load. A batched or discontinuous clock is unknown.
function sustainedSendRate(samples: RxFrameSample[], first: number): number | undefined {
  const last = samples.length - 1;
  if (last - first < 4) return;
  const middle = Math.floor((first + last) / 2);
  let earlyBytes = 0;
  let lateBytes = 0;
  for (let i = first + 1; i <= last; i++) {
    const prev = samples[i - 1].sentMs;
    const sent = samples[i].sentMs;
    if (!prev || !sent || sent <= prev || sent - prev > MAX_ACTIVE_INTERVAL_MS) return;
    if (i <= middle) earlyBytes += samples[i].bytes;
    else lateBytes += samples[i].bytes;
  }
  const earlyMs = samples[middle].sentMs! - samples[first].sentMs!;
  const lateMs = samples[last].sentMs! - samples[middle].sentMs!;
  if (Math.min(earlyMs, lateMs) < 100) return;
  return 8000 * Math.min(earlyBytes / earlyMs, lateBytes / lateMs);
}

export function recordRenderedFrame(
  state: FrameStatsState,
  nowMs: number,
  windowMs = DEFAULT_STATS_WINDOW_MS,
): void {
  pruneSamplesInPlace(state.renderSamples, nowMs, windowMs);
  state.renderSamples.push({ ts: nowMs });
  state.emaIntervalMs = updateEmaInterval(state.emaIntervalMs, state.lastRenderTs, nowMs);
  state.lastRenderTs = nowMs;
  state.totalRendered += 1;
}

function computeSamplingFps(
  samples: readonly { ts: number }[],
  firstSample: number,
  lastTs: number | null,
  emaIntervalMs: number | null,
  nowMs: number,
): number {
  if (lastTs === null) return 0;
  const silenceMs = Math.max(0, nowMs - lastTs);
  if (silenceMs >= IDLE_SILENCE_MS) return 0;

  const count = samples.length - firstSample;
  if (count === 0) return 0;

  if (count === 1) {
    // An isolated cursor blink has no interval from which to estimate a higher rate.
    return 1;
  }

  const firstTs = samples[firstSample].ts;
  const newestTs = samples[samples.length - 1].ts;
  const spanMs = Math.max(1, newestTs - firstTs);
  const avgIntervalMs = spanMs / (count - 1);

  // Blend in the average cadence to smooth out batched WebSocket delivery.
  if (silenceMs <= Math.max(120, avgIntervalMs * 2.5)) {
    const windowRate = ((count - 1) * 1000) / spanMs;
    const blended =
      emaIntervalMs !== null && emaIntervalMs > 0
        ? windowRate * 0.65 + (1000 / emaIntervalMs) * 0.35
        : windowRate;
    return Math.min(MAX_REPORTED_FPS, Math.max(1, Math.round(blended)));
  }

  // Motion is tapering off toward idle: include trailing silence in the elapsed span so FPS decays smoothly.
  const effectiveSpanMs = Math.max(spanMs, nowMs - firstTs);
  const decayingRate = ((count - 1) * 1000) / effectiveSpanMs;
  return Math.min(MAX_REPORTED_FPS, Math.max(1, Math.round(decayingRate)));
}

export function computeFrameRates(
  state: FrameStatsState,
  nowMs: number,
  windowMs = DEFAULT_STATS_WINDOW_MS,
): FrameRatesSnapshot {
  const hasAnyFrame = state.totalRx > 0 || state.totalRendered > 0;
  if (!hasAnyFrame) {
    return {
      fps: 0,
      rxFps: 0,
      renderFps: 0,
      bitrate: 0,
      streamState: 'waiting',
      sampleCount: 0,
    };
  }

  const latestTs = Math.max(state.lastRxTs ?? -Infinity, state.lastRenderTs ?? -Infinity);
  const silenceMs = Math.max(0, nowMs - latestTs);

  if (silenceMs >= IDLE_SILENCE_MS) {
    return {
      fps: 0,
      rxFps: 0,
      renderFps: 0,
      bitrate: 0,
      streamState: 'idle',
      sampleCount: 0,
    };
  }

  const firstRx = firstSampleInWindow(state.rxSamples, nowMs, windowMs);
  const firstRender = firstSampleInWindow(state.renderSamples, nowMs, windowMs);
  const rxCount = state.rxSamples.length - firstRx;
  const renderCount = state.renderSamples.length - firstRender;

  const rxFps = computeSamplingFps(
    state.rxSamples,
    firstRx,
    state.lastRxTs,
    state.totalRendered === 0 ? state.emaIntervalMs : null,
    nowMs,
  );
  const renderFps = computeSamplingFps(
    state.renderSamples,
    firstRender,
    state.lastRenderTs,
    state.totalRendered > 0 ? state.emaIntervalMs : null,
    nowMs,
  );

  // Prefer actual decoded/rendered sampling FPS once WebCodecs is producing frames.
  const useRendered = state.totalRendered > 0;
  const fps = useRendered ? renderFps : rxFps;
  const sampleCount = useRendered ? renderCount : rxCount;

  // Bitrate (bits/sec) over the active rx window
  let bitrate = 0;
  let delivery: VideoDelivery | undefined;
  if (rxCount > 0) {
    let totalBytes = 0;
    let continuous = true;
    for (let i = firstRx; i < state.rxSamples.length; i += 1) {
      totalBytes += state.rxSamples[i].bytes;
      if (i > firstRx && state.rxSamples[i].ts - state.rxSamples[i - 1].ts > MAX_ACTIVE_INTERVAL_MS) {
        continuous = false;
      }
    }
    const rxElapsed =
      rxCount === 1
        ? windowMs
        : Math.max(250, Math.min(windowMs, nowMs - state.rxSamples[firstRx].ts));
    bitrate = Math.round((totalBytes * 8 * 1000) / rxElapsed);
    const first = state.rxSamples[firstRx];
    const last = state.rxSamples[state.rxSamples.length - 1];
    const span = last.ts - first.ts;
    if (continuous && rxCount >= 4 && span >= 500 &&
        nowMs - last.ts <= MAX_ACTIVE_INTERVAL_MS && totalBytes > first.bytes) {
      // The first frame arrived before this interval. Including its size
      // can badly overstate throughput after a large Retina keyframe.
      delivery = {
        bitsPerSecond: (totalBytes - first.bytes) * 8000 / span,
        delayGrowthMs: deliveryGrowth(state.rxSamples, firstRx),
      };
      if (delivery.delayGrowthMs > 0) {
        delivery.sustainedSendBps = sustainedSendRate(state.rxSamples, firstRx);
      }
    }
  }

  // The first frames after an interruption can already be late, before
  // there is a continuous window from which to estimate throughput.
  const latest = state.rxSamples.at(-1);
  return {
    fps,
    rxFps,
    renderFps,
    bitrate,
    delivery,
    deliveryLagMs: rxCount && latest && nowMs - latest.ts <= MAX_ACTIVE_INTERVAL_MS ? latest.lagMs : undefined,
    streamState: 'active',
    sampleCount,
  };
}
