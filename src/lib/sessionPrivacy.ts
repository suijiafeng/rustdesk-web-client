import type { SessionTipMessage } from './i18n';
import type { ClientMessage } from './protocol';

export const PRIVACY_TIMEOUT_MS = 15_000;

export interface SessionPrivacyState {
  enabled: boolean;
  pending: boolean;
}

export interface PrivacyResultPayload {
  enabled?: boolean;
  failed: boolean;
}

export interface SessionPrivacyOptions {
  isLive: () => boolean;
  isAllowed: () => boolean;
  isViewOnly: () => boolean;
  isSocketOpen: () => boolean;
  send: (message: ClientMessage) => boolean;
  notify: (message: SessionTipMessage, error?: boolean, cause?: unknown) => void;
  onChange: (state: SessionPrivacyState) => void;
}

export function createSessionPrivacyController(options: SessionPrivacyOptions) {
  let state: SessionPrivacyState = { enabled: false, pending: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeRequestId = 0;
  let nextRequestId = 0;

  const setState = (next: SessionPrivacyState) => {
    if (state.enabled === next.enabled && state.pending === next.pending) return;
    state = next;
    options.onChange(state);
  };

  const clearTimer = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };

  const reset = () => {
    activeRequestId = 0;
    clearTimer();
    setState({ enabled: false, pending: false });
  };

  const handlePermission = (allowed: boolean) => {
    if (allowed) return;
    activeRequestId = 0;
    clearTimer();
    setState({ enabled: state.enabled, pending: false });
  };

  const handleResult = (result: PrivacyResultPayload) => {
    if (!options.isLive()) return;
    activeRequestId = 0;
    clearTimer();
    const enabled = typeof result.enabled === 'boolean' ? result.enabled : state.enabled;
    setState({ enabled, pending: false });
    options.notify(result.failed ? 'privacyFailed' : enabled ? 'privacyOn' : 'privacyOff', result.failed);
  };

  const toggle = () => {
    if (!options.isLive() || !options.isAllowed() || options.isViewOnly() || state.pending) {
      return false;
    }
    if (!options.isSocketOpen()) {
      options.notify('privacyFailed', true);
      return false;
    }
    const nextEnabled = !state.enabled;
    const requestId = ++nextRequestId;
    activeRequestId = requestId;
    setState({ enabled: state.enabled, pending: true });

    let sent = false;
    try {
      sent = options.send({ type: 'privacy', enabled: nextEnabled });
    } catch (error) {
      if (activeRequestId === requestId && state.pending) {
        activeRequestId = 0;
        clearTimer();
        setState({ enabled: state.enabled, pending: false });
        options.notify('privacyFailed', true, error);
      }
      return false;
    }
    if (!sent) {
      if (activeRequestId === requestId && state.pending) {
        activeRequestId = 0;
        clearTimer();
        setState({ enabled: state.enabled, pending: false });
        options.notify('privacyFailed', true);
      }
      return false;
    }
    if (activeRequestId === requestId && state.pending) {
      clearTimer();
      timer = setTimeout(() => {
        if (activeRequestId !== requestId || !state.pending) return;
        activeRequestId = 0;
        timer = undefined;
        setState({ enabled: state.enabled, pending: false });
        options.notify('privacyFailed', true);
      }, PRIVACY_TIMEOUT_MS);
      options.notify('privacyWaiting');
    }
    return true;
  };

  return {
    getState: () => state,
    toggle,
    handlePermission,
    handleResult,
    reset,
    clearTimer,
  };
}
