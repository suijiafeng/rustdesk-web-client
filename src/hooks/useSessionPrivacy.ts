import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { SessionTipMessage } from '../lib/i18n';
import type { ClientMessage } from '../lib/protocol';
import type { RemoteSocket } from '../lib/remoteSocket';
import {
  createSessionPrivacyController,
  type SessionPrivacyState,
} from '../lib/sessionPrivacy';
import type { ConnectionPhase } from '../types';

export interface UseSessionPrivacyOptions {
  phase: ConnectionPhase;
  phaseRef: RefObject<ConnectionPhase>;
  privacyAllowed: boolean;
  viewOnly: boolean;
  wsRef: RefObject<WebSocket | RemoteSocket | null>;
  send: (message: ClientMessage) => boolean;
  notify: (message: SessionTipMessage, error?: boolean, cause?: unknown) => void;
}

/** Owns session privacy toggle state, timeout rollback, and disconnect reset. */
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
      notify: (message, error, cause) => optionsRef.current.notify(message, error, cause),
      onChange: setState,
    });
  }
  const controller = controllerRef.current;

  // Cancel any pending timer immediately when leaving live or unmounting.
  useLayoutEffect(() => {
    if (phase !== 'live') {
      controller.reset();
      return;
    }
    return () => {
      controller.clearTimer();
    };
  }, [phase, controller]);

  return {
    enabled: state.enabled,
    pending: state.pending,
    toggle: controller.toggle,
    onPermission: controller.handlePermission,
    onResult: controller.handleResult,
    reset: controller.reset,
  };
}
