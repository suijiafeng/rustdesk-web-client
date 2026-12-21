import { useEffect, useRef, useState, type RefObject } from 'react';
import type { ClientMessage } from '../lib/protocol';
import {
  createSessionRestartController,
  type RestartFailureReason,
  type RestartState,
} from '../lib/sessionRestart';
import type { ConnectionPhase, ConnectRequest } from '../types';

export type { RestartFailureReason, RestartState };

export interface SessionRestartActions {
  isAllowed: () => boolean;
  isSocketOpen: () => boolean;
  send: (message: ClientMessage) => boolean;
  onAccepted: () => void;
  onFailed: (reason: RestartFailureReason, cause?: unknown) => void;
  onTimeout: (stage: 'requested' | 'waiting') => void;
}

export interface UseSessionRestartOptions {
  phase: ConnectionPhase;
  reconnectRequest: RefObject<ConnectRequest | null>;
  connectRetryRef: RefObject<(request: ConnectRequest) => void>;
  actionsRef: RefObject<SessionRestartActions | null>;
}

/** Owns remote restart state, the 5s retry timer, and the request/total deadlines. */
export function useSessionRestart(options: UseSessionRestartOptions) {
  const { phase } = options;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [restartState, setRestartState] = useState<RestartState>(null);
  const restartStateRef = useRef<RestartState>(null);

  const controllerRef = useRef<ReturnType<typeof createSessionRestartController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createSessionRestartController({
      isAllowed: () => optionsRef.current.actionsRef.current?.isAllowed() ?? false,
      isSocketOpen: () => optionsRef.current.actionsRef.current?.isSocketOpen() ?? false,
      getReconnectRequest: () => optionsRef.current.reconnectRequest.current,
      send: (message) => optionsRef.current.actionsRef.current?.send(message) ?? false,
      onRetry: (request) => optionsRef.current.connectRetryRef.current(request),
      onAccepted: () => optionsRef.current.actionsRef.current?.onAccepted(),
      onFailed: (reason, cause) => optionsRef.current.actionsRef.current?.onFailed(reason, cause),
      onTimeout: (stage) => optionsRef.current.actionsRef.current?.onTimeout(stage),
      onChange: (next) => {
        restartStateRef.current = next;
        setRestartState(next);
      },
    });
  }
  const controller = controllerRef.current;

  // Depends only on phase and restartState so form edits never reset the 5s retry timer.
  useEffect(() => {
    controller.syncPhase(phase);
  }, [phase, restartState, controller]);

  useEffect(() => () => controller.clearTimers(), [controller]);

  return {
    restartState,
    restartStateRef,
    request: controller.request,
    onResult: controller.handleResult,
    cancel: controller.cancel,
  };
}
