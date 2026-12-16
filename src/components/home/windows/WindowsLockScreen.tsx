import { useState } from 'react';
import { ArrowRight, Loader2, LockKeyhole } from 'lucide-react';
import { t } from '../../../lib/i18n';
import { UnlockForm, type LockScreenViewProps } from '../HomeLockScreen';
import { WindowsScreenSaver } from './WindowsScreenSaver';
import './windowsLockScreen.css';

export function WindowsLockScreen({ locale, ...actions }: LockScreenViewProps) {
  const [showClock, setShowClock] = useState(true);

  if (showClock) return <WindowsScreenSaver locale={locale} onWake={() => setShowClock(false)} />;

  return (
    <main className="rd-mobile-scroll rd-mobile-home-body">
      <section className="rd-hero-container">
        <div className="rd-desktop-login-avatar" aria-hidden="true">
          <LockKeyhole size={34} strokeWidth={1.5} />
        </div>
        <div className="rd-connection-heading">
          <h1 className="m-0" id="screen-lock-title">{t(locale, 'screenLockTitle')}</h1>
        </div>
        <UnlockForm
          locale={locale}
          {...actions}
          onBack={() => setShowClock(true)}
          renderSubmit={busy => busy
            ? <Loader2 size={20} className="motion-safe:animate-spin" aria-hidden="true" />
            : <ArrowRight size={20} aria-hidden="true" />}
        />
      </section>
    </main>
  );
}
