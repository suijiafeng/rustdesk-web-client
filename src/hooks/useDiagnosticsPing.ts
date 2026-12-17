import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { ConnectionPhase } from '../types';
import {
  computeDiagnosticsSummary,
  createDiagnosticsState,
  PING_INTERVAL_MS,
  PING_TIMEOUT_MS,
  recordPingSent,
  sweepTimeouts,
  type DiagnosticsState,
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
  const [telemetryStore] = useState(() =>
    createTelemetryStore(computeDiagnosticsSummary(diagStateRef.current, performance.now())),
  );

  const resetDiagnostics = useCallback(() => {
    diagStateRef.current = createDiagnosticsState();
    // Keep sequence numbers unique across visibility changes and network resets.
    telemetryStore.setDiagSummary(computeDiagnosticsSummary(diagStateRef.current, performance.now()));
  }, [telemetryStore]);

  useEffect(() => {
    if (phase !== 'live') return;

    // Pacing and route selection need the same samples as the details panel.
    // Avoid recording background throttling or scheduler pauses as packet loss.
    let lastTick = performance.now();
    const sendProbe = () => {
      const sock = wsRef.current;
      const now = performance.now();
      if (document.hidden || powerRef.current !== 'active') {
        if (diagStateRef.current.probes.length) resetDiagnostics();
        return;
      }
      if (now - lastTick > PING_TIMEOUT_MS) resetDiagnostics();
      lastTick = now;
      diagStateRef.current = sweepTimeouts(diagStateRef.current, now, PING_TIMEOUT_MS);
      if (sock && sock.readyState === WebSocket.OPEN) {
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

    document.addEventListener('visibilitychange', resetDiagnostics);
    sendProbe();
    const timer = window.setInterval(sendProbe, PING_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', resetDiagnostics);
      resetDiagnostics();
    };
  }, [phase, wsRef, telemetryStore, powerRef, resetDiagnostics]);

  return {
    diagnosticsOpen,
    setDiagnosticsOpen,
    diagStateRef,
    telemetryStore,
    resetDiagnostics,
  };
}
