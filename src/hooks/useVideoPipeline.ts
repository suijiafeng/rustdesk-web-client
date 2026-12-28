import { recordIssue } from '../lib/errorLog';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createSessionStatsStore, type PacingSnapshot, type TelemetryStore, type VideoLayout } from '../lib/sessionStats';
import { createVideoMotion } from '../lib/videoMotion';
import { TREND_SECONDS } from '../lib/diagnosticTrends';
import {
  advanceVideoPacing, createVideoPacing, hasMobileDeliveryPressure,
  type VideoPacingResult, type VideoPacingState,
} from '../lib/videoPacing';
import type { DesktopPower } from './useDesktopIdle';
import type { ConnectionPhase } from '../types';
import { KEYFRAME_WAIT_REFRESH_MS, NETWORK_FRAME_LAG_MS, type DecoderMetrics } from '../lib/decoder';
import { VIDEO_RESUME_BYTES } from '../../shared/videoBuffer';
import { OffscreenRemoteDecoder, type VideoDecoderController } from '../lib/workerDecoder';
import type { SessionWarning } from '../lib/errors';
import type { I18nKey } from '../lib/i18n';
import type { ClientMessage, GatewayVideoStats, QualityLevel } from '../lib/protocol';
import {
  computeFrameRates, createFrameStats, recordRenderedFrame, recordRxFrame,
  type FrameStatsState,
} from '../lib/stats';

export { EMPTY_STATS } from '../lib/sessionStats';

const MAX_SURFACE_RECOVERIES = 3;
const STABLE_RENDER_MS = 10_000;
const MANUAL_REFRESH_TIMEOUT_MS = 5000;
const MANUAL_REFRESH_COOLDOWN_MS = 1000;
const KEY_SAMPLE_QUIET_MS = 250;
const KEY_SAMPLE_TIMEOUT_MS = 4000;
type RefreshNotice = (key: I18nKey, error?: boolean, cause?: unknown) => void;

function transportBusy(video?: GatewayVideoStats): boolean {
  return !!video && (video.recovering || (video.receiveQueuedBytes ?? video.queuedBytes) > VIDEO_RESUME_BYTES);
}

interface Options {
  mobile?: boolean;
  phase: ConnectionPhase;
  onWarning: (warning: SessionWarning) => void;
  send: (message: ClientMessage) => boolean | void;
  powerRef?: React.RefObject<DesktopPower>;
  inputBlockedRef: React.RefObject<boolean>;
  targetFps?: number;
  quality?: QualityLevel;
  customBitrate?: number;
  /** Explicit quality/codec changes also restore the host's user-selected FPS cap. */
  settingsKey?: string;
  telemetryStore?: TelemetryStore;
}

export function useVideoPipeline({ phase, onWarning, send, powerRef, inputBlockedRef, targetFps, quality, customBitrate, settingsKey, telemetryStore, mobile = false }: Options) {
  const [statsStore] = useState(() => telemetryStore?.statsStore ?? createSessionStatsStore());
  const { setStats } = statsStore;
  const videoLayout = useSyncExternalStore(statsStore.subscribeLayout, statsStore.getLayoutSnapshot, statsStore.getLayoutSnapshot);
  const lastPaintedLayout = useRef<VideoLayout | null>(null);
  const [picture, setPicture] = useState<'empty' | 'recovering' | 'current' | VideoLayout>('empty');
  const stalledSince = useRef<number | null>(null);
  const pendingPaintDeadline = useRef<number | null>(null);
  const keySample = useRef<{ sentAt: number; timing?: PacingSnapshot['keyTiming'] } | null>(null);
  const [pictureRefreshPending, setPictureRefreshPending] = useState(false);
  const manualRefresh = useRef<{ requestedAtEpochMs: number; timer: number; notify: RefreshNotice } | null>(null);
  const lastManualRefreshAt = useRef(-Infinity);
  const cancelManualRefresh = useCallback(() => {
    const request = manualRefresh.current;
    if (!request) return;
    manualRefresh.current = null;
    window.clearTimeout(request.timer);
    setPictureRefreshPending(false);
  }, []);

  // A request is local feedback, not a new connection/recovery state. Cancel
  // its timer when the live session ends rather than reporting on another host.
  useEffect(() => {
    if (phase === 'live') return cancelManualRefresh;
  }, [phase, cancelManualRefresh]);

  function requestPictureRefresh(notify: RefreshNotice): boolean {
    if (phase !== 'live' || powerRef?.current === 'paused' || inputBlockedRef.current ||
        !lastPaintedLayout.current || manualRefresh.current) return false;
    const now = performance.now();
    if (now - lastManualRefreshAt.current < MANUAL_REFRESH_COOLDOWN_MS) {
      notify('pictureRefreshRecent');
      return false;
    }
    lastManualRefreshAt.current = now;
    // Mark the request before send; a later paint may resolve it, but the
    // transport itself only acknowledges receipt of our request locally.
    const request = {
      requestedAtEpochMs: performance.timeOrigin + now,
      timer: 0,
      notify,
    };
    request.timer = window.setTimeout(() => {
      if (manualRefresh.current !== request) return;
      cancelManualRefresh();
      notify('pictureRefreshTimeout', true);
    }, MANUAL_REFRESH_TIMEOUT_MS);
    manualRefresh.current = request;
    setPictureRefreshPending(true);
    try {
      if (send({ type: 'refresh' }) === false) throw new Error('Picture refresh request not sent');
      notify('pictureRefreshRequested');
      return true;
    } catch (error) {
      cancelManualRefresh();
      notify('pictureRefreshFailed', true, error);
      return false;
    }
  }
  const retainedLayout = typeof picture === 'object' ? picture : null;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [canvasKey, setCanvasKey] = useState(0);
  const requestedCanvas = useRef(0);
  const mountedCanvas = useRef<number | null>(null);
  const afterMount = useRef<'warmUp' | 'refresh' | null>(null);
  const preferWebGLRef = useRef(true);
  const disableWorkerRef = useRef(false);
  const surfaceRecoveriesRef = useRef<{ attempts: number; firstPaintMs: number | null }>({
    attempts: 0, firstPaintMs: null,
  });
  const clearRenderedFrame = useCallback(() => {
    keySample.current = null;
    cancelManualRefresh();
    lastManualRefreshAt.current = -Infinity;
    lastPaintedLayout.current = null;
    pendingPaintDeadline.current = null;
    stalledSince.current = null;
    inputBlockedRef.current = true;
    setPicture('empty');
  }, [inputBlockedRef, cancelManualRefresh]);
  const decoderRef = useRef<VideoDecoderController | null>(null);
  const pacingRef = useRef<VideoPacingState | null>(null);
  const motionRef = useRef<ReturnType<typeof createVideoMotion> | null>(null);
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
  // A quiet desktop makes the next new frame useful for troubleshooting.
  // Store only times. An unrelated update can also be the next frame.
  const noteKeySent = useCallback(() => {
    const now = performance.now();
    const last = frameStatsRef.current.lastRxTs;
    if (last === null || now - last < KEY_SAMPLE_QUIET_MS || document.visibilityState === 'hidden') return;
    const sample = keySample.current;
    if (sample && !sample.timing && now - sample.sentAt < KEY_SAMPLE_TIMEOUT_MS) return;
    keySample.current = { sentAt: now };
  }, []);
  const statAccRef = useRef({
    width: 0,
    height: 0,
    decoded: 0,
    dropped: 0,
    lastDelayMs: 0,
    lastCodec: '—',
  });

  const publishStatsSnapshot = useCallback((nowMs: number, rates = computeFrameRates(frameStatsRef.current, nowMs)) => {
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
    const pacing = powerRef && powerRef.current !== 'active' ? null : pacingRef.current;
    const lagMs = rates.deliveryLagMs === undefined ? undefined : Math.round(rates.deliveryLagMs);
    const receiveToDrawMs = pacing?.queueBudgetMs !== undefined && decMetrics?.receiveToDrawMs !== undefined
      ? Math.round(decMetrics.receiveToDrawMs) : undefined;
    const sample = keySample.current;
    const keyTiming = pacing?.queueBudgetMs !== undefined && sample && nowMs - sample.sentAt < TREND_SECONDS * 1000
      ? sample.timing : undefined;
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
        prev.pacing?.queueBudgetMs === pacing?.queueBudgetMs &&
        prev.pacing?.queuedMs === pacing?.queuedMs &&
        prev.pacing?.lastCut === pacing?.lastCut &&
        prev.pacing?.receiveToDrawMs === receiveToDrawMs &&
        prev.pacing?.keyTiming === keyTiming &&
        prev.pacing?.lagMs === (pacing?.queueBudgetMs === undefined ? undefined : lagMs) &&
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
        pacing: pacing?.queueBudgetMs === undefined ? undefined : {
          lagMs, receiveToDrawMs, keyTiming, queuedMs: pacing.queuedMs,
          queueBudgetMs: pacing.queueBudgetMs, lastCut: pacing.lastCut,
        },
        delayMs: acc.lastDelayMs,
        bitrate: rates.bitrate,
        decoded,
        dropped,
        streamState: rates.streamState,
      };
    });
  }, [powerRef, setStats]);

  const resetDecoder = useCallback((preserveFrame = false) => {
    keySample.current = null;
    cancelManualRefresh();
    lastManualRefreshAt.current = -Infinity;
    stalledSince.current = null;
    pendingPaintDeadline.current = null;
    afterMount.current = null;
    const exhausted = surfaceRecoveriesRef.current.attempts > MAX_SURFACE_RECOVERIES;
    surfaceRecoveriesRef.current = { attempts: 0, firstPaintMs: null };
    // A transferred or lost canvas cannot be rebound. Keep a healthy renderer
    // across retries, but start a fresh session with the preferred backend.
    if (exhausted || (!preserveFrame && !preferWebGLRef.current)) {
      decoderRef.current?.dispose?.();
      decoderRef.current = null;
      preferWebGLRef.current = true;
      disableWorkerRef.current = false;
      setCanvasKey(++requestedCanvas.current);
    } else {
      decoderRef.current?.close(preserveFrame);
    }
    if (!preserveFrame || exhausted) clearRenderedFrame();
    else {
      // Peer metadata can arrive before the first new frame. Until it paints,
      // the retained texture still belongs to the previous desktop geometry.
      const layout = lastPaintedLayout.current;
      if (layout) {
        inputBlockedRef.current = true;
        setPicture(layout);
      }
    }
  }, [clearRenderedFrame, inputBlockedRef, cancelManualRefresh]);

  const requestRefresh = useCallback(() => {
    const video = telemetryStore?.getSnapshot().gatewayVideo;
    // The transport already retries after a drop, including on static desktops.
    if (transportBusy(video)) return;
    try {
      send({ type: 'refresh' });
    } catch (error) {
      void recordIssue('logConnection', error, 'warning');
    }
  }, [send, telemetryStore]);

  // A key may paint before the transport reports that recovery has finished.
  // A static desktop can use that paint only while its original budget lasts.
  const activatePaint = useCallback(() => {
    const deadline = pendingPaintDeadline.current;
    if (deadline === null || powerRef?.current === 'paused' ||
        transportBusy(telemetryStore?.getSnapshot().gatewayVideo)) return;
    const metrics = decoderRef.current?.getMetrics();
    if (performance.timeOrigin + performance.now() >= deadline) {
      // Keep input blocked while a newer frame still has time to finish.
      // Its paint replaces this deadline, or the next poll retries recovery.
      if (metrics && metrics.inFlightFrames > 0 && metrics.oldestFrameAgeMs < KEYFRAME_WAIT_REFRESH_MS) return;
      resetDecoder(true);
      return;
    }
    if (metrics?.waitingForKey) {
      pendingPaintDeadline.current = null;
      return;
    }
    pendingPaintDeadline.current = null;
    inputBlockedRef.current = false;
    setPicture('current');
    scheduleRedraw();
  }, [powerRef, telemetryStore, resetDecoder, inputBlockedRef, scheduleRedraw]);

  const ensureDecoder = useCallback(() => {
    // React can still expose the old, transferred canvas until the next commit.
    if (mountedCanvas.current !== requestedCanvas.current) return null;
    if (surfaceRecoveriesRef.current.attempts > MAX_SURFACE_RECOVERIES) return null;
    if (!decoderRef.current) {
      decoderRef.current = new OffscreenRemoteDecoder({
        onOutput: (w, h, renderedCount, nowMs, paintByEpochMs) => {
          stalledSince.current = null;
          const recovery = surfaceRecoveriesRef.current;
          if (recovery.attempts > 0) {
            recovery.firstPaintMs ??= nowMs;
            if (nowMs - recovery.firstPaintMs >= STABLE_RENDER_MS) recovery.attempts = 0;
          }
          const sizeChanged = lastPaintedLayout.current?.width !== w || lastPaintedLayout.current.height !== h;
          sizeRef.current = { width: w, height: h };
          statAccRef.current.width = w;
          statAccRef.current.height = h;
          statAccRef.current.decoded = renderedCount;
          recordRenderedFrame(frameStatsRef.current, nowMs);
          const sample = keySample.current;
          if (sample && !sample.timing) {
            const elapsed = nowMs - sample.sentAt;
            const local = decoderRef.current?.getMetrics().receiveToDrawMs;
            // Exclude pictures already in the decoder or Worker before send.
            if (elapsed > KEY_SAMPLE_TIMEOUT_MS) keySample.current = null;
            else if (local !== undefined && elapsed >= local) {
              sample.timing = { toReceiveMs: Math.round(elapsed - local), toDrawMs: Math.round(elapsed) };
            }
          }
          const request = manualRefresh.current;
          // The normal receive path sets the paint deadline from the
          // frame's age. A pre-request queued frame cannot prove a new
          // picture, and a redraw never calls onOutput.
          if (request && paintByEpochMs !== undefined &&
              paintByEpochMs - NETWORK_FRAME_LAG_MS >= request.requestedAtEpochMs) {
            cancelManualRefresh();
            request.notify('pictureRefreshReceived');
          }
          if (renderedCount === 1 || sizeChanged) {
            lastPaintedLayout.current = { width: w, height: h, codec: statAccRef.current.lastCodec };
            publishStatsSnapshot(nowMs);
          }
          if (inputBlockedRef.current) {
            pendingPaintDeadline.current = paintByEpochMs ?? performance.timeOrigin + nowMs + NETWORK_FRAME_LAG_MS;
            activatePaint();
            // A preview can replace a retained picture before the queue drains.
            // Its geometry must follow the pixels even while input stays blocked.
            if (inputBlockedRef.current && (renderedCount === 1 || sizeChanged) && lastPaintedLayout.current) {
              setPicture(lastPaintedLayout.current);
              scheduleRedraw();
            }
          }
        },
        onError: (detail) => {
          void recordIssue('logSession', { code: 'CODEC_FAILED', stage: 'codec', detail });
          onWarning({ code: 'CODEC_FAILED', stage: 'codec', detail });
        },
        onNeedRefresh: requestRefresh,
        onSurfaceLost: (reason) => {
          keySample.current = null;
          cancelManualRefresh();
          const previous = decoderRef.current;
          decoderRef.current = null;
          previous?.dispose?.();
          pendingPaintDeadline.current = null;
          inputBlockedRef.current = true;
          setPicture('recovering');
          const recovery = surfaceRecoveriesRef.current;
          recovery.firstPaintMs = null;
          recovery.attempts++;
          if (recovery.attempts > MAX_SURFACE_RECOVERIES) {
            void recordIssue('logSession', {
              code: 'CODEC_FAILED',
              stage: 'codec',
              detail: reason === 'worker' ? 'Video worker crashed repeatedly' : 'Video surface lost repeatedly',
            });
            onWarning({
              code: 'CODEC_FAILED',
              stage: 'codec',
              detail: reason === 'worker' ? 'Video worker crashed.' : 'Video surface was lost.',
            });
            return;
          }
          preferWebGLRef.current = false;
          if (reason === 'worker') disableWorkerRef.current = true;
          afterMount.current = 'refresh';
          setCanvasKey(++requestedCanvas.current);
        },
      }, {
        preferWebGL: preferWebGLRef.current,
        lowLatency: mobile,
        disableWorker: disableWorkerRef.current,
      });
    }
    return decoderRef.current;
  }, [inputBlockedRef, publishStatsSnapshot, requestRefresh, activatePaint, scheduleRedraw, onWarning, cancelManualRefresh, mobile]);

  function prepareDecoder(preserveFrame: boolean) {
    resetDecoder(preserveFrame);
    if (mountedCanvas.current !== requestedCanvas.current) afterMount.current = 'warmUp';
    else ensureDecoder()?.warmUp?.(canvasRef.current);
  }

  useLayoutEffect(() => {
    mountedCanvas.current = canvasKey;
    if (canvasKey === requestedCanvas.current) {
      const action = afterMount.current;
      afterMount.current = null;
      if (action === 'warmUp') ensureDecoder()?.warmUp?.(canvasRef.current);
      if (action === 'refresh') requestRefresh();
    }
    return () => { mountedCanvas.current = null; };
  }, [canvasKey, ensureDecoder, requestRefresh]);

  const applyPacing = useCallback((next: VideoPacingResult) => {
    try {
      // Omit codec to avoid forcing a keyframe. Retry a failed change from the previous state.
      if (next.fps !== undefined && send({
        type: 'quality', fps: next.fps, quality: next.quality, customQuality: next.customQuality,
      }) === false) return;
      pacingRef.current = next.state;
      if (next.refresh) requestRefresh();
    } catch (error) {
      void recordIssue('logConnection', error, 'warning');
    }
  }, [requestRefresh, send]);

  const sendPointer = useCallback((message: ClientMessage) => {
    if (send(message) === false || message.type !== 'mouse') return;
    // Gestures tighten the queue budget. Only video feedback changes quality.
    motionRef.current?.record(message, performance.now());
  }, [send]);

  const updatePacing = useCallback((
    nowMs: number, visible: boolean, metrics: DecoderMetrics,
    rates: ReturnType<typeof computeFrameRates>, confirmedFrameLag = false,
  ) => {
    if (!pacingRef.current) return;
    const telemetry = telemetryStore?.getSnapshot();
    const gateway = telemetry?.gatewayVideo;
    const next = advanceVideoPacing(pacingRef.current, {
      ...metrics, nowMs, visible, mobile, confirmedFrameLag,
      receivedCount: frameStatsRef.current.totalRx,
      delivery: rates.delivery,
      deliveryLagMs: rates.deliveryLagMs,
      motion: motionRef.current?.active(nowMs),
      networkRttMs: telemetry?.pacingRtt,
      networkProbes: telemetry?.diagSummary.history,
      networkDroppedFrames: gateway?.droppedFrames,
      networkRecovering: gateway?.recovering,
      networkQueuedBytes: gateway?.receiveQueuedBytes ?? gateway?.queuedBytes,
    });
    // A per-frame check without an adjustment must not restart the
    // 250ms sample used to measure sustainable decoder throughput.
    if (confirmedFrameLag && next.fps === undefined) return;
    applyPacing(next);
  }, [applyPacing, mobile, telemetryStore]);

  function noteFrame(codecName: string, w: number, h: number, byteLen: number, gatewayUnixMs: number, lagMs?: number) {
    const now = performance.now();
    const initialLayout = !lastPaintedLayout.current;
    const firstOrCodecChange =
      frameStatsRef.current.totalRx === 0 ||
      statAccRef.current.lastCodec !== codecName ||
      (initialLayout && w > 0 && statAccRef.current.width !== w) ||
      (initialLayout && h > 0 && statAccRef.current.height !== h);

    recordRxFrame(frameStatsRef.current, now, byteLen, undefined, gatewayUnixMs, lagMs);
    statAccRef.current.lastCodec = codecName;
    statAccRef.current.lastDelayMs = Math.max(0, Date.now() - gatewayUnixMs);
    if (initialLayout && w > 0 && h > 0) {
      statAccRef.current.width = w;
      statAccRef.current.height = h;
      sizeRef.current = { width: w, height: h };
    }

    if (firstOrCodecChange) {
      publishStatsSnapshot(now);
    }
    // React to a run of late frames without polling the worker or React more frequently.
    const pacing = pacingRef.current;
    if (mobile && pacing && !inputBlockedRef.current &&
        (!powerRef || powerRef.current === 'active') && document.visibilityState !== 'hidden' &&
        hasMobileDeliveryPressure(pacing, frameStatsRef.current.rxSamples)) {
      const metrics = decoderRef.current?.getMetrics();
      if (metrics && !metrics.waitingForKey) {
        updatePacing(now, true, metrics, computeFrameRates(frameStatsRef.current, now), true);
      }
    }
  }

  useEffect(() => {
    if (phase !== 'live') return;
    pacingRef.current = targetFps === undefined ? null : createVideoPacing(targetFps, quality, customBitrate);
    motionRef.current = createVideoMotion(mobile);
    // A background tab may be frozen before the next timer tick.
    const suspendDetection = () => {
      keySample.current = null;
      stalledSince.current = null;
      decoderRef.current?.suspendWatchdog?.();
    };
    document.addEventListener('visibilitychange', suspendDetection);
    // A painted key may have less than one sampling interval left when the
    // queue drains. Recheck it as soon as the transport reports progress.
    const unsubscribe = telemetryStore?.subscribe(activatePaint);
    const timer = window.setInterval(() => {
      const nowMs = performance.now();
      const saving = powerRef && powerRef.current !== 'active';
      const visible = document.visibilityState !== 'hidden' && !saving;
      const telemetry = telemetryStore?.getSnapshot();
      const gateway = telemetry?.gatewayVideo;
      const busy = transportBusy(gateway);
      if (visible) {
        activatePaint();
        ensureDecoder()?.checkStall({
          expectFrame: true,
          recovering: gateway?.recovering === true,
          deferRefresh: busy,
        });
      } else {
        decoderRef.current?.suspendWatchdog?.();
      }
      const metrics = decoderRef.current?.getMetrics();
      // Silence is normal for static desktops. Require sustained loss or
      // outstanding decode work without a single successful paint.
      const stalled = busy || metrics?.waitingForKey ||
        (metrics && metrics.oldestFrameAgeMs >= KEYFRAME_WAIT_REFRESH_MS);
      if (!visible || inputBlockedRef.current || !lastPaintedLayout.current || !stalled) {
        stalledSince.current = null;
      } else {
        stalledSince.current ??= nowMs;
        if (nowMs - stalledSince.current >= NETWORK_FRAME_LAG_MS) {
          // Invalidate late outputs. Only the first paint of the next decoder
          // generation may release input, even if the socket drains earlier.
          resetDecoder(true);
        }
      }
      const rates = computeFrameRates(frameStatsRef.current, nowMs);
      if (!saving && metrics) updatePacing(nowMs, visible, metrics, rates);
      publishStatsSnapshot(nowMs, rates);
    }, 250);
    return () => {
      window.clearInterval(timer);
      unsubscribe?.();
      document.removeEventListener('visibilitychange', suspendDetection);
      suspendDetection();
      motionRef.current = null;
      pacingRef.current = null;
    };
  }, [phase, powerRef, inputBlockedRef, ensureDecoder, resetDecoder, activatePaint, updatePacing, publishStatsSnapshot, telemetryStore, targetFps, quality, customBitrate, settingsKey, mobile]);

  useEffect(() => {
    if (phase !== 'live') {
      cancelScheduledRedraw();
      return;
    }
    scheduleRedraw();
    return cancelScheduledRedraw;
  }, [phase, scheduleRedraw, cancelScheduledRedraw]);

  return {
    statsStore, videoLayout: retainedLayout ?? videoLayout, setStats,
    hasRenderedFrame: picture === 'current' || retainedLayout !== null,
    awaitingFreshFrame: phase === 'live' && picture !== 'current',
    hasPaintedLayout: () => lastPaintedLayout.current !== null,
    clearRenderedFrame, canvasKey, canvasRef,
    decoderRef, sizeRef, frameStatsRef, statAccRef,
    ensureDecoder, prepareDecoder, resetDecoder, noteFrame, noteKeySent, scheduleRedraw, sendPointer,
    pictureRefreshPending, requestPictureRefresh,
    resumeFps: () => pacingRef.current?.effectiveFps ?? targetFps ?? 30,
  };
}
