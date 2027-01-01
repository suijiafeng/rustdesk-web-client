import type { ErrorPayload } from '../../shared/errors';
import type { OnCaretBlink } from './caretBlink';
import { CaretWatch } from './caretWatch';
import type { Point } from './mapping';
import type { CodecSupport, VideoPacket } from './protocol';
import { createVideoRenderer, type RenderCanvas, type VideoSurfaceRenderer } from './videoRenderer';

export interface CodecProbeEntry {
  name: 'vp8' | 'vp9' | 'av1' | 'h264' | 'h265';
  candidates: readonly string[];
}

export const WEB_CODECS: readonly CodecProbeEntry[] = [
  { name: 'vp8', candidates: ['vp8'] },
  { name: 'vp9', candidates: ['vp09.00.41.08', 'vp09.00.10.08'] },
  { name: 'av1', candidates: ['av01.0.13M.08', 'av01.0.09M.08', 'av01.0.08M.08'] },
  { name: 'h264', candidates: ['avc1.640033', 'avc1.4D4033', 'avc1.42E033', 'avc1.42E01F'] },
  { name: 'h265', candidates: ['hev1.1.6.L153.B0', 'hev1.1.6.L123.B0', 'hev1.1.6.L93.B0'] },
];

export const WEB_CODECS_I444: ReadonlyArray<{
  name: 'vp9' | 'av1';
  candidates: readonly string[];
}> = [
  { name: 'vp9', candidates: ['vp09.01.41.08', 'vp09.01.10.08'] },
  { name: 'av1', candidates: ['av01.1.13M.08', 'av01.1.09M.08', 'av01.1.08M.08'] },
];

const resolvedCodecStrings: Partial<Record<CodecProbeEntry['name'], string>> = {
  vp8: 'vp8',
  vp9: 'vp09.00.41.08',
  av1: 'av01.0.08M.08',
  h264: 'avc1.640033',
  h265: 'hev1.1.6.L93.B0',
};

const resolvedI444CodecStrings: Partial<Record<'vp9' | 'av1', string>> = {
  vp9: 'vp09.01.41.08',
  av1: 'av01.1.08M.08',
};

const resolvedHardwarePref: Partial<Record<CodecProbeEntry['name'], HardwareAcceleration>> = {};
const resolvedI444HardwarePref: Partial<Record<'vp9' | 'av1', HardwareAcceleration>> = {};

export const HARDWARE_FALLBACK_BACKOFF_MS = [60_000, 300_000, 900_000] as const;

export interface HardwareFallbackEntry {
  failures: number;
  retryAfterMs: number;
}

export interface HardwareFallbackEntrySnapshot {
  failures: number;
  remainingMs: number;
}

export type HardwareFallbackState = Partial<Record<string, HardwareFallbackEntry>>;
export type HardwareFallbackSnapshot = Partial<Record<string, HardwareFallbackEntrySnapshot>>;

export function hardwareFallbackKey(codecName: string, isI444: boolean): string {
  return isI444 ? `${codecName}:i444` : codecName;
}

const VALID_HARDWARE_FALLBACK_KEYS = new Set([
  ...WEB_CODECS.map((entry) => hardwareFallbackKey(entry.name, false)),
  ...WEB_CODECS_I444.map((entry) => hardwareFallbackKey(entry.name, true)),
]);

export function createHardwareFallbackState(): HardwareFallbackState {
  return {};
}

export function recordHardwareFailure(
  state: HardwareFallbackState,
  key: string,
  nowMs: number,
): number {
  const failures = (state[key]?.failures ?? 0) + 1;
  const delay = HARDWARE_FALLBACK_BACKOFF_MS[Math.min(failures - 1, HARDWARE_FALLBACK_BACKOFF_MS.length - 1)];
  const retryAfterMs = nowMs + delay;
  state[key] = { failures, retryAfterMs };
  return retryAfterMs;
}

export function recordHardwareSuccess(state: HardwareFallbackState, key: string): boolean {
  if (!Object.hasOwn(state, key)) return false;
  delete state[key];
  return true;
}

export function resolveHardwarePreference(
  baseline: HardwareAcceleration | undefined,
  state: HardwareFallbackState,
  key: string,
  nowMs: number,
): HardwareAcceleration {
  if (baseline !== 'prefer-hardware') return baseline ?? 'no-preference';
  const entry = state[key];
  if (entry && nowMs < entry.retryAfterMs) return 'no-preference';
  return 'prefer-hardware';
}

const hardwareFallbackState = createHardwareFallbackState();

export function resetHardwareFallback(): void {
  for (const key of Object.keys(hardwareFallbackState)) {
    delete hardwareFallbackState[key];
  }
}

export interface ResolvedDecoderPrefs {
  hardwarePrefs: Partial<Record<CodecProbeEntry['name'], HardwareAcceleration>>;
  i444HardwarePrefs: Partial<Record<'vp9' | 'av1', HardwareAcceleration>>;
  codecStrings: Partial<Record<CodecProbeEntry['name'], string>>;
  i444CodecStrings: Partial<Record<'vp9' | 'av1', string>>;
}

export function getProbedHardwarePrefs(): Partial<Record<CodecProbeEntry['name'], HardwareAcceleration>> {
  return { ...resolvedHardwarePref };
}

export function getProbedDecoderPrefs(): ResolvedDecoderPrefs {
  return {
    hardwarePrefs: { ...resolvedHardwarePref },
    i444HardwarePrefs: { ...resolvedI444HardwarePref },
    codecStrings: { ...resolvedCodecStrings },
    i444CodecStrings: { ...resolvedI444CodecStrings },
  };
}

export function getHardwareFallbackSnapshot(nowMs = performance.now()): HardwareFallbackSnapshot {
  const snapshot: HardwareFallbackSnapshot = {};
  for (const [key, entry] of Object.entries(hardwareFallbackState)) {
    if (entry && nowMs < entry.retryAfterMs) {
      snapshot[key] = { failures: entry.failures, remainingMs: entry.retryAfterMs - nowMs };
    }
  }
  return snapshot;
}

export function applyHardwareFallbackEntry(
  key: string,
  entry: HardwareFallbackEntrySnapshot | null,
  nowMs = performance.now(),
): void {
  if (!VALID_HARDWARE_FALLBACK_KEYS.has(key)) return;
  if (entry === null) {
    delete hardwareFallbackState[key];
    return;
  }
  if (
    Number.isFinite(entry.failures) &&
    entry.failures > 0 &&
    Number.isFinite(entry.remainingMs) &&
    entry.remainingMs > 0
  ) {
    hardwareFallbackState[key] = { failures: entry.failures, retryAfterMs: nowMs + entry.remainingMs };
  }
}

export function applyHardwareFallbackSnapshot(
  snapshot?: HardwareFallbackSnapshot,
  nowMs = performance.now(),
): void {
  if (!snapshot) return;
  for (const [key, entry] of Object.entries(snapshot)) {
    if (entry) applyHardwareFallbackEntry(key, entry, nowMs);
  }
}

export function getResolvedHardwarePrefs(
  nowMs = performance.now(),
): Partial<Record<CodecProbeEntry['name'], HardwareAcceleration>> {
  const prefs: Partial<Record<CodecProbeEntry['name'], HardwareAcceleration>> = {};
  for (const [key, value] of Object.entries(resolvedHardwarePref)) {
    prefs[key as CodecProbeEntry['name']] = resolveHardwarePreference(
      value,
      hardwareFallbackState,
      hardwareFallbackKey(key, false),
      nowMs,
    );
  }
  return prefs;
}

export function getResolvedDecoderPrefs(nowMs = performance.now()): ResolvedDecoderPrefs {
  const i444HardwarePrefs: Partial<Record<'vp9' | 'av1', HardwareAcceleration>> = {};
  for (const key of ['vp9', 'av1'] as const) {
    const value = resolvedI444HardwarePref[key];
    if (value) {
      i444HardwarePrefs[key] = resolveHardwarePreference(
        value,
        hardwareFallbackState,
        hardwareFallbackKey(key, true),
        nowMs,
      );
    }
  }
  return {
    hardwarePrefs: getResolvedHardwarePrefs(nowMs),
    i444HardwarePrefs,
    codecStrings: { ...resolvedCodecStrings },
    i444CodecStrings: { ...resolvedI444CodecStrings },
  };
}

export function applyResolvedHardwarePrefs(
  prefs?: Partial<Record<CodecProbeEntry['name'], HardwareAcceleration>>,
): void {
  if (!prefs) return;
  for (const [key, value] of Object.entries(prefs)) {
    if (value === 'prefer-hardware' || value === 'no-preference' || value === 'prefer-software') {
      resolvedHardwarePref[key as CodecProbeEntry['name']] = value;
      recordHardwareSuccess(hardwareFallbackState, hardwareFallbackKey(key, false));
    }
  }
}

export function applyResolvedDecoderPrefs(prefs?: Partial<ResolvedDecoderPrefs>): void {
  if (!prefs) return;
  applyResolvedHardwarePrefs(prefs.hardwarePrefs);
  if (prefs.i444HardwarePrefs) {
    for (const key of ['vp9', 'av1'] as const) {
      const value = prefs.i444HardwarePrefs[key];
      if (value === 'prefer-hardware' || value === 'no-preference' || value === 'prefer-software') {
        resolvedI444HardwarePref[key] = value;
        recordHardwareSuccess(hardwareFallbackState, hardwareFallbackKey(key, true));
      }
    }
  }
  if (prefs.codecStrings) {
    for (const [key, value] of Object.entries(prefs.codecStrings)) {
      if (typeof value === 'string' && value) {
        resolvedCodecStrings[key as CodecProbeEntry['name']] = value;
      }
    }
  }
  if (prefs.i444CodecStrings) {
    for (const key of ['vp9', 'av1'] as const) {
      const value = prefs.i444CodecStrings[key];
      if (typeof value === 'string' && value) {
        resolvedI444CodecStrings[key] = value;
      }
    }
  }
}

/**
 * Extracts VP9 profile (0..3) from an uncompressed VP9 frame header.
 * Profile 0 = 8-bit 4:2:0; Profile 1 = 8-bit 4:4:4 / 4:2:2.
 */
export function detectVp9Profile(data: Uint8Array): number | null {
  if (data.byteLength < 1) return null;
  const b0 = data[0];
  if ((b0 & 0xc0) !== 0x80) return null;
  const low = (b0 >> 5) & 0x01;
  const high = (b0 >> 4) & 0x01;
  const profile = (high << 1) | low;
  if (profile === 3 && (b0 & 0x08) !== 0) return null;
  return profile;
}

/**
 * Extracts AV1 seq_profile (0..7) from the first OBU_SEQUENCE_HEADER in a keyframe packet.
 * Profile 0 = Main (4:2:0); Profile 1 = High (4:4:4).
 */
export function detectAv1SeqProfile(data: Uint8Array): number | null {
  let offset = 0;
  const limit = Math.min(data.byteLength, 128);
  for (let obuIdx = 0; obuIdx < 6 && offset < limit; obuIdx++) {
    const header = data[offset++];
    if ((header & 0x80) !== 0) return null;
    const obuType = (header >> 3) & 0x0f;
    const hasExtension = (header & 0x04) !== 0;
    const hasSize = (header & 0x02) !== 0;
    if (hasExtension) {
      if (offset >= data.byteLength) return null;
      offset++;
    }
    let obuSize = data.byteLength - offset;
    if (hasSize) {
      let size = 0;
      let validSize = false;
      for (let i = 0; i < 8 && offset < data.byteLength; i++) {
        const byte = data[offset++];
        size += (byte & 0x7f) * 2 ** (i * 7);
        if ((byte & 0x80) === 0) {
          validSize = true;
          break;
        }
      }
      if (!validSize) return null;
      obuSize = size;
    }
    if (obuType === 1) {
      if (obuSize < 1 || offset >= data.byteLength) return null;
      return (data[offset] >> 5) & 0x07;
    }
    if (!hasSize) return null;
    offset += obuSize;
  }
  return null;
}

function selectCodecConfigForStream(
  codecName: string,
  keyframeData?: Uint8Array,
  nowMs = performance.now(),
): { codecStr: string | undefined; hardwarePref: HardwareAcceleration; isI444: boolean } {
  if (codecName === 'vp9' && keyframeData && detectVp9Profile(keyframeData) === 1) {
    return {
      codecStr: resolvedI444CodecStrings.vp9 ?? 'vp09.01.41.08',
      hardwarePref: resolveHardwarePreference(
        resolvedI444HardwarePref.vp9,
        hardwareFallbackState,
        hardwareFallbackKey('vp9', true),
        nowMs,
      ),
      isI444: true,
    };
  }
  if (codecName === 'av1' && keyframeData && detectAv1SeqProfile(keyframeData) === 1) {
    return {
      codecStr: resolvedI444CodecStrings.av1 ?? 'av01.1.08M.08',
      hardwarePref: resolveHardwarePreference(
        resolvedI444HardwarePref.av1,
        hardwareFallbackState,
        hardwareFallbackKey('av1', true),
        nowMs,
      ),
      isI444: true,
    };
  }
  const name = codecName as CodecProbeEntry['name'];
  return {
    codecStr: resolvedCodecStrings[name] ?? WEB_CODECS.find((c) => c.name === codecName)?.candidates[0],
    hardwarePref: resolveHardwarePreference(
      resolvedHardwarePref[name],
      hardwareFallbackState,
      hardwareFallbackKey(name, false),
      nowMs,
    ),
    isI444: false,
  };
}

/** Max queued frames in VideoDecoder before shedding delta frames to prevent multi-second latency. */
export const MAX_DECODE_QUEUE_SIZE = 6;
/** If delta frames keep arriving while waiting for a keyframe longer than this, request a refresh. */
export const KEYFRAME_WAIT_REFRESH_MS = 800;
/** Allow more jitter than KEYFRAME_WAIT_REFRESH_MS so adaptive pacing can recover before a reset. */
export const NETWORK_FRAME_LAG_MS = 2000;
// Once the desktop has been still for this long, a single update is often a
// response to a click or keystroke. Continuous video still follows the display.
const DESKTOP_ISOLATED_UPDATE_MS = 100;
/** Minimum spacing between automatic keyframe refresh requests. */
export const REFRESH_COOLDOWN_MS = 2000;
/** Grace period before replacing a permanently lost WebGL2 surface. */
export const SURFACE_LOST_GRACE_MS = 1500;
const STALL_REFRESH_BACKOFF_MS = [2000, 4000, 8000, 16000] as const;
const MAX_STALL_REFRESH_ATTEMPTS = STALL_REFRESH_BACKOFF_MS.length + 1;

/** Packets arriving in the same browser clock tick still need distinct timestamps. */
export function nextMonotonicTimestampUs(lastTimestampUs: number, nowMs: number): number {
  const candidate = Math.max(0, Math.round(nowMs * 1000));
  return candidate > lastTimestampUs ? candidate : lastTimestampUs + 1;
}

export function shouldRequestKeyframeRefresh(params: {
  waitingForKey: boolean;
  waitingSinceMs: number | null;
  decodeQueueSize: number;
  oldestFrameAgeMs?: number;
  lastRefreshMs: number;
  nowMs: number;
  attempts?: number;
  immediate?: boolean;
}): boolean {
  const attempts = params.attempts ?? 0;
  if (attempts >= MAX_STALL_REFRESH_ATTEMPTS) return false;
  const cooldown = attempts === 0 ? REFRESH_COOLDOWN_MS : STALL_REFRESH_BACKOFF_MS[attempts - 1];
  if (params.nowMs - params.lastRefreshMs < cooldown) {
    return false;
  }
  if (params.immediate || params.decodeQueueSize > MAX_DECODE_QUEUE_SIZE) {
    return true;
  }
  if ((params.oldestFrameAgeMs ?? 0) >= KEYFRAME_WAIT_REFRESH_MS) {
    return true;
  }
  if (
    params.waitingForKey &&
    params.waitingSinceMs !== null &&
    params.nowMs - params.waitingSinceMs >= KEYFRAME_WAIT_REFRESH_MS
  ) {
    return true;
  }
  return false;
}

// The first packet can arrive partway through a retry sequence. Hand the same
// budget to the decoder, including when it runs on a different performance clock.
export interface RefreshState {
  waitingSinceMs: number | null;
  lastRefreshMs: number;
  attempts: number;
}

export function createRefreshState(): RefreshState {
  return { waitingSinceMs: null, lastRefreshMs: -Infinity, attempts: 0 };
}

export function checkKeyframeRefresh(
  state: RefreshState, nowMs: number, onNeedRefresh: () => void,
  decodeQueueSize = 0, oldestFrameAgeMs = 0, immediate = false,
): void {
  if (!shouldRequestKeyframeRefresh({
    ...state, waitingForKey: state.waitingSinceMs !== null, nowMs, decodeQueueSize, oldestFrameAgeMs, immediate,
  })) return;
  state.attempts++;
  state.lastRefreshMs = nowMs;
  onNeedRefresh();
}

export function webCodecsError(): ErrorPayload | null {
  if (typeof window === 'undefined') {
    return { code: 'CODEC_FAILED', stage: 'codec', detail: 'WebCodecs is only available in a browser environment.' };
  }
  if (!window.isSecureContext) {
    return {
      code: 'INSECURE_CONTEXT',
      stage: 'codec',
      detail:
        'WebCodecs is unavailable on this page. Open it as http://localhost or http://127.0.0.1, or put the gateway behind HTTPS. A plain http:// LAN address hides VideoDecoder.',
    };
  }
  if (typeof VideoDecoder === 'undefined') {
    return {
      code: 'CODEC_FAILED',
      stage: 'codec',
      detail:
        'This browser has no WebCodecs VideoDecoder. Use a current Chromium, Edge, or Safari.',
    };
  }
  return null;
}

let cachedCodecProbe: { ctor: unknown; promise: Promise<CodecSupport> } | null = null;

export async function probeCodecs(): Promise<CodecSupport> {
  if (typeof VideoDecoder === 'undefined') {
    return {
      vp8: false,
      vp9: false,
      h264: false,
      h265: false,
      av1: false,
      i444: { vp9: false, av1: false },
      reported: true,
    };
  }

  if (cachedCodecProbe && cachedCodecProbe.ctor === VideoDecoder) {
    const cached = await cachedCodecProbe.promise;
    return { ...cached, ...(cached.i444 && { i444: { ...cached.i444 } }) };
  }

  const promise = (async (): Promise<CodecSupport> => {
    const result: CodecSupport = {
      vp8: false,
      vp9: false,
      h264: false,
      h265: false,
      av1: false,
      i444: { vp9: false, av1: false },
      reported: true,
    };

    const probeEntry = async (
      candidates: readonly string[],
    ): Promise<{ codec: string; hardwareAcceleration: HardwareAcceleration } | null> => {
      for (const hardwareAcceleration of ['prefer-hardware', 'no-preference'] as const) {
        const checks = await Promise.all(
          candidates.map(async (codec) => {
            try {
              const check = await VideoDecoder.isConfigSupported({
                codec,
                optimizeForLatency: true,
                hardwareAcceleration,
              });
              return check.supported ? codec : null;
            } catch {
              return null;
            }
          }),
        );
        const matched = checks.find((codec): codec is string => codec !== null);
        if (matched) {
          return { codec: matched, hardwareAcceleration };
        }
      }
      return null;
    };

    await Promise.all([
      ...WEB_CODECS.map(async (entry) => {
        const matched = await probeEntry(entry.candidates);
        if (matched) {
          result[entry.name] = true;
          resolvedCodecStrings[entry.name] = matched.codec;
          resolvedHardwarePref[entry.name] = matched.hardwareAcceleration;
        }
      }),
      ...WEB_CODECS_I444.map(async (entry) => {
        const matched = await probeEntry(entry.candidates);
        if (matched) {
          result.i444![entry.name] = true;
          resolvedI444CodecStrings[entry.name] = matched.codec;
          resolvedI444HardwarePref[entry.name] = matched.hardwareAcceleration;
        }
      }),
    ]);

    for (const entry of WEB_CODECS_I444) {
      if (!result[entry.name]) result.i444![entry.name] = false;
    }

    return result;
  })();

  cachedCodecProbe = { ctor: VideoDecoder, promise };
  try {
    const resolved = await promise;
    if (
      !resolved.vp8 &&
      !resolved.vp9 &&
      !resolved.h264 &&
      !resolved.h265 &&
      !resolved.av1 &&
      cachedCodecProbe?.promise === promise
    ) {
      cachedCodecProbe = null;
    }
    return { ...resolved, ...(resolved.i444 && { i444: { ...resolved.i444 } }) };
  } catch (error) {
    if (cachedCodecProbe?.promise === promise) cachedCodecProbe = null;
    throw error;
  }
}

export interface DecoderMetrics {
  decodedCount: number;
  renderedCount: number;
  droppedCount: number;
  /** Actual backlog-driven codec replacements; excludes ordinary pending-paint drops. */
  backlogRecoveryCount: number;
  decodeQueueSize: number;
  inFlightFrames: number;
  oldestFrameAgeMs: number;
  decodeLatencyMs: number;
  /** Receive to successful canvas draw, including the Worker queue and decode. */
  receiveToDrawMs?: number;
  waitingForKey: boolean;
}

export interface CheckStallOptions {
  expectFrame?: boolean;
  recovering?: boolean;
  /** The transport owns recovery until its video queue has drained. */
  deferRefresh?: boolean;
}

export interface RemoteDecoderCallbacks {
  onOutput: (width: number, height: number, renderedCount: number, nowMs: number, paintByEpochMs?: number) => void;
  onError: (message: string) => void;
  onNeedRefresh: () => void;
  onSurfaceLost?: (reason?: 'surface' | 'worker') => void;
  onHardwareFallbackChange?: (key: string, entry: HardwareFallbackEntrySnapshot | null) => void;
}

export interface RemoteDecoderOptions {
  preferWebGL?: boolean;
  lowLatency?: boolean;
  initialRefresh?: RefreshState;
}

export class RemoteDecoder {
  private decoder: VideoDecoder | null = null;
  private readonly caret = new CaretWatch();
  private display?: number;
  private canvas: RenderCanvas | null = null;
  private renderer: VideoSurfaceRenderer | null = null;
  private readonly preferWebGL: boolean;
  private readonly lowLatency: boolean;
  private lastPaintMs = -Infinity;
  private configured = false;
  private waitKey = true;
  private verifySize = false;
  private recoveringFromBacklog = false;
  private deferRefresh = false;
  private generation = 0;
  private readonly inFlight = new Map<number, {
    submittedMs: number; receivedAtEpochMs?: number; paintByEpochMs?: number;
  }>();
  private firstSubmittedMs: number | null = null;
  private generationHasOutput = false;
  private lastOutputTimestampUs = 0;
  private decodeLatencyMs = 0;
  private refresh: RefreshState;
  private lastTimestampUs = 0;
  private lastReferenceOnlyUs = 0;
  private codec = '';
  private codecConfigStr = '';
  private currentCodecInfo: { codecName: string; isI444: boolean; hardwarePref: HardwareAcceleration } | null = null;
  private surfaceLostAtMs: number | null = null;
  private surfaceLostReported = false;
  private width = 0;
  private height = 0;
  private pending: VideoFrame | null = null;
  private pendingSubmittedMs = 0;
  private pendingReceivedAtEpochMs?: number;
  private receiveToDrawMs?: number;
  private pendingDeadline?: number;
  private rafId: number | null = null;
  private decodedCount = 0;
  private renderedCount = 0;
  private droppedCount = 0;
  private backlogRecoveryCount = 0;
  private readonly cb: RemoteDecoderCallbacks;

  constructor(cb: RemoteDecoderCallbacks, options?: RemoteDecoderOptions) {
    this.cb = cb;
    this.preferWebGL = options?.preferWebGL === true;
    this.lowLatency = options?.lowLatency === true;
    this.refresh = options?.initialRefresh ?? createRefreshState();
  }

  /** Pre-initializes the GPU rendering surface (WebGL2 context & shaders) before the first keyframe arrives. */
  warmUp(canvas: RenderCanvas | null): void {
    if (!canvas) return;
    if (this.canvas !== canvas) {
      this.disposeRenderer();
      this.canvas = canvas;
    }
    if (!this.renderer) {
      this.getRenderer(canvas);
    }
  }

  watchCaret(point: Point, onBlink: OnCaretBlink, deadline?: number): () => void {
    const id = this.caret.start(point, onBlink, deadline);
    if (this.canvas && this.renderer) this.caret.prime(this.canvas, this.renderer.redraw);
    return () => { this.caret.cancel(id); };
  }

  cancelCaret(): void {
    this.caret.cancel();
  }

  getMetrics(): DecoderMetrics {
    return {
      decodedCount: this.decodedCount,
      renderedCount: this.renderedCount,
      droppedCount: this.droppedCount,
      backlogRecoveryCount: this.backlogRecoveryCount,
      decodeQueueSize: this.decoder?.state === 'configured' ? this.decoder.decodeQueueSize : 0,
      inFlightFrames: this.inFlight.size,
      oldestFrameAgeMs: this.oldestFrameAge(performance.now()),
      decodeLatencyMs: this.decodeLatencyMs,
      receiveToDrawMs: this.receiveToDrawMs,
      waitingForKey: this.waitKey,
    };
  }

  /** Re-presents the last rendered GPU texture when mobile viewport/layer changes clear a non-preserved WebGL2 buffer. */
  redraw(): void {
    if (this.pending || !this.renderer?.redraw) return;
    if (typeof requestAnimationFrame !== 'function') {
      this.renderer.redraw();
      return;
    }
    if (this.rafId !== null) return;
    const generation = this.generation;
    this.rafId = requestAnimationFrame(() => {
      if (generation !== this.generation) return;
      this.rafId = null;
      if (this.pending) {
        this.paint();
      } else {
        this.renderer?.redraw?.();
      }
    });
  }

  /** A skipped encoded packet breaks the reference chain for subsequent deltas. */
  handlePacketLoss(): void {
    const now = performance.now();
    this.markWaitingForKey(now);
    this.maybeRequestRefresh(now, 0, true);
  }

  /** Called by the session's existing stats tick, including when no new video arrives. */
  checkStall(options?: CheckStallOptions): void {
    this.deferRefresh = options?.deferRefresh === true;
    const nowMs = performance.now();
    if (this.surfaceLostAtMs !== null && !this.surfaceLostReported && nowMs - this.surfaceLostAtMs >= SURFACE_LOST_GRACE_MS) {
      this.reportSurfaceLost();
    }
    const queueSize = Math.max(this.decoder?.decodeQueueSize ?? 0, this.inFlight.size);
    if (queueSize > MAX_DECODE_QUEUE_SIZE || this.oldestFrameAge(nowMs) >= KEYFRAME_WAIT_REFRESH_MS) {
      this.recoveringFromBacklog = true;
      this.markWaitingForKey(nowMs);
    }
    // A static host may never follow a decode-only key with a fresh delta.
    const expectRecovery = options?.recovering === true || (options?.expectFrame === true &&
      this.renderedCount === 0 && (this.waitKey || this.lastTimestampUs === this.lastReferenceOnlyUs));
    if (expectRecovery) this.refresh.waitingSinceMs ??= nowMs;
    else if (!this.waitKey) this.refresh.waitingSinceMs = null;
    this.maybeRequestRefresh(nowMs, queueSize);
  }

  push(packet: VideoPacket, canvas: RenderCanvas | null): void {
    if (this.display !== undefined && this.display !== packet.display) this.close(true);
    if (this.display !== packet.display || this.canvas !== canvas) {
      this.cancelCaret();
      this.display = packet.display;
    }
    if (this.canvas !== canvas) {
      this.disposeRenderer();
      this.canvas = canvas;
    }
    if (!canvas) return;

    const nowMs = performance.now();
    const deadline = packet.decodeOnlyUntilEpochMs ?? packet.paintByEpochMs;
    if (deadline !== undefined && performance.timeOrigin + nowMs >= deadline) {
      this.droppedCount++;
      this.handlePacketLoss();
      return;
    }
    const sizeChanged =
      packet.width > 0 &&
      packet.height > 0 &&
      (this.width !== packet.width || this.height !== packet.height);

    const profileCodecStr = packet.key
      ? selectCodecConfigForStream(packet.codecName, packet.data).codecStr
      : undefined;
    const profileChanged = Boolean(
      packet.key &&
        this.configured &&
        profileCodecStr &&
        this.codecConfigStr &&
        profileCodecStr !== this.codecConfigStr,
    );

    if (!this.configured || this.codec !== packet.codecName || sizeChanged || profileChanged) {
      if (!packet.key) {
        this.markWaitingForKey(nowMs);
        this.maybeRequestRefresh(nowMs, 0);
        return;
      }
      if (!this.configure(packet.codecName, packet.width, packet.height, packet.data)) {
        return;
      }
    }

    if (!this.configured || !this.decoder || this.decoder.state !== 'configured') return;

    // decodeQueueSize counts control requests awaiting codec admission, not work
    // already accepted by the codec. Track submissions until their outputs arrive.
    const queueSize = Math.max(this.decoder.decodeQueueSize, this.inFlight.size);
    const oldestMs = this.oldestFrameAge(nowMs);
    // A keyframe can replace a late mobile decode queue without requesting
    // a refresh or breaking the reference chain. Let startup finish first.
    const catchUp = this.lowLatency && packet.key && packet.decodeOnlyUntilEpochMs === undefined &&
      this.generationHasOutput && queueSize >= 2 && oldestMs >= 100;
    if (catchUp || queueSize > MAX_DECODE_QUEUE_SIZE || oldestMs >= KEYFRAME_WAIT_REFRESH_MS) {
      this.recoveringFromBacklog = true;
    }

    if (this.recoveringFromBacklog) {
      // Give a newly created codec time to produce its first output. Replacing it
      // after every small burst of keyframes can otherwise prevent all playback.
      const canReplace = this.generationHasOutput || this.firstSubmittedMs === null ||
        nowMs - this.firstSubmittedMs >= REFRESH_COOLDOWN_MS;
      if (!packet.key || !canReplace) {
        this.droppedCount += 1;
        this.markWaitingForKey(nowMs);
        this.maybeRequestRefresh(nowMs, queueSize);
        return;
      }
      // The newest independent frame replaces stale queued work. Merely skipping
      // delta frames leaves the old decoder draining seconds of obsolete video,
      // and allowing every keyframe through makes the queue unbounded.
      this.droppedCount += queueSize;
      // If a hardware decoder stalled silently before emitting any output, retry with no-preference.
      this.downgradeHardwarePref();
      if (!this.configure(packet.codecName, packet.width, packet.height, packet.data)) return;
      this.backlogRecoveryCount++;
    }

    if (this.waitKey && !packet.key) {
      this.markWaitingForKey(nowMs);
      this.maybeRequestRefresh(nowMs, queueSize);
      return;
    }

    this.waitKey = false;
    if (packet.key) this.verifySize = packet.verifySize === true;
    this.lastTimestampUs = nextMonotonicTimestampUs(this.lastTimestampUs, nowMs);
    if (packet.decodeOnlyUntilEpochMs !== undefined) {
      this.lastReferenceOnlyUs = this.lastTimestampUs;
      this.refresh.waitingSinceMs ??= nowMs;
    } else {
      this.refresh.waitingSinceMs = null;
    }

    try {
      this.firstSubmittedMs ??= nowMs;
      this.inFlight.set(this.lastTimestampUs, {
        submittedMs: nowMs, receivedAtEpochMs: packet.receivedAtEpochMs, paintByEpochMs: packet.paintByEpochMs,
      });
      this.decoder.decode(
        new EncodedVideoChunk({
          type: packet.key ? 'key' : 'delta',
          timestamp: this.lastTimestampUs,
          data: packet.data,
        }),
      );
    } catch (err) {
      this.downgradeHardwarePref();
      const msg = err instanceof Error ? err.message : String(err);
      this.fail(msg);
    }
  }

  private oldestFrameAge(nowMs: number): number {
    const oldest = this.inFlight.values().next().value;
    return oldest === undefined ? 0 : Math.max(0, nowMs - oldest.submittedMs);
  }

  private acceptOutput(frame: VideoFrame): boolean {
    this.generationHasOutput = true;
    if (this.currentCodecInfo?.hardwarePref === 'prefer-hardware') {
      const key = hardwareFallbackKey(this.currentCodecInfo.codecName, this.currentCodecInfo.isI444);
      if (recordHardwareSuccess(hardwareFallbackState, key)) {
        this.cb.onHardwareFallbackChange?.(key, null);
      }
    }
    if (frame.timestamp < this.lastOutputTimestampUs) {
      this.decodedCount++;
      this.droppedCount++;
      frame.close();
      return false;
    }
    this.lastOutputTimestampUs = frame.timestamp;
    const submission = this.inFlight.get(frame.timestamp);
    if (submission) this.decodeLatencyMs = Math.max(0, performance.now() - submission.submittedMs);
    // A chunk need not emit exactly one frame. Retire older submissions when a
    // newer output arrives, and reject their late output above instead of letting
    // non-displayed codec inputs accumulate as phantom outstanding frames.
    for (const timestamp of this.inFlight.keys()) {
      if (timestamp > frame.timestamp) break;
      this.inFlight.delete(timestamp);
    }
    if (frame.timestamp <= this.lastReferenceOnlyUs) {
      this.decodedCount++;
      this.droppedCount++;
      frame.close();
      return false;
    }
    this.pendingSubmittedMs = submission?.submittedMs ?? frame.timestamp / 1000;
    this.pendingReceivedAtEpochMs = submission?.receivedAtEpochMs;
    this.pendingDeadline = submission?.paintByEpochMs;
    return true;
  }

  private markWaitingForKey(nowMs: number): void {
    this.waitKey = true;
    this.refresh.waitingSinceMs ??= nowMs;
  }

  private maybeRequestRefresh(nowMs: number, decodeQueueSize: number, immediate = false): void {
    if (this.deferRefresh) return;
    checkKeyframeRefresh(this.refresh, nowMs, this.cb.onNeedRefresh, decodeQueueSize, this.oldestFrameAge(nowMs), immediate);
  }

  private downgradeHardwarePref(): void {
    if (!this.currentCodecInfo || this.generationHasOutput || this.currentCodecInfo.hardwarePref !== 'prefer-hardware') {
      return;
    }
    const { codecName, isI444 } = this.currentCodecInfo;
    const key = hardwareFallbackKey(codecName, isI444);
    const nowMs = performance.now();
    const retryAfterMs = recordHardwareFailure(hardwareFallbackState, key, nowMs);
    const entry = hardwareFallbackState[key];
    if (entry) {
      this.cb.onHardwareFallbackChange?.(key, {
        failures: entry.failures,
        remainingMs: Math.max(0, retryAfterMs - nowMs),
      });
    }
  }

  private markSurfaceLost(nowMs: number): void {
    if (this.surfaceLostAtMs === null) {
      this.surfaceLostAtMs = nowMs;
    } else if (!this.surfaceLostReported && nowMs - this.surfaceLostAtMs >= SURFACE_LOST_GRACE_MS) {
      this.reportSurfaceLost();
    }
  }

  private reportSurfaceLost(): void {
    if (this.surfaceLostReported) return;
    this.surfaceLostReported = true;
    this.cb.onSurfaceLost?.();
  }

  private disposeRenderer(): void {
    this.renderer?.dispose();
    this.renderer = null;
    this.surfaceLostAtMs = null;
    this.surfaceLostReported = false;
  }

  private configure(codecName: string, width: number, height: number, keyframeData?: Uint8Array): boolean {
    const { codecStr, hardwarePref: preferredHardware, isI444 } = selectCodecConfigForStream(
      codecName,
      keyframeData,
    );

    if (!codecStr) {
      this.fail(`Unsupported video codec: ${codecName}`);
      return false;
    }

    this.closeDecoderOnly();

    const generation = this.generation;
    this.currentCodecInfo = { codecName, isI444, hardwarePref: preferredHardware };
    try {
      this.decoder = new VideoDecoder({
        output: (frame) => {
          if (generation !== this.generation) { frame.close(); return; }
          if (this.acceptOutput(frame)) this.enqueue(frame);
        },
        error: (err) => {
          if (generation !== this.generation) return;
          this.downgradeHardwarePref();
          this.fail(err.message || 'VideoDecoder error');
        },
      });
      const cfg: VideoDecoderConfig = {
        codec: codecStr,
        optimizeForLatency: true,
        hardwareAcceleration: preferredHardware,
      };
      if (width > 0 && height > 0) {
        cfg.codedWidth = width;
        cfg.codedHeight = height;
      }
      this.decoder.configure(cfg);
      this.configured = true;
      this.recoveringFromBacklog = false;
      this.codec = codecName;
      this.codecConfigStr = codecStr;
      this.width = width;
      this.height = height;
      this.waitKey = true;
      return true;
    } catch (err) {
      this.downgradeHardwarePref();
      const msg = err instanceof Error ? err.message : String(err);
      this.fail(msg);
      return false;
    }
  }

  private getRenderer(canvas: RenderCanvas): VideoSurfaceRenderer | null {
    if (this.renderer) return this.renderer;
    this.renderer = createVideoRenderer(canvas, {
      preferWebGL: this.preferWebGL,
      onContextLost: () => {
        this.surfaceLostAtMs ??= performance.now();
      },
      onContextRestored: () => {
        this.disposeRenderer();
        const now = performance.now();
        this.markWaitingForKey(now);
        this.maybeRequestRefresh(now, 0, true);
      },
    });
    return this.renderer;
  }

  private enqueue(frame: VideoFrame): void {
    this.decodedCount += 1;
    if (this.pending) {
      // A newer frame decoded before the previous rAF painted; drop stale frame and count it.
      this.pending.close();
      this.droppedCount += 1;
    }
    this.pending = frame;
    // A warm surface can show the first frame or an isolated edit without
    // waiting for another animation tick. Keep cold desktop setup and any
    // burst with newer frames in flight on the display's normal cadence.
    if (typeof requestAnimationFrame !== 'function' ||
        (this.rafId === null && !this.inFlight.size && (this.lowLatency || this.renderer) &&
          performance.now() - this.lastPaintMs >= (this.lowLatency ? 16 : DESKTOP_ISOLATED_UPDATE_MS))) {
      this.paint();
      return;
    }
    if (this.rafId === null) {
      const generation = this.generation;
      this.rafId = requestAnimationFrame(() => {
        if (generation !== this.generation) return;
        this.rafId = null;
        this.paint();
      });
    }
  }

  private paint(): void {
    const frame = this.pending;
    this.pending = null;
    if (!frame) return;

    try {
      // Keep the first picture of each decoder generation. During recovery
      // only discard aged work, including frames that waited for a paint tick.
      if (this.recoveringFromBacklog && this.lastPaintMs !== -Infinity &&
          performance.now() - this.pendingSubmittedMs >= KEYFRAME_WAIT_REFRESH_MS) {
        this.droppedCount++;
        return;
      }
      // A packet may have been fresh on arrival but spent its budget in the
      // Worker port, codec or animation queue. Never release input on that paint.
      if (this.pendingDeadline !== undefined && performance.timeOrigin + performance.now() >= this.pendingDeadline) {
        this.droppedCount++;
        this.markWaitingForKey(performance.now());
        return;
      }
      const canvas = this.canvas;
      if (canvas) {
        const w = frame.displayWidth || frame.codedWidth;
        const h = frame.displayHeight || frame.codedHeight;
        if (this.verifySize && (w !== this.width || h !== this.height)) {
          this.droppedCount++;
          this.markWaitingForKey(performance.now());
          return;
        }
        if (w > 0 && h > 0) {
          const renderer = this.getRenderer(canvas);
          if (!renderer) {
            this.reportSurfaceLost();
          } else if (renderer.draw(frame, w, h)) {
            this.verifySize = false;
            this.renderedCount += 1;
            this.refresh.attempts = 0;
            if (!this.waitKey) this.refresh.waitingSinceMs = null;
            this.surfaceLostAtMs = null;
            this.surfaceLostReported = false;
            const now = performance.now();
            this.lastPaintMs = now;
            this.receiveToDrawMs = this.pendingReceivedAtEpochMs === undefined ? undefined
              : Math.max(0, performance.timeOrigin + now - this.pendingReceivedAtEpochMs);
            this.cb.onOutput(w, h, this.renderedCount, now, this.pendingDeadline);
            this.caret.sample(frame, now);
          } else {
            this.markSurfaceLost(performance.now());
          }
        }
      }
    } finally {
      frame.close();
    }
  }

  private fail(message: string): void {
    const now = performance.now();
    this.markWaitingForKey(now);
    this.configured = false;
    this.closeDecoderOnly();
    this.cb.onError(message);
    this.maybeRequestRefresh(now, 0, true);
  }

  private closeDecoderOnly(): void {
    this.cancelCaret();
    this.generation++;
    this.inFlight.clear();
    this.firstSubmittedMs = null;
    this.generationHasOutput = false;
    this.currentCodecInfo = null;
    this.lastOutputTimestampUs = 0;
    this.lastPaintMs = -Infinity;
    this.receiveToDrawMs = this.pendingReceivedAtEpochMs = undefined;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.pending) {
      this.pending.close();
      this.pending = null;
      this.droppedCount++;
    }
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') {
          this.decoder.close();
        }
      } catch {
        // Ignore close race
      }
      this.decoder = null;
    }
  }

  close(preserveFrame = false): void {
    this.closeDecoderOnly();
    this.deferRefresh = false;
    this.verifySize = false;
    this.display = undefined;
    this.recoveringFromBacklog = false;
    if (!preserveFrame || this.surfaceLostAtMs !== null) {
      this.disposeRenderer();
    }
    this.configured = false;
    this.waitKey = true;
    this.refresh = createRefreshState();
    this.lastTimestampUs = 0;
    this.lastReferenceOnlyUs = 0;
    this.decodeLatencyMs = 0;
    this.codec = '';
    this.codecConfigStr = '';
    this.width = 0;
    this.height = 0;
    this.decodedCount = 0;
    this.renderedCount = 0;
    this.droppedCount = 0;
    this.backlogRecoveryCount = 0;
  }
}
