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

/**
 * M11 enhancement: expanded H.264 profile probing (Constrained Baseline, Main, High)
 * for broader Chromium, Edge, and Safari/iOS WebCodecs compatibility.
 */
export const WEB_CODECS: readonly CodecProbeEntry[] = [
  { name: 'vp8', candidates: ['vp8'] },
  { name: 'vp9', candidates: ['vp09.00.41.08', 'vp09.00.10.08'] },
  { name: 'av1', candidates: ['av01.0.08M.08'] },
  { name: 'h264', candidates: ['avc1.640033', 'avc1.4D4033', 'avc1.42E033', 'avc1.42E01F'] },
  { name: 'h265', candidates: ['hev1.1.6.L93.B0'] },
];

export const WEB_CODECS_I444: ReadonlyArray<{
  name: 'vp9' | 'av1';
  candidates: readonly string[];
}> = [
  { name: 'vp9', candidates: ['vp09.01.41.08', 'vp09.01.10.08'] },
  { name: 'av1', candidates: ['av01.1.08M.08'] },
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

export interface ResolvedDecoderPrefs {
  hardwarePrefs: Partial<Record<CodecProbeEntry['name'], HardwareAcceleration>>;
  i444HardwarePrefs: Partial<Record<'vp9' | 'av1', HardwareAcceleration>>;
  codecStrings: Partial<Record<CodecProbeEntry['name'], string>>;
  i444CodecStrings: Partial<Record<'vp9' | 'av1', string>>;
}

export function getResolvedHardwarePrefs(): Partial<Record<CodecProbeEntry['name'], HardwareAcceleration>> {
  return { ...resolvedHardwarePref };
}

export function getResolvedDecoderPrefs(): ResolvedDecoderPrefs {
  return {
    hardwarePrefs: { ...resolvedHardwarePref },
    i444HardwarePrefs: { ...resolvedI444HardwarePref },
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
): { codecStr: string | undefined; hardwarePref: HardwareAcceleration; isI444: boolean } {
  if (codecName === 'vp9' && keyframeData && detectVp9Profile(keyframeData) === 1) {
    return {
      codecStr: resolvedI444CodecStrings.vp9 ?? 'vp09.01.41.08',
      hardwarePref: resolvedI444HardwarePref.vp9 ?? 'no-preference',
      isI444: true,
    };
  }
  if (codecName === 'av1' && keyframeData && detectAv1SeqProfile(keyframeData) === 1) {
    return {
      codecStr: resolvedI444CodecStrings.av1 ?? 'av01.1.08M.08',
      hardwarePref: resolvedI444HardwarePref.av1 ?? 'no-preference',
      isI444: true,
    };
  }
  const name = codecName as CodecProbeEntry['name'];
  return {
    codecStr: resolvedCodecStrings[name] ?? WEB_CODECS.find((c) => c.name === codecName)?.candidates[0],
    hardwarePref: resolvedHardwarePref[name] ?? 'no-preference',
    isI444: false,
  };
}

/** Max queued frames in VideoDecoder before shedding delta frames to prevent multi-second latency. */
export const MAX_DECODE_QUEUE_SIZE = 6;
/** If delta frames keep arriving while waiting for a keyframe longer than this, request a refresh. */
export const KEYFRAME_WAIT_REFRESH_MS = 800;
/** Minimum spacing between automatic keyframe refresh requests. */
export const REFRESH_COOLDOWN_MS = 2000;
/** Grace period before replacing a permanently lost WebGL2 surface. */
export const SURFACE_LOST_GRACE_MS = 1500;
const STALL_REFRESH_BACKOFF_MS = [2000, 4000, 8000, 16000] as const;
const MAX_STALL_REFRESH_ATTEMPTS = STALL_REFRESH_BACKOFF_MS.length + 1;

/**
 * Computes a strictly monotonic microsecond timestamp for EncodedVideoChunk.
 * Prevents duplicate-timestamp frame drops/reordering when two packets arrive within the same
 * coarse browser performance.now() tick.
 */
export function nextMonotonicTimestampUs(lastTimestampUs: number, nowMs: number): number {
  const candidate = Math.max(0, Math.round(nowMs * 1000));
  return candidate > lastTimestampUs ? candidate : lastTimestampUs + 1;
}

/**
 * Decides whether the decoder should request a keyframe refresh while stalled waiting for a keyframe
 * or when VideoDecoder's internal queue has grown too deep.
 */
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

    await Promise.all(
      WEB_CODECS.map(async (entry) => {
        for (const hardwareAcceleration of ['prefer-hardware', 'no-preference'] as const) {
          for (const codec of entry.candidates) {
            try {
              const check = await VideoDecoder.isConfigSupported({
                codec,
                optimizeForLatency: true,
                hardwareAcceleration,
              });
              if (check.supported) {
                result[entry.name] = true;
                resolvedCodecStrings[entry.name] = codec;
                resolvedHardwarePref[entry.name] = hardwareAcceleration;
                return;
              }
            } catch {
              // Try next candidate profile or software fallback
            }
          }
        }
      }),
    );

    await Promise.all(
      WEB_CODECS_I444.map(async (entry) => {
        if (!result[entry.name]) return;
        for (const hardwareAcceleration of ['prefer-hardware', 'no-preference'] as const) {
          for (const codec of entry.candidates) {
            try {
              const check = await VideoDecoder.isConfigSupported({
                codec,
                optimizeForLatency: true,
                hardwareAcceleration,
              });
              if (check.supported) {
                result.i444![entry.name] = true;
                resolvedI444CodecStrings[entry.name] = codec;
                resolvedI444HardwarePref[entry.name] = hardwareAcceleration;
                return;
              }
            } catch {
              // Try next candidate profile or software fallback
            }
          }
        }
      }),
    );

    return result;
  })();

  cachedCodecProbe = { ctor: VideoDecoder, promise };
  const resolved = await promise;
  return { ...resolved, ...(resolved.i444 && { i444: { ...resolved.i444 } }) };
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
  waitingForKey: boolean;
}

export interface CheckStallOptions {
  expectFrame?: boolean;
  recovering?: boolean;
  /** The transport owns recovery until its video queue has drained. */
  deferRefresh?: boolean;
}

export interface RemoteDecoderCallbacks {
  onOutput: (width: number, height: number, renderedCount: number, nowMs: number) => void;
  onError: (message: string) => void;
  onNeedRefresh: () => void;
  onSurfaceLost?: (reason?: 'surface' | 'worker') => void;
}

export interface RemoteDecoderOptions {
  preferWebGL?: boolean;
  initialRefresh?: RefreshState;
}

export class RemoteDecoder {
  private decoder: VideoDecoder | null = null;
  private readonly caret = new CaretWatch();
  private display?: number;
  private canvas: RenderCanvas | null = null;
  private renderer: VideoSurfaceRenderer | null = null;
  private readonly preferWebGL: boolean;
  private configured = false;
  private waitKey = true;
  private verifySize = false;
  private recoveringFromBacklog = false;
  private deferRefresh = false;
  private generation = 0;
  private readonly inFlight = new Map<number, number>();
  private firstSubmittedMs: number | null = null;
  private generationHasOutput = false;
  private lastOutputTimestampUs = 0;
  private decodeLatencyMs = 0;
  private refresh: RefreshState;
  private lastTimestampUs = 0;
  private codec = '';
  private codecConfigStr = '';
  private currentCodecInfo: { codecName: string; isI444: boolean } | null = null;
  private surfaceLostAtMs: number | null = null;
  private surfaceLostReported = false;
  private width = 0;
  private height = 0;
  private pending: VideoFrame | null = null;
  private rafId: number | null = null;
  private decodedCount = 0;
  private renderedCount = 0;
  private droppedCount = 0;
  private backlogRecoveryCount = 0;
  private readonly cb: RemoteDecoderCallbacks;

  constructor(cb: RemoteDecoderCallbacks, options?: RemoteDecoderOptions) {
    this.cb = cb;
    this.preferWebGL = options?.preferWebGL === true;
    this.refresh = options?.initialRefresh ?? createRefreshState();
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
    const expectRecovery = options?.recovering === true || (options?.expectFrame === true && this.renderedCount === 0 && this.waitKey);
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
      this.renderer?.dispose();
      this.renderer = null;
      this.canvas = canvas;
    }
    if (!canvas) return;

    const nowMs = performance.now();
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
    if (queueSize > MAX_DECODE_QUEUE_SIZE || this.oldestFrameAge(nowMs) >= KEYFRAME_WAIT_REFRESH_MS) {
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
    this.refresh.waitingSinceMs = null;
    this.lastTimestampUs = nextMonotonicTimestampUs(this.lastTimestampUs, nowMs);

    try {
      this.firstSubmittedMs ??= nowMs;
      this.inFlight.set(this.lastTimestampUs, nowMs);
      this.decoder.decode(
        new EncodedVideoChunk({
          type: packet.key ? 'key' : 'delta',
          timestamp: this.lastTimestampUs,
          data: packet.data,
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.fail(msg);
    }
  }

  private oldestFrameAge(nowMs: number): number {
    const oldest = this.inFlight.values().next().value;
    return oldest === undefined ? 0 : Math.max(0, nowMs - oldest);
  }

  private acceptOutput(frame: VideoFrame): boolean {
    this.generationHasOutput = true;
    if (frame.timestamp < this.lastOutputTimestampUs) {
      this.decodedCount++;
      this.droppedCount++;
      frame.close();
      return false;
    }
    this.lastOutputTimestampUs = frame.timestamp;
    const submittedMs = this.inFlight.get(frame.timestamp);
    if (submittedMs !== undefined) this.decodeLatencyMs = Math.max(0, performance.now() - submittedMs);
    // A chunk need not emit exactly one frame. Retire older submissions when a
    // newer output arrives, and reject their late output above instead of letting
    // non-displayed codec inputs accumulate as phantom outstanding frames.
    for (const timestamp of this.inFlight.keys()) {
      if (timestamp > frame.timestamp) break;
      this.inFlight.delete(timestamp);
    }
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
    if (!this.currentCodecInfo || this.generationHasOutput) return;
    const { codecName, isI444 } = this.currentCodecInfo;
    if (isI444 && (codecName === 'vp9' || codecName === 'av1')) {
      if (resolvedI444HardwarePref[codecName] === 'prefer-hardware') {
        resolvedI444HardwarePref[codecName] = 'no-preference';
      }
      return;
    }
    const prefKey = codecName as CodecProbeEntry['name'];
    if (resolvedHardwarePref[prefKey] === 'prefer-hardware') {
      resolvedHardwarePref[prefKey] = 'no-preference';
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
    this.currentCodecInfo = { codecName, isI444 };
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
    if (typeof requestAnimationFrame !== 'function') {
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
            this.cb.onOutput(w, h, this.renderedCount, now);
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
    this.cb.onError(message);
    const now = performance.now();
    this.markWaitingForKey(now);
    this.configured = false;
    this.closeDecoderOnly();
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
