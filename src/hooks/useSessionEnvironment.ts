import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { probeCodecs, webCodecsError } from '../lib/decoder';
import type { VideoDecoderController } from '../lib/workerDecoder';
import type { SessionTip } from '../lib/i18n';
import type { Point, ViewTransform } from '../lib/mapping';
import type { ClientMessage, PeerMessage } from '../lib/protocol';
import type { RemoteSocket } from '../lib/remoteSocket';
import type { SessionStatsStore, TelemetryStore } from '../lib/sessionStats';
import { setLiveStageSurface } from '../lib/theme';
import type { ConnectionPhase } from '../types';
import type { DesktopPower } from './useDesktopIdle';
import { useSessionDebugBridge } from './useSessionDebugBridge';
import { useSessionFullscreen } from './useSessionFullscreen';
import { useWakeLock } from './useWakeLock';

export interface UseSessionEnvironmentOptions {
  phase: ConnectionPhase;
  resuming: boolean;
  inStageReconnect: boolean;
  connectDialog: boolean;
  desktopObscured: boolean;
  desktopPower: DesktopPower;
  allowPageZoom: boolean;
  touchKeyboard: boolean;
  isTouchLayout: boolean;
  peer: PeerMessage | null;
  followWindow: boolean;
  keepScreenAwake: boolean;
  send: (msg: ClientMessage) => boolean;
  showSessionTip: (message: SessionTip['message'], error?: boolean, cause?: unknown) => void;
  focusDesktopCapture: () => void;
  resetSessionPointer: () => void;
  getGestureDiagnostics: () => { phase: string; count: number };
  touchMode: boolean;
  view: ViewTransform;
  box: { w: number; h: number };
  statsStore: SessionStatsStore;
  telemetryStore: TelemetryStore;
  scheduleRedraw: () => void;
  refs: {
    phaseRef: RefObject<ConnectionPhase>;
    chromeRef: RefObject<{ menu: boolean; dialog: boolean }>;
    stageRef: RefObject<HTMLElement | null>;
    wsRef: RefObject<WebSocket | RemoteSocket | null>;
    powerRef: RefObject<DesktopPower>;
    decoderRef: RefObject<VideoDecoderController | null>;
    sizeRef: RefObject<{ width: number; height: number }>;
    cursorRef: RefObject<Point>;
    connectGeneration: RefObject<number>;
  };
}

/**
 * Synchronizes browser, OS, and network environment concerns around the active remote stage:
 * fullscreen/keyboard lock, wake lock, surface styling, focus recovery after overlays close,
 * beforeunload protection, codec warmup, resource teardown, multi-display follow sync,
 * network-degrade tips, and debug telemetry.
 */
export function useSessionEnvironment({
  phase,
  resuming,
  inStageReconnect,
  connectDialog,
  desktopObscured,
  desktopPower,
  allowPageZoom,
  touchKeyboard,
  isTouchLayout,
  peer,
  followWindow,
  keepScreenAwake,
  send,
  showSessionTip,
  focusDesktopCapture,
  resetSessionPointer,
  getGestureDiagnostics,
  touchMode,
  view,
  box,
  statsStore,
  telemetryStore,
  scheduleRedraw,
  refs,
}: UseSessionEnvironmentOptions) {
  const { phaseRef, chromeRef, stageRef, wsRef, powerRef, decoderRef, sizeRef, cursorRef, connectGeneration } = refs;
  const wasObscured = useRef(false);

  useEffect(() => {
    if (phase === 'live' && powerRef.current !== 'paused' && peer && peer.displays.length > 1) {
      send({ type: 'followWindow', enabled: followWindow });
    }
  }, [phase, powerRef, peer, followWindow, send]);

  useLayoutEffect(() => {
    const closed = wasObscured.current && !desktopObscured;
    wasObscured.current = desktopObscured;
    if (!closed || chromeRef.current.dialog || chromeRef.current.menu) return;
    // A modal makes the stage inert until React has actually removed it.
    if (touchKeyboard) stageRef.current?.querySelector<HTMLElement>('[data-session-toolbar-entry]')?.focus({ preventScroll: true });
    else focusDesktopCapture();
  }, [desktopObscured, touchKeyboard, chromeRef, stageRef, focusDesktopCapture]);

  useSessionDebugBridge({
    phase,
    statsStore,
    telemetryStore,
    cursorRef,
    touchMode,
    getGestureDiagnostics,
    view,
    box,
  });

  // Warm up WebCodecs capability probing once the initial shell is idle.
  useEffect(() => {
    if (typeof window === 'undefined' || webCodecsError() !== null) return;
    let cancelled = false;
    const warmUp = () => {
      if (!cancelled) void probeCodecs().catch(() => {});
    };
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(warmUp, { timeout: 2000 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback?.(idleId);
      };
    }
    const timer = window.setTimeout(warmUp, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      resetSessionPointer();
      wsRef.current?.close();
      if (decoderRef.current?.dispose) decoderRef.current.dispose();
      else decoderRef.current?.close();
    };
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
  }, [phase, connectDialog, box.w, box.h, scheduleRedraw]);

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
