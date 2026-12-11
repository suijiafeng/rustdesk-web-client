import type { ErrorPayload } from '../../shared/errors';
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

const resolvedCodecStrings: Partial<Record<CodecProbeEntry['name'], string>> = {
  vp8: 'vp8',
  vp9: 'vp09.00.41.08',
  av1: 'av01.0.08M.08',
  h264: 'avc1.640033',
  h265: 'hev1.1.6.L93.B0',
};

const resolvedHardwarePref: Partial<Record<CodecProbeEntry['name'], HardwareAcceleration>> = {};

export function getResolvedHardwarePrefs(): Partial<Record<CodecProbeEntry['name'], HardwareAcceleration>> {
  return { ...resolvedHardwarePref };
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

/** Max queued frames in VideoDecoder before shedding delta frames to prevent multi-second latency. */
export const MAX_DECODE_QUEUE_SIZE = 6;
/** If delta frames keep arriving while waiting for a keyframe longer than this, request a refresh. */
export const KEYFRAME_WAIT_REFRESH_MS = 800;
/** Minimum spacing between automatic keyframe refresh requests. */
export const REFRESH_COOLDOWN_MS = 2000;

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
}): boolean {
  if (params.nowMs - params.lastRefreshMs < REFRESH_COOLDOWN_MS) {
    return false;
  }
  if (params.decodeQueueSize > MAX_DECODE_QUEUE_SIZE) {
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
      reported: true,
    };
  }

  if (cachedCodecProbe && cachedCodecProbe.ctor === VideoDecoder) {
    const cached = await cachedCodecProbe.promise;
    return { ...cached };
  }

  const promise = (async (): Promise<CodecSupport> => {
    const result: CodecSupport = {
      vp8: false,
      vp9: false,
      h264: false,
      h265: false,
      av1: false,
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

    return result;
  })();

  cachedCodecProbe = { ctor: VideoDecoder, promise };
  const resolved = await promise;
  return { ...resolved };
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

export interface RemoteDecoderCallbacks {
  onOutput: (width: number, height: number, renderedCount: number, nowMs: number) => void;
  onError: (message: string) => void;
  onNeedRefresh: () => void;
}

export interface RemoteDecoderOptions {
  preferWebGL?: boolean;
}

export class RemoteDecoder {
  private decoder: VideoDecoder | null = null;
  private canvas: RenderCanvas | null = null;
  private renderer: VideoSurfaceRenderer | null = null;
  private readonly preferWebGL: boolean;
  private configured = false;
  private waitKey = true;
  private recoveringFromBacklog = false;
  private generation = 0;
  private readonly inFlight = new Map<number, number>();
  private firstSubmittedMs: number | null = null;
  private generationHasOutput = false;
  private lastOutputTimestampUs = 0;
  private decodeLatencyMs = 0;
  private waitingSinceMs: number | null = null;
  private lastRefreshMs = 0;
  private lastTimestampUs = 0;
  private codec = '';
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

  /** Called by the session's existing stats tick, including when no new video arrives. */
  checkStall(): void {
    const nowMs = performance.now();
    const queueSize = Math.max(this.decoder?.decodeQueueSize ?? 0, this.inFlight.size);
    if (queueSize > MAX_DECODE_QUEUE_SIZE || this.oldestFrameAge(nowMs) >= KEYFRAME_WAIT_REFRESH_MS) {
      this.recoveringFromBacklog = true;
      this.markWaitingForKey(nowMs);
    }
    this.maybeRequestRefresh(nowMs, queueSize);
  }

  push(packet: VideoPacket, canvas: RenderCanvas | null): void {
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

    if (!this.configured || this.codec !== packet.codecName || sizeChanged) {
      if (!packet.key) {
        this.markWaitingForKey(nowMs);
        this.maybeRequestRefresh(nowMs, 0);
        return;
      }
      if (!this.configure(packet.codecName, packet.width, packet.height)) {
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
      if (!this.configure(packet.codecName, packet.width, packet.height)) return;
      this.backlogRecoveryCount++;
    }

    if (this.waitKey && !packet.key) {
      this.markWaitingForKey(nowMs);
      this.maybeRequestRefresh(nowMs, queueSize);
      return;
    }

    this.waitKey = false;
    this.waitingSinceMs = null;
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
    if (this.waitingSinceMs === null) {
      this.waitingSinceMs = nowMs;
    }
  }

  private maybeRequestRefresh(nowMs: number, decodeQueueSize: number): void {
    if (
      shouldRequestKeyframeRefresh({
        waitingForKey: this.waitKey,
        waitingSinceMs: this.waitingSinceMs,
        decodeQueueSize,
        oldestFrameAgeMs: this.oldestFrameAge(nowMs),
        lastRefreshMs: this.lastRefreshMs,
        nowMs,
      })
    ) {
      this.lastRefreshMs = nowMs;
      this.cb.onNeedRefresh();
    }
  }

  private configure(codecName: string, width: number, height: number): boolean {
    const codecStr =
      resolvedCodecStrings[codecName as CodecProbeEntry['name']] ??
      WEB_CODECS.find((c) => c.name === codecName)?.candidates[0];

    if (!codecStr) {
      this.fail(`Unsupported video codec: ${codecName}`);
      return false;
    }

    this.closeDecoderOnly();

    const generation = this.generation;
    try {
      this.decoder = new VideoDecoder({
        output: (frame) => {
          if (generation !== this.generation) { frame.close(); return; }
          if (this.acceptOutput(frame)) this.enqueue(frame);
        },
        error: (err) => {
          if (generation !== this.generation) return;
          const prefKey = codecName as CodecProbeEntry['name'];
          if (!this.generationHasOutput && resolvedHardwarePref[prefKey] === 'prefer-hardware') {
            resolvedHardwarePref[prefKey] = 'no-preference';
          }
          this.fail(err.message || 'VideoDecoder error');
        },
      });
      const preferredHardware =
        resolvedHardwarePref[codecName as CodecProbeEntry['name']] ?? 'no-preference';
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
      this.width = width;
      this.height = height;
      this.waitKey = true;
      this.waitingSinceMs = null;
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.fail(msg);
      return false;
    }
  }

  private getRenderer(canvas: RenderCanvas): VideoSurfaceRenderer | null {
    if (this.renderer) return this.renderer;
    this.renderer = createVideoRenderer(canvas, { preferWebGL: this.preferWebGL });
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
        if (w > 0 && h > 0) {
          const renderer = this.getRenderer(canvas);
          if (renderer && renderer.draw(frame, w, h)) {
            this.renderedCount += 1;
            this.cb.onOutput(w, h, this.renderedCount, performance.now());
          }
        }
      }
    } finally {
      frame.close();
    }
  }

  private fail(message: string): void {
    this.cb.onError(message);
    this.lastRefreshMs = performance.now();
    this.cb.onNeedRefresh();
    this.waitKey = true;
    this.waitingSinceMs = null;
    this.configured = false;
    this.closeDecoderOnly();
  }

  private closeDecoderOnly(): void {
    this.generation++;
    this.inFlight.clear();
    this.firstSubmittedMs = null;
    this.generationHasOutput = false;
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

  close(): void {
    this.closeDecoderOnly();
    this.recoveringFromBacklog = false;
    this.renderer?.dispose();
    this.renderer = null;
    this.configured = false;
    this.waitKey = true;
    this.waitingSinceMs = null;
    this.lastRefreshMs = 0;
    this.lastTimestampUs = 0;
    this.decodeLatencyMs = 0;
    this.codec = '';
    this.width = 0;
    this.height = 0;
    this.decodedCount = 0;
    this.renderedCount = 0;
    this.droppedCount = 0;
    this.backlogRecoveryCount = 0;
  }
}
