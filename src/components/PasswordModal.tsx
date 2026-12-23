import React, { useId, useState } from 'react';
import { X } from 'lucide-react';
import { staySignedInLabel } from '../lib/gatewayAuth';
import { t, type Locale } from '../lib/i18n';
import { useDialogFocus } from '../hooks/useDialogFocus';
import { ClearSavedPasswordDialog } from './PeerDialogs';

interface PasswordModalProps {
  locale: Locale;
  submitLabel?: string;
  tokenOnly?: boolean;
  error?: string;
  errorField?: 'token' | 'password';
  opener?: Element | null;
  targetLabel: string;
  password: string;
  rememberPassword: boolean;
  hasSavedPassword: boolean;
  gatewayToken: string;
  authRequired: boolean;
  rememberSession?: boolean;
  canPersistSession?: boolean;
  persistentSessionDays?: number;
  isConnecting: boolean;
  onChangePassword: (value: string) => void;
  onChangeRememberPassword: (checked: boolean) => void;
  onClearSavedPassword: () => void;
  onChangeGatewayToken: (value: string) => void;
  onChangeRememberSession?: (checked: boolean) => void;
  onSubmit: (e: React.FormEvent) => void;
  onClose: () => void;
}

export function PasswordModal({
  locale,
  submitLabel,
  tokenOnly = false,
  error,
  errorField,
  opener,
  targetLabel,
  password,
  rememberPassword,
  hasSavedPassword,
  gatewayToken,
  authRequired,
  rememberSession = true,
  canPersistSession = false,
  persistentSessionDays,
  isConnecting,
  onChangePassword,
  onChangeRememberPassword,
  onClearSavedPassword,
  onChangeGatewayToken,
  onChangeRememberSession,
  onSubmit,
  onClose,
}: PasswordModalProps) {
  const titleId = useId();
  const [confirmClear, setConfirmClear] = useState(false);
  const errorId = useId();
  const tokenError = errorField === 'token';
  const passwordError = errorField === 'password';
  const errorMessage = error && <p id={errorId} role="alert" className="m-0 text-sm text-[var(--bad)]">{error}</p>;
  const dialogRef = useDialogFocus(onClose, opener);
  const [promptBefore, promptAfter] = t(locale, 'passwordPromptSubtitle').split('{device}');

  return (
    <div
      className="rd-password-scrim"
      data-input-scope="local"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <form
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="rd-password-dialog"
        data-testid="password-modal"
        data-input-scope="local"
        onKeyDown={event => {
          if (event.key === 'Enter' && event.repeat) event.preventDefault();
        }}
        onSubmit={onSubmit}
      >
        <div className="flex items-center justify-between gap-2 mb-1">
          <h2 id={titleId} className="text-base font-medium text-[var(--ink)] m-0">
            {t(locale, tokenOnly ? 'gatewayToken' : 'passwordPromptTitle')}
          </h2>
          <button
            type="button"
            className="w-9 h-9 inline-flex items-center justify-center rounded-lg border-0 bg-transparent text-[var(--ink-soft)] hover:bg-[var(--rd-hover-bg)]"
            aria-label={t(locale, 'close')}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        <p className="mt-0 mb-4 text-[13px] leading-5 text-[var(--ink-soft)] [overflow-wrap:anywhere]">
          {tokenOnly ? (
            t(locale, 'gatewayTokenHint')
          ) : (
            <>
              {promptBefore}
              <span className="font-mono-tabular font-semibold text-[var(--ink)]">{targetLabel}</span>
              {promptAfter}
            </>
          )}
        </p>

        <div className="flex flex-col gap-3">
          {!errorField && errorMessage}
          {!tokenOnly && (
            <>
              <label className="flex flex-col gap-1 text-[13px] leading-5 text-[var(--ink-soft)]">
                <span className="flex items-center justify-between gap-2">
                  <span>{t(locale, 'password')}</span>
                  {hasSavedPassword && (
                    <button
                      type="button"
                      className="text-xs font-medium text-[var(--accent-ink)] hover:underline border-0 bg-transparent p-0 cursor-pointer"
                      data-testid="clear-saved-password"
                      disabled={isConnecting}
                      onClick={() => setConfirmClear(true)}
                    >
                      {t(locale, 'clearSavedPassword')}
                    </button>
                  )}
                </span>
                <input
                  type="password"
                  className={passwordError ? 'rd-input has-error' : 'rd-input'}
                  data-testid="password"
                  name="devicePassword"
                  value={password}
                  readOnly={isConnecting}
                  autoFocus={!tokenError}
                  aria-invalid={passwordError || undefined}
                  aria-describedby={passwordError ? errorId : undefined}
                  autoComplete="current-password"
                  placeholder={t(locale, 'passwordPlaceholder')}
                  onChange={(e) => onChangePassword(e.target.value)}
                />
              </label>
              {passwordError && errorMessage}

              <label className="rd-check-row !py-0.5 text-xs">
                <input
                  type="checkbox"
                  data-testid="remember-password"
                  checked={rememberPassword}
                  disabled={isConnecting}
                  onChange={(e) => onChangeRememberPassword(e.target.checked)}
                />
                <span>{t(locale, 'rememberPassword')}</span>
              </label>
            </>
          )}

          {authRequired && (
            <>
              <label className="flex flex-col gap-1 text-[13px] leading-5 text-[var(--ink-soft)]">
                {!tokenOnly && <span>{t(locale, 'gatewayToken')}</span>}
                <input
                  type="password"
                  className={error && tokenError ? 'rd-input has-error' : 'rd-input'}
                  data-testid="gateway-token"
                  name="gatewayToken"
                  value={gatewayToken}
                  readOnly={isConnecting}
                  autoFocus={tokenOnly || tokenError}
                  aria-invalid={!!error && tokenError || undefined}
                  aria-describedby={error && tokenError ? errorId : undefined}
                  autoComplete="off"
                  aria-label={tokenOnly ? t(locale, 'gatewayToken') : undefined}
                  placeholder={t(locale, 'gatewayTokenPlaceholder')}
                  onChange={(e) => onChangeGatewayToken(e.target.value)}
                />
              </label>
              {canPersistSession && onChangeRememberSession && (
                <label className="rd-check-row !py-0.5 text-xs">
                  <input
                    type="checkbox"
                    data-testid="remember-gateway-session"
                    checked={rememberSession}
                    disabled={isConnecting}
                    onChange={(e) => onChangeRememberSession(e.target.checked)}
                  />
                  <span>{staySignedInLabel(locale, persistentSessionDays)}</span>
                </label>
              )}
            </>
          )}
          {tokenError && errorMessage}
        </div>

        <div className="flex items-center justify-end gap-2 mt-4">
          <button
            type="button"
            className="rd-text-action secondary"
            style={{ minHeight: 44 }}
            onClick={onClose}
          >
            {t(locale, 'cancel')}
          </button>
          <button
            type="submit"
            className="rd-btn primary flex-1"
            style={{ minHeight: 44 }}
            data-testid="password-confirm-connect"
            disabled={isConnecting}
          >
            {isConnecting ? t(locale, 'connecting') : (submitLabel ?? t(locale, 'confirmConnect'))}
          </button>
        </div>
      </form>
      {confirmClear && hasSavedPassword && (
        <ClearSavedPasswordDialog
          locale={locale}
          device={targetLabel}
          onClose={() => setConfirmClear(false)}
          onConfirm={onClearSavedPassword}
        />
      )}
    </div>
  );
}
