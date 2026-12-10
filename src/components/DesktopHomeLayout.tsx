import { useEffect, useRef, useState, type ReactNode } from 'react';
import { LockKeyhole, Settings } from 'lucide-react';
import { t, type Locale } from '../lib/i18n';

interface DesktopHomeLayoutProps {
  locale: Locale;
  canSleep: boolean;
  onFocusConnection: () => void;
  onOpenSettings: () => void;
  children: ReactNode;
}

export function DesktopHomeLayout({
  locale, canSleep, onFocusConnection, onOpenSettings, children,
}: DesktopHomeLayoutProps) {
  const [asleep, setAsleep] = useState(false);
  const wakeRef = useRef<HTMLButtonElement>(null);
  const focusAfterWake = useRef(false);

  const [now, setNow] = useState(() => new Date());
  const wake = () => {
    focusAfterWake.current = true;
    setAsleep(false);
  };

  useEffect(() => {
    if (!asleep) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      wake();
    };
    window.addEventListener('keydown', onKey, true);
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.clearInterval(timer);
    };
  }, [asleep]);

  useEffect(() => {
    if (asleep) {
      wakeRef.current?.focus({ preventScroll: true });
    } else if (focusAfterWake.current) {
      focusAfterWake.current = false;
      onFocusConnection();
    }
  }, [asleep, onFocusConnection]);

  if (asleep) {
    return (
      <button
        ref={wakeRef}
        type="button"
        className="rd-desktop-wake"
        aria-label={t(locale, 'wakeHome')}
        onClick={wake}
      >
        <time className="rd-lock-time">{now.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time>
        <span>{now.toLocaleDateString(locale, { month: 'long', day: 'numeric', weekday: 'long' })}</span>
        <span className="rd-wake-hint">{t(locale, 'wakeHome')}</span>
      </button>
    );
  }

  return (
    <>
      {children}
      <footer className="rd-desktop-taskbar">
        <button type="button" className="rd-desktop-settings" disabled={!canSleep}
          aria-label={t(locale, 'lockHome')} title={t(locale, 'lockHome')} data-testid="lock-home"
          onClick={() => { setNow(new Date()); setAsleep(true); }}>
          <LockKeyhole size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="rd-desktop-settings"
          data-testid="mobile-open-settings"
          aria-label={t(locale, 'openSettings')}
          title={t(locale, 'tabSettings')}
          onClick={onOpenSettings}
        >
          <Settings size={18} aria-hidden="true" />
          <span>{t(locale, 'tabSettings')}</span>
        </button>
      </footer>
    </>
  );
}
