import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { probeCodecs, webCodecsError } from '../lib/decoder';
import type { DisplayPrefs } from '../lib/displayPrefs';
import type { Point } from '../lib/mapping';
import type { ClientMessage, PeerMessage } from '../lib/protocol';
import type { RemoteSocket } from '../lib/remoteSocket';
import type { TelemetryStore } from '../lib/sessionStats';
import { setLiveStageSurface } from '../lib/theme';
import type { ConnectionPhase } from '../types';
import type { DesktopPower } from './useDesktopIdle';
import type { useRemotePointer } from './useRemotePointer';
import type { useSessionChrome } from './useSessionChrome';
import type { useVideoPipeline } from './useVideoPipeline';
import type { useViewTransform } from './useViewTransform';
import { useSessionFullscreen } from './useSessionFullscreen';
import { useWakeLock } from './useWakeLock';

export interface UseSessionEnvironmentOptions {
  phase: ConnectionPhase;
  resuming: boolean;
  inStageReconnect: boolean;
  desktopObscured: boolean;
  desktopPower: DesktopPower;
  allowPageZoom: boolean;
  peer: PeerMessage | null;
  displayPrefs: Pick<DisplayPrefs, 'followWindow' | 'keepScreenAwake'>;
  send: (msg: ClientMessage) => boolean;
  chrome: Pick<ReturnType<typeof useSessionChrome>, 'connectDialog' | 'chromeRef' | 'focusDesktopCapture' | 'ui'>;
  pointer: Pick<ReturnType<typeof useRemotePointer>, 'resetSessionPointer' | 'getGestureDiagnostics' | 'touchMode'>;
  viewport: Pick<ReturnType<typeof useViewTransform>, 'view' | 'box' | 'isTouchLayout'>;
  video: Pick<ReturnType<typeof useVideoPipeline>, 'decoderRef' | 'scheduleRedraw' | 'cancelScheduledRedraw'>;
  telemetryStore: TelemetryStore;
  phaseRef: RefObject<ConnectionPhase>;
  stageRef: RefObject<HTMLElement | null>;
  wsRef: RefObject<WebSocket | RemoteSocket | null>;
  powerRef: RefObject<DesktopPower>;
  cursorRef: RefObject<Point>;
  connectGeneration: RefObject<number>;
}

export function useSessionEnvironment({
  phase, resuming, inStageReconnect, desktopObscured, desktopPower, allowPageZoom, peer, displayPrefs,
  send, chrome, pointer, viewport, video, telemetryStore, phaseRef, stageRef, wsRef, powerRef, cursorRef, connectGeneration,
}: UseSessionEnvironmentOptions) {
  const { followWindow, keepScreenAwake } = displayPrefs;
  const { chromeRef, connectDialog, focusDesktopCapture } = chrome;
  const { touchKeyboard, showSessionTip } = chrome.ui;
  const { resetSessionPointer, getGestureDiagnostics, touchMode } = pointer;
  const { view, box, isTouchLayout } = viewport;
  const { decoderRef, scheduleRedraw, cancelScheduledRedraw } = video;
  const { statsStore } = telemetryStore;
  const wasObscured = useRef(false);
  const followWindowRef = useRef(followWindow);
  followWindowRef.current = followWindow;
  const hasMultipleDisplays = Boolean(peer && peer.displays.length > 1);
  const canFollowWindow = phase === 'live' && desktopPower !== 'paused' && hasMultipleDisplays;

  useEffect(() => {
    if (!canFollowWindow) return;
    send({ type: 'followWindow', enabled: followWindowRef.current });
    return () => {};
  }, [canFollowWindow, send]);

  useLayoutEffect(() => {
    const closed = wasObscured.current && !desktopObscured;
    wasObscured.current = desktopObscured;
    if (!closed || chromeRef.current.dialog || chromeRef.current.menu) return;
    // A modal makes the stage inert until React has actually removed it.
    if (touchKeyboard) stageRef.current?.querySelector<HTMLElement>('[data-session-toolbar-entry]')?.focus({ preventScroll: true });
    else focusDesktopCapture();
  }, [desktopObscured, touchKeyboard, chromeRef, stageRef, focusDesktopCapture]);

  useEffect(() => {
    const update = () => {
      const stats = statsStore.getSnapshot();
      const telemetry = telemetryStore.getSnapshot();
      window.__rd = {
        state: phase,
        codec: stats.codec,
        width: stats.width,
        height: stats.height,
        fps: stats.fps,
        delayMs: telemetry.rtt || stats.delayMs,
        bitrate: stats.bitrate,
        decoded: stats.decoded,
        rxFps: stats.rxFps,
        renderFps: stats.renderFps,
        inFlightFrames: stats.inFlightFrames ?? 0,
        oldestFrameAgeMs: stats.oldestFrameAgeMs ?? 0,
        decodeLatencyMs: stats.decodeLatencyMs ?? 0,
        effectiveFps: stats.effectiveFps ?? 0,
        cursorX: Math.round(cursorRef.current.x),
        cursorY: Math.round(cursorRef.current.y),
        touchMode,
        get gesturePhase() { return getGestureDiagnostics().phase; },
        get activePointers() { return getGestureDiagnostics().count; },
      };
      window.__rdView = {
        scale: view.scale,
        panX: view.panX,
        panY: view.panY,
        width: box.w,
        height: box.h,
      };
      window.__rdDiag = telemetry.diagSummary;
    };
    update();
    const unsubStats = statsStore.subscribe(update);
    const unsubTelemetry = telemetryStore.subscribe(update);
    return () => {
      unsubStats();
      unsubTelemetry();
    };
  }, [phase, statsStore, telemetryStore, cursorRef, touchMode, getGestureDiagnostics, view.scale, view.panX, view.panY, box.w, box.h]);

  useEffect(() => {
    if (typeof window === 'undefined' || webCodecsError() !== null) return;
    let cancelled = false;
    const warmUp = () => {
      if (!cancelled) void probeCodecs().catch(() => {});
    };
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(warmUp, { timeout: 300 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback?.(idleId);
      };
    }
    const timer = window.setTimeout(warmUp, 50);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    // Sockets and decoders can be replaced without remounting the stage.
    function closeSession() {
      resetSessionPointer();
      wsRef.current?.close();
      const decoder = decoderRef.current;
      if (decoder?.dispose) decoder.dispose();
      else decoder?.close();
    }
    return closeSession;
  }, [resetSessionPointer, wsRef, decoderRef]);

  const { isFullscreen, toggleFullscreen } = useSessionFullscreen({
    phase,
    resuming,
    phaseRef,
    chromeRef,
    stageRef,
    connectGeneration,
    touchKeyboard,
    focusDesktopCapture,
    showSessionTip,
    onBecomeVisible: scheduleRedraw,
  });

  useEffect(() => {
    if (phase !== 'live' || connectDialog) return;
    scheduleRedraw();
    return cancelScheduledRedraw;
  }, [phase, connectDialog, box.w, box.h, scheduleRedraw, cancelScheduledRedraw]);

  const liveStageSurface = !allowPageZoom;
  useLayoutEffect(() => {
    setLiveStageSurface(liveStageSurface);
    return () => setLiveStageSurface(false);
  }, [liveStageSurface]);

  useEffect(() => {
    if (phase !== 'live' || isTouchLayout || navigator.webdriver) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [phase, isTouchLayout]);

  useWakeLock((phase === 'live' || inStageReconnect) && desktopPower !== 'paused' && keepScreenAwake);

  return { isFullscreen, toggleFullscreen };
}
