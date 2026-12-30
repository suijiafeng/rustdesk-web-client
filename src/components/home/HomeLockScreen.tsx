import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { t, type Locale } from '../../lib/i18n';
import { vaultErrorText } from '../VaultModal';
import { ConfirmDialog } from '../RestartAction';

export interface LockScreenViewProps {
  locale: Locale;
  onUnlock: (password: string) => Promise<void>;
  onReset: () => void;
}

interface UnlockFormProps extends LockScreenViewProps {
  onBack?: () => void;
  renderSubmit?: (busy: boolean) => ReactNode;
}

export function UnlockForm({ locale, onUnlock, onReset, onBack, renderSubmit }: UnlockFormProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = inputRef.current;
    if (!input || busy) return;
    if (!input.value) {
      input.focus();
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onUnlock(input.value);
    } catch (err) {
      setError(vaultErrorText(locale, err));
      input.focus();
      input.select();
    } finally {
      setBusy(false);
    }
  }

  const unlockLabel = t(locale, busy ? 'vaultUnlocking' : 'vaultUnlockAction');
  return (
    <>
      <form
        className="rd-screen-unlock"
        autoComplete="off"
        aria-labelledby="screen-lock-title"
        aria-busy={busy}
        onSubmit={unlock}
        onKeyDown={event => {
          if (event.key === 'Escape' && onBack && !busy && !event.nativeEvent.isComposing) {
            event.preventDefault();
            onBack();
          }
          if (event.key === 'Enter' && event.repeat) event.preventDefault();
        }}
      >
        <input
          ref={inputRef}
          type="password"
          name="screenLockPassword"
          autoComplete="off"
          autoFocus
          data-testid="screen-lock-password"
          readOnly={busy}
          aria-label={t(locale, 'vaultMasterPassword')}
          placeholder={t(locale, 'vaultMasterPassword')}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? 'screen-lock-error' : undefined}
          onChange={() => setError('')}
        />
        {error && <p id="screen-lock-error" role="alert">{error}</p>}
        <button type="submit" data-testid="screen-unlock" aria-label={unlockLabel} disabled={busy}>
          {renderSubmit ? renderSubmit(busy) : unlockLabel}
        </button>
        <button type="button" data-testid="screen-lock-reset" disabled={busy} onClick={() => setConfirmReset(true)}>
          {t(locale, 'screenLockForgot')}
        </button>
      </form>
      <ConfirmDialog
        open={confirmReset}
        locale={locale}
        title={t(locale, 'confirmResetVaultTitle')}
        description={t(locale, 'confirmResetVaultBody')}
        confirmLabel={t(locale, 'vaultResetAction')}
        onClose={() => setConfirmReset(false)}
        onConfirm={() => {
          try {
            onReset();
          } catch (err) {
            setError(vaultErrorText(locale, err));
          }
        }}
      />
    </>
  );
}
