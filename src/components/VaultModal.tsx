import React, { useId, useState } from 'react';
import { Lock, ShieldCheck, X } from 'lucide-react';
import { t, type Locale } from '../lib/i18n';
import { LegacyStorageError } from '../lib/legacyStorage';
import { VAULT_MIN_PASSWORD_LENGTH, VaultError } from '../lib/vault';
import { useDialogFocus } from '../hooks/useDialogFocus';
import { ConfirmDialog } from './RestartAction';

export type VaultModalMode = 'setup' | 'unlock' | 'change' | 'migrate';

const modalText = {
  setup: { title: 'vaultSetupTitle', hint: 'vaultSetupHint', submit: 'saveAction' },
  unlock: { title: 'vaultUnlockTitle', hint: 'vaultUnlockHint', submit: 'vaultUnlockAction' },
  change: { title: 'vaultChangeTitle', hint: 'vaultChangeHint', submit: 'saveAction' },
  migrate: { title: 'legacySetup', hint: 'legacySetupHint', submit: 'legacyImport' },
} as const;

interface VaultModalProps {
  locale: Locale;
  mode: VaultModalMode;
  opener?: Element | null;
  onSetup: (masterPassword: string) => Promise<void>;
  onUnlock: (masterPassword: string) => Promise<void>;
  onChangePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  onResetVault: () => void;
  onClose: () => void;
}

export function vaultErrorText(locale: Locale, error: unknown): string {
  if (error instanceof LegacyStorageError) {
    if (error.code === 'CHANGED') return t(locale, 'legacyChanged');
    if (error.code === 'UNAVAILABLE') return t(locale, 'vaultErrStorage');
    if (error.code === 'KEY_UNAVAILABLE') return t(locale, 'legacyKeyMissing');
    return t(locale, 'legacyReadError');
  }
  if (error instanceof VaultError) {
    if (error.code === 'INVALID_PASSWORD') return t(locale, 'vaultErrInvalid');
    if (error.code === 'CHANGED' || error.code === 'LOCKED') return t(locale, 'legacyChanged');
    if (error.code === 'WEAK_PASSWORD') return t(locale, 'vaultErrTooShort');
    if (error.code === 'CORRUPT') return t(locale, 'vaultErrCorrupt');
    if (error.code === 'STORAGE_UNAVAILABLE') return t(locale, 'vaultErrStorage');
  }
  return t(locale, 'vaultErrStorage');
}

export function VaultModal({
  locale,
  mode,
  opener,
  onSetup,
  onUnlock,
  onChangePassword,
  onResetVault,
  onClose,
}: VaultModalProps) {
  const titleId = useId();
  const errorId = useId();
  const [currentPassword, setCurrentPassword] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);

  const dialogRef = useDialogFocus(() => { if (!busy) onClose(); }, opener);
  const { title: titleKey, hint: hintKey, submit } = modalText[mode];
  const submitKey = busy ? (mode === 'unlock' ? 'vaultUnlocking' : 'vaultEncrypting') : submit;

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');

    if (mode === 'unlock') {
      if (!password) {
        setError(t(locale, 'vaultErrInvalid'));
        return;
      }
      setBusy(true);
      try {
        await onUnlock(password);
        onClose();
      } catch (err) {
        setError(vaultErrorText(locale, err));
      } finally {
        setBusy(false);
      }
      return;
    }

    if (password.length < VAULT_MIN_PASSWORD_LENGTH) {
      setError(t(locale, 'vaultErrTooShort'));
      return;
    }
    if (password !== confirmPassword) {
      setError(t(locale, 'vaultErrMismatch'));
      return;
    }

    setBusy(true);
    try {
      if (mode === 'setup' || mode === 'migrate') {
        await onSetup(password);
      } else {
        await onChangePassword(currentPassword, password);
      }
      onClose();
    } catch (err) {
      setError(vaultErrorText(locale, err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div
        className="rd-password-scrim"
        onClick={(e) => {
          if (e.target === e.currentTarget && !busy) onClose();
        }}
      >
        <form
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className="rd-password-dialog"
          data-testid="vault-modal"
          aria-busy={busy}
          onSubmit={(e) => { void handleSubmit(e); }}
        >
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <h2 id={titleId} className="text-base font-semibold text-[var(--ink)] m-0 flex items-center gap-2">
              {mode === 'unlock'
                ? <Lock size={17} className="text-[var(--accent)] shrink-0" aria-hidden="true" />
                : <ShieldCheck size={17} className="text-[var(--accent)] shrink-0" aria-hidden="true" />}
              <span>{t(locale, titleKey)}</span>
            </h2>
            <button
              type="button"
              className="w-9 h-9 inline-flex items-center justify-center rounded-lg border-0 bg-transparent text-[var(--ink-soft)] hover:bg-[var(--rd-hover-bg)]"
              aria-label={t(locale, 'close')}
              disabled={busy}
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </div>

          <p className="mt-0 mb-3 text-xs text-[var(--ink-soft)] leading-relaxed">
            {t(locale, hintKey)}
          </p>

          <div className="flex flex-col gap-3">
            {mode === 'change' && (
              <label className="flex flex-col gap-1 text-xs font-medium text-[var(--ink-soft)]">
                <span>{t(locale, 'vaultCurrentPassword')}</span>
                <input
                  type="password"
                  className="rd-input"
                  data-testid="vault-current-password"
                  value={currentPassword}
                  autoFocus
                  readOnly={busy}
                  autoComplete="current-password"
                  onChange={(e) => { setCurrentPassword(e.target.value); setError(''); }}
                />
              </label>
            )}

            <label className="flex flex-col gap-1 text-xs font-medium text-[var(--ink-soft)]">
              <span>{t(locale, mode === 'change' ? 'vaultNewPassword' : 'vaultMasterPassword')}</span>
              <input
                type="password"
                className="rd-input"
                data-testid="vault-password"
                value={password}
                autoFocus={mode !== 'change'}
                readOnly={busy}
                aria-invalid={Boolean(error) || undefined}
                aria-describedby={error ? errorId : undefined}
                autoComplete={mode === 'unlock' ? 'current-password' : 'new-password'}
                placeholder={mode === 'unlock' ? '' : t(locale, 'vaultPasswordPlaceholder')}
                onChange={(e) => { setPassword(e.target.value); setError(''); }}
              />
            </label>

            {mode !== 'unlock' && (
              <label className="flex flex-col gap-1 text-xs font-medium text-[var(--ink-soft)]">
                <span>{t(locale, 'vaultConfirmPassword')}</span>
                <input
                  type="password"
                  className="rd-input"
                  data-testid="vault-confirm-password"
                  value={confirmPassword}
                  readOnly={busy}
                  autoComplete="new-password"
                  placeholder={t(locale, 'vaultPasswordPlaceholder')}
                  onChange={(e) => { setConfirmPassword(e.target.value); setError(''); }}
                />
              </label>
            )}

            {error && (
              <p id={errorId} role="alert" data-testid="vault-error" className="m-0 text-sm text-[var(--bad)]">
                {error}
              </p>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 mt-4">
            {mode === 'unlock' ? (
              <button
                type="button"
                className="text-xs font-medium text-[var(--bad)] hover:underline border-0 bg-transparent p-0 cursor-pointer"
                data-testid="vault-reset-trigger"
                disabled={busy}
                onClick={() => setConfirmResetOpen(true)}
              >
                {t(locale, 'vaultResetAction')}
              </button>
            ) : <span />}

            <div className="flex items-center gap-2">
              <button
                type="button"
                className="rd-btn"
                style={{ minHeight: 40 }}
                disabled={busy}
                onClick={onClose}
              >
                {t(locale, 'cancel')}
              </button>
              <button
                type="submit"
                className="rd-btn primary"
                style={{ minHeight: 40 }}
                data-testid="vault-submit"
                disabled={busy}
              >
                {t(locale, submitKey)}
              </button>
            </div>
          </div>
        </form>
      </div>

      <ConfirmDialog
        open={confirmResetOpen}
        locale={locale}
        title={t(locale, 'confirmResetVaultTitle')}
        description={t(locale, 'confirmResetVaultBody')}
        confirmLabel={t(locale, 'vaultResetAction')}
        danger
        onClose={() => setConfirmResetOpen(false)}
        onConfirm={() => {
          setConfirmResetOpen(false);
          onResetVault();
          onClose();
        }}
      />
    </>
  );
}
