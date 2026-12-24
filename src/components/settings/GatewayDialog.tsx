import { useContext, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { isValidGatewayToken } from '../../../shared/connectionInput';
import { formatConnectionError } from '../../lib/errors';
import { staySignedInLabel, supportsPersistentSession } from '../../lib/gatewayAuth';
import { t } from '../../lib/i18n';
import { ConfirmDialog } from '../RestartAction';
import { MobileSettingsContext } from './MobileSettingsContext';
import { NetworkDialog } from './NetworkDialog';
import type { SettingsViewProps } from './types';

export function GatewayDialog({
  locale, action, persistentSessionDays, hasSavedToken, isTouchLayout,
  onAuthenticateGateway, onLogoutGateway, onClose,
}: Pick<SettingsViewProps, 'locale' | 'isTouchLayout' | 'onAuthenticateGateway' | 'onLogoutGateway'> & {
  action: 'login' | 'logout';
  persistentSessionDays?: number;
  hasSavedToken: boolean;
  onClose: () => void;
}) {
  const id = useId();
  const mobileSettings = useContext(MobileSettingsContext) !== null;
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [token, setToken] = useState('');
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; invalid?: boolean }>();
  const [discard, setDiscard] = useState(false);
  const login = action === 'login';
  const canRemember = supportsPersistentSession(persistentSessionDays);

  // A reset or lock can unmount the form before a login finishes.
  useLayoutEffect(() => () => request.current?.abort(), []);

  function cancel() {
    if (busy && !login) return;
    if (token && !busy) {
      setDiscard(true);
      return;
    }
    request.current?.abort();
    onClose();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || request.current) return;
    if (login && !isValidGatewayToken(token)) {
      setError({ message: t(locale, 'errGatewayTokenFormat'), invalid: true });
      input.current?.focus();
      return;
    }
    setBusy(true);
    setError(undefined);
    if (!login) {
      const ok = await onLogoutGateway().catch(() => false);
      if (ok) return onClose();
      setBusy(false);
      setError({ message: t(locale, 'gatewaySessionLogoutFailed') });
      return;
    }

    const controller = new AbortController();
    request.current = controller;
    const result = await onAuthenticateGateway(token, {
      remember: canRemember && remember,
      signal: controller.signal,
    }).catch(() => null);
    if (controller.signal.aborted) return;
    request.current = null;
    if (result?.ok) return onClose();
    setBusy(false);
    const formatted = result?.error && formatConnectionError(locale, result.error);
    setError({
      invalid: result?.error?.code === 'GATEWAY_TOKEN_INVALID',
      message: formatted ? [formatted.title, formatted.message].filter(Boolean).join(' · ') : t(locale, 'gatewaySessionLoginFailed'),
    });
    input.current?.focus();
  }

  const discardDialog = discard && (
    <ConfirmDialog
      open
      locale={locale}
      title={t(locale, 'discardTokenChangesTitle')}
      description={mobileSettings ? undefined : t(locale, 'discardTokenChangesHint')}
      confirmLabel={t(locale, 'discardChanges')}
      returnLabel={t(locale, 'continueEditing')}
      onConfirm={onClose}
      onClose={() => {
        setDiscard(false);
        requestAnimationFrame(() => input.current?.focus());
      }}
    />
  );
  if (mobileSettings && discardDialog) return discardDialog;

  return (
    <>
      <NetworkDialog
        locale={locale}
        testId="settings-gateway-dialog"
        title={t(locale, login ? 'gatewaySessionLogin' : 'gatewayLogoutTitle')}
        submitLabel={t(locale, login ? busy ? 'gatewaySessionLoggingIn' : 'gatewaySignInAction' : 'gatewaySessionLogout')}
        submitTestId={login ? 'settings-gateway-token-save' : 'settings-gateway-logout-confirm'}
        cancelTestId={login ? 'settings-gateway-token-cancel' : 'settings-gateway-logout-cancel'}
        changed={Boolean(token)}
        busy={busy}
        cancelDisabled={!login && busy}
        submitDisabled={login && !token.trim()}
        onClose={cancel}
        onSubmit={submit}
      >
        {login ? (
          <>
            <label className="rd-server-field">
              <span>{t(locale, 'gatewayAccessToken')}</span>
              <input
                ref={input}
                type="password"
                className={error?.invalid ? 'rd-input has-error' : 'rd-input'}
                data-testid="settings-gateway-token"
                value={token}
                readOnly={busy}
                autoFocus={!isTouchLayout}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={error?.invalid || undefined}
                aria-describedby={error ? `${id}-error` : `${id}-hint`}
                placeholder={t(locale, hasSavedToken ? 'gatewayEnterToken' : 'gatewayInputPlaceholder')}
                onChange={event => {
                  setToken(event.target.value);
                  setError(undefined);
                }}
              />
            </label>
            <span hidden id={`${id}-hint`}>{t(locale, 'gatewaySessionHint')}</span>
            {canRemember && (
              <label className="settings-option-row">
                <span>{staySignedInLabel(locale, persistentSessionDays)}</span>
                <input
                  type="checkbox"
                  role="switch"
                  className="ui-switch"
                  data-testid="settings-gateway-remember"
                  checked={remember}
                  disabled={busy}
                  onChange={event => setRemember(event.target.checked)}
                />
              </label>
            )}
          </>
        ) : (
          <p className={mobileSettings ? 'rd-settings-dialog-hint' : 'm-0 text-sm'}>
            {t(locale, mobileSettings ? 'gatewayLogoutHintShort' : 'gatewayLogoutHint')}
          </p>
        )}
        {error && (
          <p id={`${id}-error`} role="alert" className="rd-settings-description text-[var(--bad)] m-0">
            {error.message}
          </p>
        )}
      </NetworkDialog>
      {discardDialog}
    </>
  );
}
