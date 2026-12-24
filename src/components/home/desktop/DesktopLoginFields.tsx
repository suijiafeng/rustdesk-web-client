import { ArrowRight, Loader2 } from 'lucide-react';
import { useRef } from 'react';
import { t, type Locale } from '../../../lib/i18n';

export function DesktopLoginFields({ locale, hasSavedPassword, remember, onRememberChange, onEditPassword, invalid, isConnecting, onCancel }: {
  locale: Locale;
  hasSavedPassword: boolean;
  remember: boolean;
  onRememberChange: (checked: boolean) => void;
  onEditPassword?: () => void;
  invalid?: boolean;
  isConnecting: boolean;
  onCancel: () => void;
}) {
  const actionLabel = t(locale, isConnecting ? 'cancelConnection' : 'remoteLogin');
  const loginClick = useRef<{ time: number; x: number; y: number } | null>(null);
  return (
    <>
      <div className="rd-desktop-password-row">
        <input
          id="rd-desktop-password" name="devicePassword"
          data-testid="desktop-password" data-login-entry
          onChange={onEditPassword}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? 'rustdesk-hero-error' : undefined}
          disabled={isConnecting}
          type="password" autoComplete={hasSavedPassword ? 'off' : 'current-password'}
          aria-label={t(locale, hasSavedPassword ? 'savedPasswordIndicator' : 'password')}
          placeholder={hasSavedPassword ? '••••••••' : t(locale, 'password')}
        />
        <button type={isConnecting ? 'button' : 'submit'} data-testid={isConnecting ? 'cancel-connect' : 'connect'}
          aria-label={actionLabel} title={actionLabel} onClick={e => {
            if (!isConnecting) {
              loginClick.current = e.detail ? { time: e.timeStamp, x: e.clientX, y: e.clientY } : null;
              return;
            }
            e.preventDefault();
            // The same target turns into Cancel. Touch browsers may report two single clicks.
            const first = loginClick.current;
            loginClick.current = null;
            if (first && e.detail && (e.detail > 1 || (e.timeStamp - first.time < 300 &&
                Math.hypot(e.clientX - first.x, e.clientY - first.y) <= 12))) return;
            onCancel();
          }}>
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
