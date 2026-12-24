import type { ReactNode, Ref } from 'react';
import { Lock, Settings } from 'lucide-react';
import { t, type Locale } from '../../../lib/i18n';

interface DesktopHomeLayoutProps {
  locale: Locale;
  settingsButton: Ref<HTMLButtonElement>;
  onLockScreen?: () => void;
  onOpenSettings: () => void;
  children: ReactNode;
}

export function DesktopHomeLayout({
  locale, settingsButton, onLockScreen, onOpenSettings, children,
}: DesktopHomeLayoutProps) {
  return (
    <>
      {children}
      <footer className="rd-desktop-taskbar">
        {onLockScreen && (
          <button
            type="button"
            className="rd-desktop-settings"
            data-testid="screen-lock-now"
            aria-label={t(locale, 'vaultLockAction')}
            title={t(locale, 'vaultLockAction')}
            onClick={onLockScreen}
          >
            <Lock size={17} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className="rd-desktop-settings"
          ref={settingsButton}
          data-testid="mobile-open-settings"
          aria-label={t(locale, 'tabSettings')}
          onClick={onOpenSettings}
        >
          <Settings size={18} aria-hidden="true" />
        </button>
      </footer>
    </>
  );
}
