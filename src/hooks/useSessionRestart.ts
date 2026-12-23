import { useEffect, useRef, useState } from 'react';
import { createSessionRestartController, type SessionRestartOptions, type RestartState } from '../lib/sessionRestart';
import type { ConnectionPhase } from '../types';

type UseSessionRestartOptions = Omit<SessionRestartOptions, 'onChange'> & { phase: ConnectionPhase };

export function useSessionRestart(options: UseSessionRestartOptions) {
  const { phase } = options;
  const actions = useRef(options);
  actions.current = options;
  const [restartState, setRestartState] = useState<RestartState>(null);
  const restartStateRef = useRef<RestartState>(null);
  const [controller] = useState(() => createSessionRestartController({
    isAllowed: () => actions.current.isAllowed(),
    isSocketOpen: () => actions.current.isSocketOpen(),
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
