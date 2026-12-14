import { ArrowRight, Loader2 } from 'lucide-react';
import { t, type Locale } from '../../../lib/i18n';

export function DesktopLoginFields({ locale, hasSavedPassword, remember, onRememberChange, isConnecting, onCancel }: {
  locale: Locale;
  hasSavedPassword: boolean;
  remember: boolean;
  onRememberChange: (checked: boolean) => void;
  isConnecting: boolean;
  onCancel: () => void;
}) {
  const actionLabel = t(locale, isConnecting ? 'cancelConnection' : 'remoteLogin');
  return (
    <>
      <div className="rd-desktop-password-row">
        <input
          id="rd-desktop-password" name="devicePassword"
          data-testid="desktop-password" data-login-entry
          disabled={isConnecting}
          type="password" autoComplete={hasSavedPassword ? 'off' : 'current-password'}
          aria-label={t(locale, hasSavedPassword ? 'savedPasswordIndicator' : 'password')}
          placeholder={hasSavedPassword ? '••••••••' : t(locale, 'password')}
        />
        <button type={isConnecting ? 'button' : 'submit'} data-testid={isConnecting ? 'cancel-connect' : 'connect'}
          aria-label={actionLabel} title={actionLabel} onClick={isConnecting ? e => {
            e.preventDefault();
            onCancel();
          } : undefined}>
          {isConnecting
            ? <Loader2 size={20} className="motion-safe:animate-spin" aria-hidden="true" />
            : <ArrowRight size={20} aria-hidden="true" />}
        </button>
      </div>
      <span className="sr-only" role="status">{isConnecting ? t(locale, 'connecting') : ''}</span>
      <label className="rd-desktop-login-option">
        <input type="checkbox" name="rememberPassword" checked={remember} disabled={isConnecting}
          onChange={event => onRememberChange(event.target.checked)} />
        {t(locale, 'rememberPassword')}
      </label>
    </>
  );
}
