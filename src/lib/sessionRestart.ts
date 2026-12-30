import type { ClientMessage } from './protocol';
import type { ConnectionPhase, ConnectRequest } from '../types';

export type RestartState = 'requested' | 'waiting' | null;
export type RestartFailureReason = 'sendFailed';

export const RESTART_REQUEST_TIMEOUT_MS = 45_000;
export const RESTART_DEADLINE_MS = 180_000;
export const RESTART_RETRY_DELAY_MS = 5_000;

export interface SessionRestartOptions {
  isAllowed: () => boolean;
  isSocketOpen: () => boolean;
  getPhase?: () => ConnectionPhase;
  getReconnectRequest: () => ConnectRequest | null;
  send: (message: ClientMessage) => boolean;
  onRetry: (request: ConnectRequest) => void;
  cancelRetry: () => void;
  onAccepted: () => void;
  onFailed: (reason: RestartFailureReason, cause?: unknown) => void;
  onTimeout: (stage: 'requested' | 'waiting') => void;
  onChange: (state: RestartState) => void;
}

export function createSessionRestartController(options: SessionRestartOptions) {
  let state: RestartState = null;
  let deadline = 0;
  let requestedDeadline = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let activeRequestId = 0;
  let nextRequestId = 0;

  const setState = (next: RestartState) => {
    if (state === next) return;
    state = next;
    options.onChange(state);
  };

  const clearRetryTimer = () => {
    if (retryTimer === undefined) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const clearDeadlineTimer = () => {
    if (deadlineTimer === undefined) return;
    clearTimeout(deadlineTimer);
    deadlineTimer = undefined;
  };

  const clearTimers = () => {
    clearRetryTimer();
    clearDeadlineTimer();
  };

  const cancel = () => {
    activeRequestId = 0;
    clearTimers();
    deadline = 0;
    requestedDeadline = 0;
    setState(null);
  };

  const expire = (stage: 'requested' | 'waiting', attemptId: number, phase?: ConnectionPhase) => {
    if (activeRequestId !== attemptId || state !== stage) return;
    activeRequestId = 0;
    clearTimers();
    deadline = 0;
    requestedDeadline = 0;
    setState(null);
    // A login can outlive the restart deadline. Invalidate it before reporting timeout.
    const currentPhase = phase ?? options.getPhase?.();
    if (stage === 'waiting' && currentPhase === 'connecting') options.cancelRetry();
    options.onTimeout(stage);
  };

  const scheduleDeadline = (stage: 'requested' | 'waiting', attemptId: number) => {
    clearDeadlineTimer();
    const target = stage === 'requested' ? requestedDeadline : deadline;
    const delay = target - Date.now();
    if (delay <= 0) {
      expire(stage, attemptId);
      return;
    }
    deadlineTimer = setTimeout(() => expire(stage, attemptId), delay);
  };

  const scheduleRetry = (attemptId: number) => {
    if (retryTimer !== undefined) return;
    const now = Date.now();
    if (now >= deadline) {
      expire('waiting', attemptId);
      return;
    }
    if (now + RESTART_RETRY_DELAY_MS >= deadline) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (activeRequestId !== attemptId || state !== 'waiting') return;
      if (Date.now() >= deadline) {
        expire('waiting', attemptId);
        return;
      }
      const req = options.getReconnectRequest();
      if (req) {
        options.onRetry(req);
        if (activeRequestId === attemptId && state === 'waiting' && retryTimer === undefined) {
          const nextPhase = options.getPhase?.();
          if (nextPhase === 'idle' || nextPhase === 'error') scheduleRetry(attemptId);
        }
      }
    }, RESTART_RETRY_DELAY_MS);
  };

  const request = () => {
    if (!options.isAllowed() || state !== null) return false;
    if (!options.isSocketOpen()) {
      options.onFailed('sendFailed');
      return false;
    }
    const attemptId = ++nextRequestId;
    activeRequestId = attemptId;
    const now = Date.now();
    deadline = now + RESTART_DEADLINE_MS;
    requestedDeadline = now + RESTART_REQUEST_TIMEOUT_MS;
    setState('requested');

    let sent = false;
    try {
      sent = options.send({ type: 'restart' });
    } catch (error) {
      if (activeRequestId === attemptId && state === 'requested') {
        cancel();
        options.onFailed('sendFailed', error);
      }
      return false;
    }
    if (!sent) {
      if (activeRequestId === attemptId && state === 'requested') {
        cancel();
        options.onFailed('sendFailed');
      }
      return false;
    }
    if (activeRequestId === attemptId && state === 'requested') {
      scheduleDeadline('requested', attemptId);
      options.onAccepted();
    }
    return true;
  };

  const handleResult = (sent: boolean) => {
    if (sent || state !== 'requested') return;
    cancel();
    options.onFailed('sendFailed');
  };

  const expireRetryIfOverdue = (phase?: ConnectionPhase) => {
    if (state !== 'waiting' || Date.now() < deadline) return false;
    expire('waiting', activeRequestId, phase);
    return true;
  };

  const syncPhase = (phase: ConnectionPhase) => {
    if (state === null) return;
    if (state === 'requested') {
      if (Date.now() >= requestedDeadline) {
        expire('requested', activeRequestId, phase);
        return;
      }
      if (phase !== 'live') {
        setState('waiting');
        scheduleDeadline('waiting', activeRequestId);
        if (phase === 'idle' || phase === 'error') scheduleRetry(activeRequestId);
        return;
      }
      if (deadlineTimer === undefined) scheduleDeadline('requested', activeRequestId);
      return;
    }
    if (expireRetryIfOverdue(phase)) return;
    if (deadlineTimer === undefined) scheduleDeadline('waiting', activeRequestId);
    if (phase === 'idle' || phase === 'error') {
      scheduleRetry(activeRequestId);
    } else {
      clearRetryTimer();
    }
  };

  return {
    getState: () => state,
    getDeadline: () => deadline,
    request,
    handleResult,
    expireRetryIfOverdue,
    syncPhase,
    cancel,
    clearTimers,
  };
}
