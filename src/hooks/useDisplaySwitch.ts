import { useLayoutEffect, useRef, useState, type SetStateAction } from 'react';
import { t, type SessionTipMessage } from '../lib/i18n';
import type { ClientMessage } from '../lib/protocol';
import type { ConnectionPhase } from '../types';

const DISPLAY_SWITCH_TIMEOUT_MS = 5000;

export function useDisplaySwitch(
  phase: ConnectionPhase,
  send: (message: ClientMessage) => boolean,
  notify: (message: SessionTipMessage, error?: boolean, cause?: unknown) => void,
) {
  const [display, setConfirmedDisplay] = useState(0);
  const [pendingDisplay, setPendingDisplay] = useState<number | null>(null);
  const pending = useRef<{ index: number; timer: number } | null>(null);

  function clearRequest() {
    if (!pending.current) return;
    window.clearTimeout(pending.current.timer);
    pending.current = null;
    setPendingDisplay(null);
  }

  // The timeout belongs to this live connection, not to a toolbar or menu.
  useLayoutEffect(() => {
    if (phase === 'live') return clearRequest;
  }, [phase]);

  // Both peer updates and display messages are authoritative, including automatic
  // switches triggered by following the active window.
  function setDisplay(next: SetStateAction<number>) {
    setConfirmedDisplay(next);
    const request = pending.current;
    if (!request) return;
    clearRequest();
    if (next === request.index) {
      notify(locale => t(locale, 'displaySwitched').replace('{index}', String(request.index + 1)));
    } else {
      notify('displaySwitchFailed', true);
    }
  }

  function requestDisplay(index: number) {
    if (phase !== 'live' || pending.current || index === display) return;
    const timer = window.setTimeout(() => {
      if (pending.current?.timer !== timer) return;
      clearRequest();
      notify('displaySwitchFailed', true);
    }, DISPLAY_SWITCH_TIMEOUT_MS);
    pending.current = { index, timer };
    setPendingDisplay(index);
    try {
      if (!send({ type: 'switchDisplay', display: index })) {
        clearRequest();
        notify('displaySwitchFailed', true);
        return;
      }
    } catch (error) {
      clearRequest();
      notify('displaySwitchFailed', true, error);
      return;
    }
    if (pending.current) notify('displaySwitchPending');
  }

  return { display, pendingDisplay, setDisplay, requestDisplay };
}
