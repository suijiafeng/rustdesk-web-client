import React, { useId, useState } from 'react';
import { Lock, X } from 'lucide-react';
import { t, type Locale } from '../lib/i18n';
import { LegacyStorageError } from '../lib/legacyStorage';
import { newVaultPasswordError, VaultError } from '../lib/vault';
import { useDialogFocus } from '../hooks/useDialogFocus';

export type VaultModalMode = 'setup' | 'change' | 'migrate';

const modalText = {
  setup: { title: 'vaultSetupTitle', hint: 'vaultSetupHint', submit: 'saveAction' },
  change: { title: 'vaultChangeTitle', hint: 'vaultChangeHint', submit: 'saveAction' },
  migrate: { title: 'legacySetup', hint: 'legacySetupHint', submit: 'legacyImport' },
} as const;

interface VaultModalProps {
  locale: Locale;
  mode: VaultModalMode;
  opener?: Element | null;
  onRemember?: () => void;
  onSetup: (masterPassword: string) => Promise<void>;
  onChangePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  onClose: () => void;
}

type PasswordFieldName = 'current' | 'password' | 'confirm';

function PasswordField({ label, error, ...input }: React.ComponentProps<'input'> & {
  name: PasswordFieldName;
  label: string;
  error?: string;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-[13px] leading-5 text-[var(--ink-soft)]">{label}</label>
      <input
        {...input}
        id={id}
        type="password"
        className={error ? 'rd-input has-error' : 'rd-input'}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
      />
      {error && <VaultAlert id={`${id}-error`} message={error} />}
    </div>
  );
}

function VaultAlert({ id, message }: { id?: string; message: string }) {
  return (
    <p id={id} role="alert" data-testid="vault-error" className="m-0 text-[13px] leading-5 text-[var(--bad)]">
      {message}
    </p>
  );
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
    if (error.code === 'LOCKED') return t(locale, 'screenLockTitle');
    if (error.code === 'CHANGED' || error.code === 'UNCONFIGURED') return t(locale, 'vaultErrChanged');
    if (error.code === 'WEAK_PASSWORD') return t(locale, 'vaultErrTooShort');
    if (error.code === 'PASSWORD_FORMAT') return t(locale, 'vaultErrFormat');
    if (error.code === 'CORRUPT') return t(locale, 'vaultErrCorrupt');
    if (error.code === 'STORAGE_UNAVAILABLE') return t(locale, 'vaultErrStorage');
  }
  return t(locale, 'vaultErrStorage');
}

export function VaultModal({
  locale,
  mode,
  opener,
  onRemember,
  onSetup,
  onChangePassword,
  onClose,
}: VaultModalProps) {
  const titleId = useId();
  const hintId = useId();
  const [currentPassword, setCurrentPassword] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field?: PasswordFieldName; message: string }>();

  const dialogRef = useDialogFocus(() => { if (!busy) onClose(); }, opener);
  const { title: titleKey, hint: hintKey, submit } = modalText[mode];
  const submitKey = busy ? 'vaultEncrypting' : submit;

  function showError(message: string, field?: PasswordFieldName) {
    setError({ field, message });
    if (!field) return;
    const input = dialogRef.current?.elements.namedItem(field);
    if (input instanceof HTMLInputElement) input.focus();
  }

  function clearError(field: PasswordFieldName) {
    if (!error?.field || error.field === field || (field === 'password' && error.field === 'confirm')) {
      setError(undefined);
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (mode === 'change' && !currentPassword) {
      return showError(t(locale, 'vaultErrInvalid'), 'current');
    }
    const passwordError = newVaultPasswordError(password);
    if (passwordError) return showError(vaultErrorText(locale, passwordError), 'password');
    if (password !== confirmPassword) {
      return showError(t(locale, 'vaultErrMismatch'), 'confirm');
    }

    setError(undefined);
    setBusy(true);
    try {
      if (mode === 'change') {
        await onChangePassword(currentPassword, password);
      } else {
        await onSetup(password);
      }
      onRemember?.();
      onClose();
    } catch (err) {
      const message = vaultErrorText(locale, err);
      if (err instanceof VaultError && err.code === 'INVALID_PASSWORD') {
        showError(message, mode === 'change' ? 'current' : 'password');
      } else if (err instanceof VaultError && (err.code === 'WEAK_PASSWORD' || err.code === 'PASSWORD_FORMAT')) {
        showError(message, 'password');
      } else {
        showError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="rd-password-scrim"
      data-input-scope="local"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <form
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={hintId}
        tabIndex={-1}
        className="rd-password-dialog"
        data-testid="vault-modal"
        data-input-scope="local"
        aria-busy={busy}
        onSubmit={(e) => { void handleSubmit(e); }}
      >
        <div className="flex items-center justify-between gap-2 mb-1">
          <h2 id={titleId} className="text-base font-medium text-[var(--ink)] m-0 flex items-center gap-2">
            <Lock size={18} strokeWidth={1.5} className="text-[var(--ink-soft)] shrink-0" aria-hidden="true" />
            <span>{t(locale, titleKey)}</span>
          </h2>
          <button
            type="button"
            className="w-9 h-9 shrink-0 inline-flex items-center justify-center rounded-lg border-0 bg-transparent text-[var(--ink-soft)] hover:bg-[var(--rd-hover-bg)]"
            aria-label={t(locale, 'close')}
            disabled={busy}
            onClick={onClose}
          >
            <X size={18} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>

        <p id={hintId} className="mt-0 mb-4 text-[13px] leading-5 text-[var(--ink-soft)]">
          {t(locale, onRemember ? 'vaultRememberSetupHint' : hintKey)}
        </p>

        <div className="flex flex-col gap-3">
          {mode === 'change' && (
            <PasswordField
              name="current"
              label={t(locale, 'vaultCurrentPassword')}
              data-testid="vault-current-password"
              value={currentPassword}
              autoFocus
              readOnly={busy}
              autoComplete="current-password"
              error={error?.field === 'current' ? error.message : undefined}
              onChange={(e) => { setCurrentPassword(e.target.value); clearError('current'); }}
            />
          )}

          <PasswordField
            name="password"
            label={t(locale, mode === 'change' ? 'vaultNewPassword' : 'vaultMasterPassword')}
            data-testid="vault-password"
            value={password}
            autoFocus={mode !== 'change'}
            readOnly={busy}
            autoComplete="new-password"
            placeholder={t(locale, 'vaultPasswordPlaceholder')}
            error={error?.field === 'password' ? error.message : undefined}
            onChange={(e) => { setPassword(e.target.value); clearError('password'); }}
          />

          <PasswordField
            name="confirm"
            label={t(locale, 'vaultConfirmPassword')}
            data-testid="vault-confirm-password"
            value={confirmPassword}
            readOnly={busy}
            autoComplete="new-password"
            error={error?.field === 'confirm' ? error.message : undefined}
            onChange={(e) => { setConfirmPassword(e.target.value); clearError('confirm'); }}
          />

          {error && !error.field && <VaultAlert message={error.message} />}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 mt-4">
          <button
            type="button"
            className="rd-text-action secondary"
            disabled={busy}
            onClick={onClose}
          >
            {t(locale, 'cancel')}
          </button>
          <button
            type="submit"
            className="rd-btn primary"
            data-testid="vault-submit"
            disabled={busy}
          >
            {t(locale, submitKey)}
          </button>
        </div>
      </form>
    </div>
  );
}
