import { useEffect, useRef, useState } from 'react';
import { createSessionRestartController, type SessionRestartOptions, type RestartState } from '../lib/sessionRestart';

type UseSessionRestartOptions = Omit<SessionRestartOptions, 'onChange'>;

export function useSessionRestart(options: UseSessionRestartOptions) {
  const actions = useRef(options);
  actions.current = options;
  const [restartState, setRestartState] = useState<RestartState>(null);
  const restartStateRef = useRef<RestartState>(null);
  const [controller] = useState(() => createSessionRestartController({
    isAllowed: () => actions.current.isAllowed(),
    isSocketOpen: () => actions.current.isSocketOpen(),
    getPhase: actions.current.getPhase ? () => actions.current.getPhase!() : undefined,
    getReconnectRequest: () => actions.current.getReconnectRequest(),
    send: message => actions.current.send(message),
    onRetry: request => actions.current.onRetry(request),
    cancelRetry: () => actions.current.cancelRetry(),
    onAccepted: () => actions.current.onAccepted(),
    onFailed: (reason, cause) => actions.current.onFailed(reason, cause),
    onTimeout: stage => actions.current.onTimeout(stage),
    onChange: next => {
      restartStateRef.current = next;
      setRestartState(next);
    },
  }));

  useEffect(() => () => controller.clearTimers(), [controller]);

  return {
    restartState,
    restartStateRef,
    request: controller.request,
    onResult: controller.handleResult,
    expireRetryIfOverdue: controller.expireRetryIfOverdue,
    syncPhase: controller.syncPhase,
    cancel: controller.cancel,
  };
}
