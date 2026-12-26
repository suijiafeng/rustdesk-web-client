import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { SessionTipMessage } from '../lib/i18n';
import type { ClientMessage } from '../lib/protocol';
import type { RemoteSocket } from '../lib/remoteSocket';
import {
  createSessionPrivacyController,
  type createPrivacyLockIntent,
  type SessionPrivacyState,
} from '../lib/sessionPrivacy';
import type { ConnectionPhase } from '../types';

export interface UseSessionPrivacyOptions {
  autoEnable?: boolean;
  phase: ConnectionPhase;
  lockIntent: ReturnType<typeof createPrivacyLockIntent>;
  phaseRef: RefObject<ConnectionPhase>;
  privacyAllowed: boolean;
  viewOnly: boolean;
  wsRef: RefObject<WebSocket | RemoteSocket | null>;
  send: (message: ClientMessage) => boolean;
  notify: (message: SessionTipMessage, error?: boolean, cause?: unknown) => void;
}

export function useSessionPrivacy(options: UseSessionPrivacyOptions) {
  const { phase } = options;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [state, setState] = useState<SessionPrivacyState>({ enabled: false, pending: false });

  const controllerRef = useRef<ReturnType<typeof createSessionPrivacyController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createSessionPrivacyController({
      isLive: () => optionsRef.current.phaseRef.current === 'live',
      isAllowed: () => optionsRef.current.privacyAllowed,
      isViewOnly: () => optionsRef.current.viewOnly,
      isSocketOpen: () => optionsRef.current.wsRef.current?.readyState === WebSocket.OPEN,
      send: (message) => optionsRef.current.send(message),
      lockIntent: options.lockIntent,
      notify: (message, error, cause) => optionsRef.current.notify(message, error, cause),
      onChange: setState,
    });
  }
  const controller = controllerRef.current;

  const attempted = useRef(false);
  useLayoutEffect(() => {
    if (phase !== 'live') {
      attempted.current = false;
      controller.reset();
      return;
    }
    return () => {
      controller.clearTimer();
    };
  }, [phase, controller]);

  // Send at most one automatic request per session, even if permissions change.
  useLayoutEffect(() => {
    if (phase !== 'live' || attempted.current || !options.autoEnable ||
        !options.privacyAllowed || options.viewOnly) return;
    attempted.current = true;
    if (!state.enabled && !state.pending) controller.toggle();
    // The session lifecycle effect above owns request timer cleanup.
  }, [phase, options.autoEnable, options.privacyAllowed, options.viewOnly, state.enabled, state.pending, controller]);

  return {
    enabled: state.enabled,
    pending: state.pending,
    toggle: controller.toggle,
    onPermission: controller.handlePermission,
    onResult: controller.handleResult,
    reset: controller.reset,
  };
}
