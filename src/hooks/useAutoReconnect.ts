import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ConnectionPhase, ConnectRequest } from '../types';

export interface AutoReconnectState {
  attempt: number;
  maxAttempts: number;
  secondsLeft: number;
}

type PendingReconnect = AutoReconnectState & { round: symbol };

const AUTO_RECONNECT_DELAYS_SEC = [2, 4, 8] as const;

interface UseAutoReconnectOptions {
  phase: ConnectionPhase;
  restartState: 'requested' | 'waiting' | null;
  reconnectRequest: RefObject<ConnectRequest | null>;
  onRetry: (req: ConnectRequest) => void;
}

/** Manages exponential-backoff auto-reconnect after unexpected live session drops. */
export function useAutoReconnect({
  phase,
  restartState,
  reconnectRequest,
  onRetry,
}: UseAutoReconnectOptions) {
  const [autoReconnect, setAutoReconnect] = useState<PendingReconnect | null>(null);
  const pendingRound = useRef<symbol | null>(null);
  const attemptRef = useRef(0);
  const restartStateRef = useRef(restartState);
  restartStateRef.current = restartState;

  const cancelAutoReconnect = useCallback(() => {
    pendingRound.current = null;
    attemptRef.current = 0;
    setAutoReconnect(null);
  }, []);

  const scheduleAutoReconnect = useCallback((wasLive: boolean) => {
    if (restartStateRef.current || !reconnectRequest.current) return;
    const nextAttempt = wasLive ? 1 : attemptRef.current + 1;
    if (!wasLive && attemptRef.current === 0) return;
    if (nextAttempt > AUTO_RECONNECT_DELAYS_SEC.length) {
      cancelAutoReconnect();
      reconnectRequest.current = null;
      return;
    }
    const round = Symbol();
    pendingRound.current = round;
    attemptRef.current = nextAttempt;
    setAutoReconnect({
      round,
      attempt: nextAttempt,
      maxAttempts: AUTO_RECONNECT_DELAYS_SEC.length,
      secondsLeft: AUTO_RECONNECT_DELAYS_SEC[nextAttempt - 1],
    });
  }, [cancelAutoReconnect, reconnectRequest]);

  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const syncVisibility = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', syncVisibility);
    return () => document.removeEventListener('visibilitychange', syncVisibility);
  }, []);

  // Clear auto-reconnect once session recovers to live
  useEffect(() => {
    if (phase === 'live' && attemptRef.current > 0) {
      cancelAutoReconnect();
    }
  }, [phase, cancelAutoReconnect]);

  const triggerRetry = useCallback((round: symbol) => {
    // Claim this round before React flushes or the other trigger can run.
    if (pendingRound.current !== round) return;
    pendingRound.current = null;
    const req = reconnectRequest.current;
    setAutoReconnect((prev) => prev?.round === round ? null : prev);
    if (req) onRetry(req);
  }, [onRetry, reconnectRequest]);

  // Countdown timer (paused while tab/screen is hidden to avoid background data usage)
  const secondsLeft = autoReconnect?.secondsLeft;
  const round = autoReconnect?.round;
  useEffect(() => {
    if (round === undefined || secondsLeft === undefined || phase !== 'error' || !visible) return;
    if (secondsLeft <= 0) {
      triggerRetry(round);
      return;
    }
    const timer = window.setTimeout(() => {
      setAutoReconnect((prev) =>
        prev?.round === round ? { ...prev, secondsLeft: Math.max(0, prev.secondsLeft - 1) } : prev,
      );
    }, 1000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [round, secondsLeft, phase, visible, triggerRetry]);

  // Browser online fast-retry while visible
  useEffect(() => {
    if (round === undefined || phase !== 'error' || !visible) return;
    const onOnline = () => triggerRetry(round);
    window.addEventListener('online', onOnline, { once: true });
    return () => window.removeEventListener('online', onOnline);
  }, [round, phase, visible, triggerRetry]);

  return {
    autoReconnect,
    autoReconnectAttemptRef: attemptRef,
    scheduleAutoReconnect,
    cancelAutoReconnect,
  };
}
