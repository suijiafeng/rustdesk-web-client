import { useState } from 'react';
import { ArrowRight, Eye, EyeOff, KeyRound } from 'lucide-react';
import { t, type Locale } from '../lib/i18n';

export function DesktopLoginFields({ locale, hasSavedPassword, isConnecting }: {
  locale: Locale;
  hasSavedPassword: boolean;
  isConnecting: boolean;
}) {
  const [changePassword, setChangePassword] = useState(false);
  const [visible, setVisible] = useState(false);
  if (hasSavedPassword && !changePassword) {
    return (
      <>
        <button type="submit" className="rd-desktop-saved-login" data-testid="connect"
          data-login-entry disabled={isConnecting}>
          <KeyRound size={16} aria-hidden="true" />
          <span>{t(locale, 'useSavedPassword')}</span>
          <ArrowRight size={20} aria-hidden="true" />
        </button>
        <button type="button" className="rd-desktop-login-option" disabled={isConnecting}
          onClick={() => setChangePassword(true)}>
          {t(locale, 'useOtherPassword')}
        </button>
      </>
    );
  }

  return (
    <>
      <div className="rd-desktop-password-row">
        <input
          id="rd-desktop-password" name="devicePassword" data-testid="desktop-password" data-login-entry
          type={visible ? 'text' : 'password'} autoComplete="current-password"
          aria-label={t(locale, 'password')} placeholder={t(locale, 'password')}
          autoFocus={changePassword}
        />
        <button type="button" aria-label={t(locale, visible ? 'hidePasswordAria' : 'showPasswordAria')}
          aria-pressed={visible} onClick={() => setVisible(!visible)}>
          {visible ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
        <button type="submit" data-testid="connect" aria-label={t(locale, 'remoteLogin')}
          title={t(locale, 'remoteLogin')} disabled={isConnecting}>
          <ArrowRight size={20} aria-hidden="true" />
        </button>
      </div>
      <label className="rd-desktop-login-option">
        <input type="checkbox" name="rememberPassword" defaultChecked={hasSavedPassword} />
        {t(locale, 'rememberPassword')}
      </label>
    </>
  );
}
