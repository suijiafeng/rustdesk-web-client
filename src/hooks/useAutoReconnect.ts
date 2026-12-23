import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  AUTO_RECONNECT_DELAYS_SEC,
  FIRST_STABLE_RETRY_DELAY_MS,
  RECONNECT_STABLE_MS,
  computeNextReconnectAttempt,
  recoverAttemptAfterOffline,
} from '../lib/autoReconnect';
import type { ConnectionPhase, ConnectRequest } from '../types';

export interface AutoReconnectState {
  attempt: number;
  maxAttempts: number;
  secondsLeft: number;
  waitingForNetwork: boolean;
  waitingForFocus?: boolean;
}

type PendingReconnect = Omit<AutoReconnectState, 'waitingForNetwork' | 'waitingForFocus'> & { round: symbol; delayMs?: number };

interface UseAutoReconnectOptions {
  phase: ConnectionPhase;
  paused?: boolean;
  desktop?: boolean;
  restartState: 'requested' | 'waiting' | null;
  reconnectRequest: RefObject<ConnectRequest | null>;
  reconnectingSession?: boolean;
  setReconnectingSession?: (reconnecting: boolean) => void;
  onRetry: (req: ConnectRequest) => void;
}

const MAX_STALL_AUTO_RETRIES = 2;

function canRetry(desktop: boolean) {
  return document.visibilityState !== 'hidden' && (!desktop || document.hasFocus());
}

/** Manages exponential-backoff auto-reconnect after unexpected live session drops. */
export function useAutoReconnect({
  phase,
  paused = false,
  desktop = false,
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
  const [stallAutoRetries, setStallAutoRetries] = useState(0);
  const liveSince = useRef<number | null>(null);
  const wasOfflineRef = useRef(typeof navigator !== 'undefined' && navigator.onLine === false);
  const restartStateRef = useRef(restartState);
  restartStateRef.current = restartState;

  const cancelAutoReconnect = useCallback(() => {
    pendingRound.current = null;
    attemptRef.current = 0;
    setStallAutoRetries(0);
    liveSince.current = null;
    setAutoReconnect(null);
    setReconnectingSession(false);
  }, [setReconnectingSession]);

  const markSessionLive = useCallback(() => {
    liveSince.current = Date.now();
    pendingRound.current = null;
    setAutoReconnect(null);
    setReconnectingSession(false);
  }, [setReconnectingSession]);

  const scheduleAutoReconnect = useCallback((wasLive: boolean) => {
    if (restartStateRef.current || !reconnectRequest.current) return;
    // Brief successful logins must not replenish the retry budget.
    const stable = liveSince.current !== null && Date.now() - liveSince.current >= RECONNECT_STABLE_MS;
    liveSince.current = null;
    const previous = wasLive && stable ? 0 : attemptRef.current;
    const next = computeNextReconnectAttempt(wasLive, previous, AUTO_RECONNECT_DELAYS_SEC);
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
    const fastFirstRetry = wasLive && stable;
    setAutoReconnect({
      round,
      attempt: next.attempt,
      maxAttempts: next.maxAttempts,
      secondsLeft: fastFirstRetry ? 0 : next.secondsLeft,
      ...(fastFirstRetry && { delayMs: FIRST_STABLE_RETRY_DELAY_MS }),
    });
  }, [cancelAutoReconnect, desktop, reconnectRequest, setReconnectingSession]);

  const [foreground, setForeground] = useState(() => canRetry(desktop));
  const [online, setOnline] = useState(() => navigator.onLine !== false);

  useEffect(() => {
    const syncVisibility = () => setForeground(canRetry(desktop));
    const onBlur = () => setForeground(false);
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
          delayMs: undefined,
        },
      );
    };
    const initiallyOnline = navigator.onLine !== false;
    if (!initiallyOnline) wasOfflineRef.current = true;
    setOnline(initiallyOnline);
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    if (desktop) {
      window.addEventListener('blur', onBlur);
      window.addEventListener('focus', syncVisibility);
    }
    window.addEventListener('online', syncNetwork);
    window.addEventListener('offline', syncNetwork);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', syncVisibility);
      window.removeEventListener('online', syncNetwork);
      window.removeEventListener('offline', syncNetwork);
    };
  }, [desktop]);

  const triggerRetry = useCallback((round: symbol) => {
    // Claim this round before React flushes or the other trigger can run.
    if (paused || pendingRound.current !== round || navigator.onLine === false || !canRetry(desktop)) return;
    pendingRound.current = null;
    const req = reconnectRequest.current;
    setAutoReconnect((prev) => prev?.round === round ? null : prev);
    if (req) onRetry(req);
  }, [paused, desktop, onRetry, reconnectRequest]);

  // Preserve the countdown while offline or in the background.
  const secondsLeft = autoReconnect?.secondsLeft;
  const delayMs = autoReconnect?.delayMs;
  const round = autoReconnect?.round;
  useEffect(() => {
    if (paused || round === undefined || secondsLeft === undefined || phase !== 'error' || !foreground || !online) return;
    if (delayMs !== undefined && delayMs > 0) {
      const timer = window.setTimeout(() => {
        if (navigator.onLine === false || !canRetry(desktop)) return;
        triggerRetry(round);
      }, delayMs);
      return () => {
        window.clearTimeout(timer);
      };
    }
    if (secondsLeft <= 0) {
      triggerRetry(round);
      return;
    }
    const timer = window.setTimeout(() => {
      if (navigator.onLine === false || !canRetry(desktop)) return;
      setAutoReconnect((prev) =>
        prev?.round === round ? { ...prev, secondsLeft: Math.max(0, prev.secondsLeft - 1) } : prev,
      );
    }, 1000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [paused, round, secondsLeft, delayMs, phase, foreground, desktop, online, triggerRetry]);

  const retryAutoReconnectNow = useCallback(() => {
    if (round !== undefined) triggerRetry(round);
  }, [round, triggerRetry]);

  const canAutoRetryPicture = stallAutoRetries < MAX_STALL_AUTO_RETRIES && online && foreground && !paused && !restartState;
  function reconnectLiveSession(automatic = false) {
    // A stalled picture can still have a live socket and no pending retry.
    // Claim this login once, before a second click can start another socket.
    const req = reconnectRequest.current;
    if (!req || phase !== 'live' || liveSince.current === null || paused || restartStateRef.current) return;
    if (automatic) {
      if (!canAutoRetryPicture) return;
      setStallAutoRetries(count => count + 1);
    } else {
      setStallAutoRetries(0);
    }
    liveSince.current = null;
    attemptRef.current = 1;
    setReconnectingSession(true);
    onRetry(req);
  }

  return {
    autoReconnect: autoReconnect && {
      attempt: autoReconnect.attempt,
      maxAttempts: autoReconnect.maxAttempts,
      secondsLeft: autoReconnect.secondsLeft,
      waitingForNetwork: !online,
      waitingForFocus: desktop && !foreground,
    },
    autoReconnectAttemptRef: attemptRef,
    autoReconnectAttempt: attemptRef.current,
    autoReconnectMaxAttempts: AUTO_RECONNECT_DELAYS_SEC.length,
    reconnectingSession,
    markSessionLive,
    scheduleAutoReconnect,
    cancelAutoReconnect,
    canAutoRetryPicture,
    reconnectLiveSession,
    retryAutoReconnectNow,
  };
}
