import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { ConnectionPhase } from '../types';
import {
  armFastProbeWindow,
  computeDiagnosticsSummary,
  createDiagnosticsState,
  evaluateProbeTickGap,
  isSilentLinkStalled,
  PING_INTERVAL_MS,
  PING_TIMEOUT_MS,
  recordPingSent,
  resetQualityWindow as resetDiagnosticsQualityWindow,
  resolveSilentLinkThresholds,
  sweepTimeouts,
  type DiagnosticsState,
  type FastProbeWindow,
} from '../lib/diagnostics';
import type { RemoteSocket } from '../lib/remoteSocket';
import { createTelemetryStore } from '../lib/sessionStats';
import { recordIssue } from '../lib/errorLog';
import type { DesktopPower } from './useDesktopIdle';

interface UseDiagnosticsPingOptions {
  phase: ConnectionPhase;
  wsRef: MutableRefObject<WebSocket | RemoteSocket | null>;
  powerRef: MutableRefObject<DesktopPower>;
}

function readInitialDiagnosticsOpen(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('diag') === '1';
  } catch {
    return false;
  }
}

/**
 * Manages the diagnostic overlay visibility and raw WebSocket ping-pong RTT probing
 * while a remote session is live.
 */
export function useDiagnosticsPing({ phase, wsRef, powerRef }: UseDiagnosticsPingOptions) {
  const [diagnosticsOpen, setDiagnosticsOpen] = useState<boolean>(readInitialDiagnosticsOpen);
  const diagStateRef = useRef<DiagnosticsState>(createDiagnosticsState());
  const diagSeqRef = useRef(0);
  const lastInboundAtRef = useRef(0);
  const fastProbeRef = useRef<FastProbeWindow | null>(null);
  const onSilentDisconnectRef = useRef<((sock: WebSocket | RemoteSocket) => void) | null>(null);
  const probeNowRef = useRef<(options?: { fastProbe?: boolean }) => void>(() => {});
  const [telemetryStore] = useState(() =>
    createTelemetryStore(computeDiagnosticsSummary(diagStateRef.current, performance.now())),
  );

  const resetDiagnostics = useCallback(() => {
    diagStateRef.current = createDiagnosticsState();
    lastInboundAtRef.current = performance.now();
    fastProbeRef.current = null;
    // Keep sequence numbers unique across visibility changes and network resets.
    telemetryStore.setDiagSummary(computeDiagnosticsSummary(diagStateRef.current, performance.now()));
  }, [telemetryStore]);

  const resetQualityWindow = useCallback(() => {
    const now = performance.now();
    diagStateRef.current = resetDiagnosticsQualityWindow(diagStateRef.current, lastInboundAtRef.current);
    telemetryStore.setDiagSummary(computeDiagnosticsSummary(diagStateRef.current, now, PING_TIMEOUT_MS));
  }, [telemetryStore]);

  const probeDiagnosticsNow = useCallback((options?: { fastProbe?: boolean }) => {
    probeNowRef.current(options);
  }, []);

  useEffect(() => {
    if (phase !== 'live') return;

    // Pacing and route selection need the same samples as the details panel.
    // Avoid recording background throttling or scheduler pauses as packet loss.
    let lastTick = performance.now();
    let deferredInboundAt: number | null = null;
    lastInboundAtRef.current = lastTick;
    const handleVisibilityChange = () => {
      lastTick = performance.now();
      deferredInboundAt = null;
      resetDiagnostics();
    };
    const sendProbe = (options?: { fastProbe?: boolean }) => {
      const sock = wsRef.current;
      const now = performance.now();
      if (document.hidden || powerRef.current !== 'active') {
        if (diagStateRef.current.probes.length || diagStateRef.current.carriedUnansweredAt?.length) {
          resetDiagnostics();
        } else {
          lastInboundAtRef.current = now;
          fastProbeRef.current = null;
        }
        lastTick = now;
        deferredInboundAt = null;
        return;
      }
      const tickGapMs = now - lastTick;
      lastTick = now;
      const tick = evaluateProbeTickGap({
        tickGapMs,
        lastInboundAtMs: lastInboundAtRef.current,
        deferredInboundAt,
      });
      deferredInboundAt = tick.deferredInboundAt;
      if (tick.action === 'sleep-reset') {
        resetDiagnostics();
      } else if (tick.action === 'brief-stall') {
        // Brief GC or network-switch pauses must not wipe silent-link tracking;
        // defer once per inbound timestamp so queued messages drain first.
        diagStateRef.current = resetDiagnosticsQualityWindow(diagStateRef.current, lastInboundAtRef.current);
      }
      if (options?.fastProbe) {
        fastProbeRef.current = armFastProbeWindow(now);
      }
      diagStateRef.current = sweepTimeouts(diagStateRef.current, now, PING_TIMEOUT_MS);
      const thresholds = resolveSilentLinkThresholds(fastProbeRef.current, diagStateRef.current, now);
      if (!thresholds.active) fastProbeRef.current = null;
      if (sock && sock.readyState === WebSocket.OPEN) {
        const peerAnswersPings =
          (typeof WebSocket !== 'undefined' && sock instanceof WebSocket) ||
          ('answersPing' in sock && sock.answersPing === true);
        if (
          !tick.skipSilentCheck &&
          isSilentLinkStalled({
            state: diagStateRef.current,
            nowMs: now,
            lastInboundAtMs: lastInboundAtRef.current,
            peerAnswersPings,
            timeoutMs: thresholds.timeoutMs,
            minUnanswered: thresholds.minUnanswered,
          })
        ) {
          onSilentDisconnectRef.current?.(sock);
          return;
        }
        const seq = ++diagSeqRef.current;
        try {
          sock.send(JSON.stringify({ type: 'ping', seq, clientTs: now }));
          diagStateRef.current = recordPingSent(diagStateRef.current, seq, now);
        } catch (error) {
          void recordIssue('logConnection', error, 'warning');
        }
      }
      telemetryStore.setDiagSummary(computeDiagnosticsSummary(diagStateRef.current, now, PING_TIMEOUT_MS));
    };
    probeNowRef.current = sendProbe;

    document.addEventListener('visibilitychange', handleVisibilityChange);
    sendProbe();
    const timer = window.setInterval(() => sendProbe(), PING_INTERVAL_MS);
    return () => {
      probeNowRef.current = () => {};
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      resetDiagnostics();
    };
  }, [phase, wsRef, telemetryStore, powerRef, resetDiagnostics]);

  return {
    diagnosticsOpen,
    setDiagnosticsOpen,
    diagStateRef,
    lastInboundAtRef,
    onSilentDisconnectRef,
    probeDiagnosticsNow,
    telemetryStore,
    resetDiagnostics,
    resetQualityWindow,
  };
}
