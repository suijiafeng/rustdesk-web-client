import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ConnectionPhase, ConnectRequest } from '../types';

export interface AutoReconnectState {
  attempt: number;
  maxAttempts: number;
  secondsLeft: number;
  waitingForNetwork: boolean;
}

type PendingReconnect = Omit<AutoReconnectState, 'waitingForNetwork'> & { round: symbol };

const AUTO_RECONNECT_DELAYS_SEC = [2, 4, 8] as const;

interface UseAutoReconnectOptions {
  enabled?: boolean;
  phase: ConnectionPhase;
  restartState: 'requested' | 'waiting' | null;
  reconnectRequest: RefObject<ConnectRequest | null>;
  onRetry: (req: ConnectRequest) => void;
}

/** Manages exponential-backoff auto-reconnect after unexpected live session drops. */
export function useAutoReconnect({
  enabled = true,
  phase,
  restartState,
  reconnectRequest,
  onRetry,
}: UseAutoReconnectOptions) {
  const [autoReconnect, setAutoReconnect] = useState<PendingReconnect | null>(null);
  const pendingRound = useRef<symbol | null>(null);
  const attemptRef = useRef(0);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const restartStateRef = useRef(restartState);
  restartStateRef.current = restartState;

  const cancelAutoReconnect = useCallback(() => {
    pendingRound.current = null;
    attemptRef.current = 0;
    setAutoReconnect(null);
  }, []);

  useEffect(() => {
    if (!enabled) cancelAutoReconnect();
  }, [enabled, cancelAutoReconnect]);

  const scheduleAutoReconnect = useCallback((wasLive: boolean) => {
    if (!enabledRef.current || restartStateRef.current || !reconnectRequest.current) return;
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
  const [online, setOnline] = useState(() => navigator.onLine !== false);

  useEffect(() => {
    const syncVisibility = () => setVisible(document.visibilityState !== 'hidden');
    const syncNetwork = () => {
      const available = navigator.onLine !== false;
      setOnline(available);
      if (available) {
        // Resume immediately, or as soon as a background tab becomes visible.
        setAutoReconnect(prev => prev && { ...prev, secondsLeft: 0 });
      }
    };
    setOnline(navigator.onLine !== false);
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    window.addEventListener('online', syncNetwork);
    window.addEventListener('offline', syncNetwork);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('online', syncNetwork);
      window.removeEventListener('offline', syncNetwork);
    };
  }, []);

  // Clear auto-reconnect once session recovers to live
  useEffect(() => {
    if (phase === 'live' && attemptRef.current > 0) {
      cancelAutoReconnect();
    }
  }, [phase, cancelAutoReconnect]);

  const triggerRetry = useCallback((round: symbol) => {
    // Claim this round before React flushes or the other trigger can run.
    if (pendingRound.current !== round || navigator.onLine === false || document.visibilityState === 'hidden') return;
    pendingRound.current = null;
    const req = reconnectRequest.current;
    setAutoReconnect((prev) => prev?.round === round ? null : prev);
    if (req) onRetry(req);
  }, [onRetry, reconnectRequest]);

  // Preserve the countdown while offline or in the background.
  const secondsLeft = autoReconnect?.secondsLeft;
  const round = autoReconnect?.round;
  useEffect(() => {
    if (round === undefined || secondsLeft === undefined || phase !== 'error' || !visible || !online) return;
    if (secondsLeft <= 0) {
      triggerRetry(round);
      return;
    }
    const timer = window.setTimeout(() => {
      if (navigator.onLine === false || document.visibilityState === 'hidden') return;
      setAutoReconnect((prev) =>
        prev?.round === round ? { ...prev, secondsLeft: Math.max(0, prev.secondsLeft - 1) } : prev,
      );
    }, 1000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [round, secondsLeft, phase, visible, online, triggerRetry]);

  return {
    autoReconnect: autoReconnect && { ...autoReconnect, waitingForNetwork: !online },
    autoReconnectAttemptRef: attemptRef,
    scheduleAutoReconnect,
    cancelAutoReconnect,
  };
}
