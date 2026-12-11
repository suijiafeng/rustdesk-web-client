import { useEffect, type RefObject } from 'react';
import type { Point, ViewTransform } from '../lib/mapping';
import type { SessionStatsStore, TelemetryStore } from '../lib/sessionStats';
import type { ConnectionPhase } from '../types';

export interface SessionDebugBridgeOptions {
  phase: ConnectionPhase;
  statsStore: SessionStatsStore;
  telemetryStore: TelemetryStore;
  cursorRef: RefObject<Point>;
  touchMode: boolean;
  getGestureDiagnostics: () => { phase: string; count: number };
  view: ViewTransform;
  box: { w: number; h: number };
}

/** Keeps window.__rd / __rdView / __rdDiag telemetry synchronized without rerendering React. */
export function useSessionDebugBridge({
  phase,
  statsStore,
  telemetryStore,
  cursorRef,
  touchMode,
  getGestureDiagnostics,
  view,
  box,
}: SessionDebugBridgeOptions): void {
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
}
