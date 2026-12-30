import { useEffect, useRef, useState } from 'react';
import { createSessionRestartController, type SessionRestartOptions, type RestartState } from '../lib/sessionRestart';
import type { ConnectionPhase } from '../types';

type UseSessionRestartOptions = Omit<SessionRestartOptions, 'onChange'> & { phase: ConnectionPhase };

export function useSessionRestart(options: UseSessionRestartOptions) {
  const { phase } = options;
  const actions = useRef(options);
  actions.current = options;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const [restartState, setRestartState] = useState<RestartState>(null);
  const restartStateRef = useRef<RestartState>(null);
  const [controller] = useState(() => createSessionRestartController({
    isAllowed: () => actions.current.isAllowed(),
    isSocketOpen: () => actions.current.isSocketOpen(),
    getPhase: () => phaseRef.current,
    getReconnectRequest: () => actions.current.getReconnectRequest(),
    send: message => actions.current.send(message),
    onRetry: request => actions.current.onRetry(request),
    onAccepted: () => actions.current.onAccepted(),
    onFailed: (reason, cause) => actions.current.onFailed(reason, cause),
    onTimeout: stage => actions.current.onTimeout(stage),
    onChange: next => {
      restartStateRef.current = next;
      setRestartState(next);
    },
  }));

  useEffect(() => {
    controller.syncPhase(phase);
    return () => controller.clearTimers();
  }, [phase, controller]);

  return {
    restartState,
    restartStateRef,
    request: controller.request,
    onResult: controller.handleResult,
    cancel: controller.cancel,
  };
}
