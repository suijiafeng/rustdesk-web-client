import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  AUTO_RECONNECT_DELAYS_SEC,
  computeNextReconnectAttempt,
  recoverAttemptAfterOffline,
} from '../lib/autoReconnect';
import type { ConnectionPhase, ConnectRequest } from '../types';

export interface AutoReconnectState {
  attempt: number;
  maxAttempts: number;
  secondsLeft: number;
  waitingForNetwork: boolean;
}

type PendingReconnect = Omit<AutoReconnectState, 'waitingForNetwork'> & { round: symbol };

interface UseAutoReconnectOptions {
  phase: ConnectionPhase;
  restartState: 'requested' | 'waiting' | null;
  reconnectRequest: RefObject<ConnectRequest | null>;
  reconnectingSession?: boolean;
  setReconnectingSession?: (reconnecting: boolean) => void;
  onRetry: (req: ConnectRequest) => void;
}

/** Manages exponential-backoff auto-reconnect after unexpected live session drops. */
export function useAutoReconnect({
  phase,
  restartState,
  reconnectRequest,
  reconnectingSession: controlledReconnectingSession,
  setReconnectingSession: setControlledReconnectingSession,
  onRetry,
}: UseAutoReconnectOptions) {
  const [autoReconnect, setAutoReconnect] = useState<PendingReconnect | null>(null);
  const [internalReconnectingSession, setInternalReconnectingSession] = useState(false);
  const reconnectingSession = controlledReconnectingSession ?? internalReconnectingSession;
  const setReconnectingSession = setControlledReconnectingSession ?? setInternalReconnectingSession;
  const pendingRound = useRef<symbol | null>(null);
  const attemptRef = useRef(0);
  const wasOfflineRef = useRef(typeof navigator !== 'undefined' && navigator.onLine === false);
  const restartStateRef = useRef(restartState);
  restartStateRef.current = restartState;

  const cancelAutoReconnect = useCallback(() => {
    pendingRound.current = null;
    attemptRef.current = 0;
    setAutoReconnect(null);
    setReconnectingSession(false);
  }, [setReconnectingSession]);

  const scheduleAutoReconnect = useCallback((wasLive: boolean) => {
    if (restartStateRef.current || !reconnectRequest.current) return;
    const next = computeNextReconnectAttempt(wasLive, attemptRef.current, AUTO_RECONNECT_DELAYS_SEC);
    if (!next) {
      if (attemptRef.current > 0) {
        cancelAutoReconnect();
        reconnectRequest.current = null;
      }
      return;
    }
    const round = Symbol();
    pendingRound.current = round;
    attemptRef.current = next.attempt;
    setReconnectingSession(true);
    setAutoReconnect({
      round,
      attempt: next.attempt,
      maxAttempts: next.maxAttempts,
      secondsLeft: next.secondsLeft,
    });
  }, [cancelAutoReconnect, reconnectRequest, setReconnectingSession]);

  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  const [online, setOnline] = useState(() => navigator.onLine !== false);

  useEffect(() => {
    const syncVisibility = () => setVisible(document.visibilityState !== 'hidden');
    const syncNetwork = () => {
      const available = navigator.onLine !== false;
      setOnline(available);
      if (!available) {
        wasOfflineRef.current = true;
        return;
      }
      const recoveredFromOffline = wasOfflineRef.current;
      wasOfflineRef.current = false;
      attemptRef.current = recoverAttemptAfterOffline(attemptRef.current, recoveredFromOffline);
      // Resume immediately, or as soon as a background tab becomes visible.
      setAutoReconnect(prev =>
        prev && {
          ...prev,
          attempt: recoverAttemptAfterOffline(prev.attempt, recoveredFromOffline),
          secondsLeft: 0,
        },
      );
    };
    const initiallyOnline = navigator.onLine !== false;
    if (!initiallyOnline) wasOfflineRef.current = true;
    setOnline(initiallyOnline);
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

  const retryAutoReconnectNow = useCallback(() => {
    const req = reconnectRequest.current;
    if (!req) return;
    pendingRound.current = null;
    setAutoReconnect(null);
    onRetry(req);
  }, [onRetry, reconnectRequest]);

  return {
    autoReconnect: autoReconnect && { ...autoReconnect, waitingForNetwork: !online },
    autoReconnectAttemptRef: attemptRef,
    autoReconnectAttempt: attemptRef.current,
    autoReconnectMaxAttempts: AUTO_RECONNECT_DELAYS_SEC.length,
    reconnectingSession,
    scheduleAutoReconnect,
    cancelAutoReconnect,
    retryAutoReconnectNow,
  };
}
