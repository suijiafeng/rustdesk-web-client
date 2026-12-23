import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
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

function retryStatus(desktop: boolean, blurred: boolean) {
  if (!isOnline()) return 'offline';
  if (document.visibilityState === 'hidden' || (desktop && (blurred || !document.hasFocus()))) return 'background';
  return 'ready';
}

function isOnline(): boolean {
  return navigator.onLine !== false;
}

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
  const restartStateRef = useRef(restartState);
  restartStateRef.current = restartState;

  function cancelAutoReconnect() {
    pendingRound.current = null;
    attemptRef.current = 0;
    setStallAutoRetries(0);
    liveSince.current = null;
    setAutoReconnect(null);
    setReconnectingSession(false);
  }

  function markSessionLive() {
    liveSince.current = Date.now();
    pendingRound.current = null;
    setAutoReconnect(null);
    setReconnectingSession(false);
  }

  function scheduleAutoReconnect(wasLive: boolean) {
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
  }

  const blurred = useRef(false);
  const refreshStatus = useRef<(() => void) | null>(null);
  const subscribe = useCallback((sync: () => void) => {
    let offline = !isOnline();
    let focusFrame = 0;
    function refresh(event?: Event) {
      if (event?.type === 'blur') blurred.current = true;
      if (event?.type === 'focus' || (event?.type === 'visibilitychange' && !document.hidden)) {
        blurred.current = false;
        // Some browsers still report the previous focus state during the event.
        window.cancelAnimationFrame(focusFrame);
        if (!document.hasFocus()) focusFrame = window.requestAnimationFrame(sync);
      }
      const recovered = offline && isOnline();
      offline = !isOnline();
      sync();
      if (offline || (!recovered && event?.type !== 'online')) return;
      attemptRef.current = recoverAttemptAfterOffline(attemptRef.current, recovered);
      setAutoReconnect(prev => prev && {
        ...prev,
        attempt: recoverAttemptAfterOffline(prev.attempt, recovered),
        secondsLeft: 0,
        delayMs: undefined,
      });
    }
    refreshStatus.current = refresh;
    const events = ['online', 'offline', 'blur', 'focus'];
    for (const event of events) window.addEventListener(event, refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      refreshStatus.current = null;
      for (const event of events) window.removeEventListener(event, refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  const status = useSyncExternalStore(subscribe, () => retryStatus(desktop, blurred.current));

  const readyToRetry = useCallback(() => {
    if (retryStatus(desktop, blurred.current) === 'ready') return true;
    // A timer can observe a change before the corresponding browser event.
    refreshStatus.current?.();
    return false;
  }, [desktop]);

  const triggerRetry = useCallback((round: symbol) => {
    // Claim this round before React flushes or the other trigger can run.
    if (paused || pendingRound.current !== round || !readyToRetry()) return;
    pendingRound.current = null;
    const req = reconnectRequest.current;
    setAutoReconnect((prev) => prev?.round === round ? null : prev);
    if (req) onRetry(req);
  }, [paused, readyToRetry, onRetry, reconnectRequest]);

  // Preserve the countdown while offline or in the background.
  const secondsLeft = autoReconnect?.secondsLeft;
  const delayMs = autoReconnect?.delayMs;
  const round = autoReconnect?.round;
  useEffect(() => {
    if (paused || round === undefined || secondsLeft === undefined || phase !== 'error' || status !== 'ready') return;
    if (delayMs !== undefined && delayMs > 0) {
      const timer = window.setTimeout(() => triggerRetry(round), delayMs);
      return () => window.clearTimeout(timer);
    }
    if (secondsLeft <= 0) {
      triggerRetry(round);
      return;
    }
    const timer = window.setTimeout(() => {
      if (!readyToRetry()) return;
      setAutoReconnect((prev) =>
        prev?.round === round ? { ...prev, secondsLeft: Math.max(0, prev.secondsLeft - 1) } : prev,
      );
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [paused, round, secondsLeft, delayMs, phase, status, readyToRetry, triggerRetry]);

  function retryAutoReconnectNow() {
    if (round !== undefined) triggerRetry(round);
  }

  const canAutoRetryPicture = stallAutoRetries < MAX_STALL_AUTO_RETRIES && status === 'ready' && !paused && !restartState;
  function reconnectLiveSession(automatic = false) {
    // A stalled picture can still have a live socket and no pending retry.
    // Claim this login once, before a second click can start another socket.
    const req = reconnectRequest.current;
    if (!req || phase !== 'live' || liveSince.current === null || paused || restartStateRef.current) return;
    if (automatic) {
      if (!canAutoRetryPicture || !readyToRetry()) return;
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
      waitingForNetwork: status === 'offline',
      waitingForFocus: desktop && status === 'background',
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
