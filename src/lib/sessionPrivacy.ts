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
  lockRelease?: 'off' | 'rejected';
}

// Transient host lock intent, independent of the privacy UI and never persisted.
export function createPrivacyLockIntent() {
  let armed = false;
  let prior = false;
  let opening = false;
  let revision = 0;
  return {
    arm() {
      const previous = { armed, prior, opening };
      const attempt = ++revision;
      prior = armed;
      opening = true;
      armed = true;
      // A definitive synchronous send(false) did not issue the request.
      // Never roll back a prior active/ambiguous intent or a newer result.
      return () => {
        if (attempt !== revision) return;
        prior = previous.prior;
        opening = previous.opening;
        armed = previous.armed;
      };
    },
    requestOff() { opening = false; revision++; },
    isOpening: () => opening,
    confirmEnabled() { opening = false; revision++; armed = true; },
    settle(release: PrivacyResultPayload['lockRelease']) {
      if (!armed || (release !== 'off' && release !== 'rejected')) return false;
      if (release === 'off' && opening) return false;
      if (release === 'rejected' && !opening) return false;
      opening = false;
      revision++;
      if (release === 'rejected' && prior) return false;
      prior = false;
      armed = false;
      return true;
    },
    isArmed: () => armed,
    reset() { prior = opening = false; revision++; armed = false; },
  };
}

export interface SessionPrivacyOptions {
  isLive: () => boolean;
  isAllowed: () => boolean;
  isViewOnly: () => boolean;
  isSocketOpen: () => boolean;
  send: (message: ClientMessage) => boolean;
  lockIntent: ReturnType<typeof createPrivacyLockIntent>;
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
    // The previous privacy implementation may emit OFF during a successful enable.
    if (options.lockIntent.isOpening() && !result.failed && result.enabled === false) return;
    if (!result.failed && result.enabled === true) options.lockIntent.confirmEnabled();
    activeRequestId = 0;
    clearTimer();
    if (options.lockIntent.settle(result.lockRelease)) {
      // Clear only after definitive off/rejection, never an ambiguous request.
      try { options.send({ type: 'lockAfterSessionEnd', enabled: false }); }
      catch { /* Host may retain the safer locked-on-close policy. */ }
    }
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
    const rollbackArm = nextEnabled ? options.lockIntent.arm() : undefined;
    if (!nextEnabled) options.lockIntent.requestOff();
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
      rollbackArm?.();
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
