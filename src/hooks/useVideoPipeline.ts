import { recordIssue } from '../lib/errorLog';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createSessionStatsStore, type TelemetryStore } from '../lib/sessionStats';
import { advanceVideoPacing, createVideoPacing, type VideoPacingState } from '../lib/videoPacing';
import type { DesktopPower } from './useDesktopIdle';
import type { ConnectionPhase } from '../types';
import { webCodecsError } from '../lib/decoder';
import { OffscreenRemoteDecoder, type VideoDecoderController } from '../lib/workerDecoder';
import type { SessionWarning } from '../lib/errors';
import type { ClientMessage, QualityLevel } from '../lib/protocol';
import {
  computeFrameRates, createFrameStats, recordRenderedFrame, recordRxFrame,
  type FrameStatsState,
} from '../lib/stats';

export { EMPTY_STATS } from '../lib/sessionStats';

interface Options {
  phase: ConnectionPhase;
  send: (message: ClientMessage) => void;
  powerRef?: React.RefObject<DesktopPower>;
  targetFps?: number;
  quality?: QualityLevel;
  customBitrate?: number;
  /** Explicit quality/codec changes also restore the host's user-selected FPS cap. */
  settingsKey?: string;
  telemetryStore?: TelemetryStore;
  onNetworkDegrade?: () => void;
}

export function useVideoPipeline({ phase, send, powerRef, targetFps, quality, customBitrate, settingsKey, telemetryStore, onNetworkDegrade }: Options) {
  const [statsStore] = useState(createSessionStatsStore);
  const { setStats } = statsStore;
  const videoLayout = useSyncExternalStore(statsStore.subscribeLayout, statsStore.getLayoutSnapshot, statsStore.getLayoutSnapshot);
  const [sessionWarning, setSessionWarning] = useState<SessionWarning | null>(webCodecsError);
  const [hasRenderedFrame, setHasRenderedFrame] = useState(false);
  const clearRenderedFrame = useCallback(() => setHasRenderedFrame(false), []);
  const decoderRef = useRef<VideoDecoderController | null>(null);
  const pacingRef = useRef<VideoPacingState | null>(null);
  const networkTipShownRef = useRef(false);
  const onNetworkDegradeRef = useRef(onNetworkDegrade);
  onNetworkDegradeRef.current = onNetworkDegrade;
  const sizeRef = useRef({ width: 1280, height: 720 });
  const redrawRafRef = useRef<{ outer: number | null; inner: number | null }>({ outer: null, inner: null });

  const cancelScheduledRedraw = useCallback(() => {
    if (redrawRafRef.current.outer !== null) {
      cancelAnimationFrame(redrawRafRef.current.outer);
      redrawRafRef.current.outer = null;
    }
    if (redrawRafRef.current.inner !== null) {
      cancelAnimationFrame(redrawRafRef.current.inner);
      redrawRafRef.current.inner = null;
    }
  }, []);

  const scheduleRedraw = useCallback(() => {
    if (typeof requestAnimationFrame !== 'function') {
      decoderRef.current?.redraw();
      return;
    }
    cancelScheduledRedraw();
    // Wait for layout/viewport updates to commit before re-presenting the last WebGL2 texture.
    redrawRafRef.current.outer = requestAnimationFrame(() => {
      redrawRafRef.current.outer = null;
      redrawRafRef.current.inner = requestAnimationFrame(() => {
        redrawRafRef.current.inner = null;
        decoderRef.current?.redraw();
      });
    });
  }, [cancelScheduledRedraw]);

  // Frame sampling-rate telemetry refs (avoiding 60Hz React setState per frame)
  const frameStatsRef = useRef<FrameStatsState>(createFrameStats());
  const statAccRef = useRef({
    width: 0,
    height: 0,
    decoded: 0,
    dropped: 0,
    lastDelayMs: 0,
    lastCodec: '—',
  });

  const publishStatsSnapshot = useCallback((nowMs: number) => {
    const rates = computeFrameRates(frameStatsRef.current, nowMs);
    const decMetrics = decoderRef.current?.getMetrics();
    const acc = statAccRef.current;
    const decoded = decMetrics ? decMetrics.renderedCount : acc.decoded;
    const dropped = decMetrics ? decMetrics.droppedCount : acc.dropped;
    const decodeQueueSize = decMetrics?.decodeQueueSize ?? 0;
    const inFlightFrames = decMetrics?.inFlightFrames ?? 0;
    const oldestFrameAgeMs = Math.round(decMetrics?.oldestFrameAgeMs ?? 0);
    const decodeLatencyMs = Math.round(decMetrics?.decodeLatencyMs ?? 0);
    const effectiveFps = powerRef?.current === 'paused' ? 0
      : powerRef?.current === 'reduced' ? 5 : pacingRef.current?.effectiveFps;
    setStats((prev) => {
      const nextWidth = acc.width > 0 ? acc.width : prev.width;
      const nextHeight = acc.height > 0 ? acc.height : prev.height;
      const nextCodec = acc.lastCodec !== '—' ? acc.lastCodec : prev.codec;
      if (
        prev.codec === nextCodec &&
        prev.width === nextWidth &&
        prev.height === nextHeight &&
        prev.fps === rates.fps &&
        prev.rxFps === rates.rxFps &&
        prev.renderFps === rates.renderFps &&
        prev.decodeQueueSize === decodeQueueSize &&
        prev.inFlightFrames === inFlightFrames &&
        prev.oldestFrameAgeMs === oldestFrameAgeMs &&
        prev.decodeLatencyMs === decodeLatencyMs &&
        prev.effectiveFps === effectiveFps &&
        prev.bitrate === rates.bitrate &&
        prev.delayMs === acc.lastDelayMs &&
        prev.decoded === decoded &&
        prev.dropped === dropped &&
        prev.streamState === rates.streamState
      ) {
        return prev;
      }
      return {
        codec: nextCodec,
        width: nextWidth,
        height: nextHeight,
        fps: rates.fps,
        rxFps: rates.rxFps,
        renderFps: rates.renderFps,
        decodeQueueSize,
        inFlightFrames,
        oldestFrameAgeMs,
        decodeLatencyMs,
        effectiveFps,
        delayMs: acc.lastDelayMs,
        bitrate: rates.bitrate,
        decoded,
        dropped,
        streamState: rates.streamState,
      };
    });
  }, [powerRef]);

  const ensureDecoder = useCallback(() => {
    if (!decoderRef.current) {
      decoderRef.current = new OffscreenRemoteDecoder({
        onOutput: (w, h, renderedCount, nowMs) => {
          const sizeChanged = sizeRef.current.width !== w || sizeRef.current.height !== h;
          sizeRef.current = { width: w, height: h };
          statAccRef.current.width = w;
          statAccRef.current.height = h;
          statAccRef.current.decoded = renderedCount;
          recordRenderedFrame(frameStatsRef.current, nowMs);
          if (renderedCount === 1 || sizeChanged) {
            publishStatsSnapshot(nowMs);
            if (renderedCount === 1) {
              setHasRenderedFrame(true);
              scheduleRedraw();
            }
          }
        },
        onError: (detail) => {
          void recordIssue('logSession', { code: 'CODEC_FAILED', stage: 'codec', detail });
          setSessionWarning({ code: 'CODEC_FAILED', stage: 'codec', detail });
        },
        onNeedRefresh: () => {
          send({ type: 'refresh' });
        },
      });
    }
    return decoderRef.current;
  }, [publishStatsSnapshot, scheduleRedraw, send]);

  const noteFrame = useCallback(
    (codecName: string, w: number, h: number, byteLen: number, delayMs: number) => {
      const now = performance.now();
      const firstOrCodecChange =
        frameStatsRef.current.totalRx === 0 ||
        statAccRef.current.lastCodec !== codecName ||
        (w > 0 && statAccRef.current.width !== w) ||
        (h > 0 && statAccRef.current.height !== h);

      recordRxFrame(frameStatsRef.current, now, byteLen);
      statAccRef.current.lastCodec = codecName;
      statAccRef.current.lastDelayMs = Math.max(0, Math.round(delayMs));
      if (w > 0) statAccRef.current.width = w;
      if (h > 0) statAccRef.current.height = h;

      if (firstOrCodecChange) {
        publishStatsSnapshot(now);
      }
    },
    [publishStatsSnapshot],
  );

  // Publish real-time sampling FPS, bitrate, and idle-screen decay at a steady 4Hz cadence
  useEffect(() => {
    if (phase !== 'live') return;
    const timer = window.setInterval(() => {
      const nowMs = performance.now();
      const saving = powerRef && powerRef.current !== 'active';
      const visible = document.visibilityState !== 'hidden' && !saving;
      if (visible) decoderRef.current?.checkStall();
      const metrics = decoderRef.current?.getMetrics();
      if (!saving && metrics && pacingRef.current) {
        const telemetry = telemetryStore?.getSnapshot();
        const next = advanceVideoPacing(pacingRef.current, {
          ...metrics,
          nowMs,
          visible,
          networkRttMs: telemetry?.pacingRtt,
          networkDroppedFrames: telemetry?.gatewayVideo?.droppedFrames,
          networkRecovering: telemetry?.gatewayVideo?.recovering,
          networkQueuedBytes: telemetry?.gatewayVideo?.queuedBytes,
        });
        pacingRef.current = next.state;
        // Dynamic quality/FPS adjustments omit codec so the host adjusts bitrate/rate without a keyframe stall.
        if (next.fps !== undefined) {
          send({
            type: 'quality',
            fps: next.fps,
            ...(next.quality !== undefined && { quality: next.quality }),
            ...(next.customQuality !== undefined && { customQuality: next.customQuality }),
          });
          if (next.reason === 'network' && !networkTipShownRef.current) {
            networkTipShownRef.current = true;
            onNetworkDegradeRef.current?.();
          }
        }
      }
      publishStatsSnapshot(nowMs);
    }, 250);
    return () => window.clearInterval(timer);
  }, [phase, powerRef, publishStatsSnapshot, send, telemetryStore]);

  useEffect(() => {
    networkTipShownRef.current = false;
    pacingRef.current =
      phase === 'live' && targetFps !== undefined
        ? createVideoPacing(targetFps, quality, customBitrate)
        : null;
  }, [phase, targetFps, quality, customBitrate, settingsKey]);

  useEffect(() => {
    if (phase !== 'live') {
      cancelScheduledRedraw();
      return;
    }
    scheduleRedraw();
    return cancelScheduledRedraw;
  }, [phase, scheduleRedraw, cancelScheduledRedraw]);

  return {
    statsStore, videoLayout, setStats, sessionWarning, setSessionWarning,
    hasRenderedFrame, clearRenderedFrame,
    decoderRef, sizeRef, frameStatsRef, statAccRef,
    ensureDecoder, noteFrame, scheduleRedraw,
    resumeFps: () => pacingRef.current?.effectiveFps ?? targetFps ?? 30,
  };
}
