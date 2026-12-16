import { LockKeyhole } from 'lucide-react';
import { t } from '../../../lib/i18n';
import { UnlockForm, type LockScreenViewProps } from '../HomeLockScreen';
import './classicLockScreen.css';

export function ClassicLockScreen({ locale, ...actions }: LockScreenViewProps) {
  return (
    <>
      <header className="rd-mobile-topbar">
        <h1 className="mx-auto my-0 truncate text-[18px] font-semibold max-[359px]:text-base">
          {t(locale, 'appShortTitle')}
        </h1>
      </header>
      <main className="rd-classic-lock rd-mobile-scroll flex flex-col">
        <section className="rd-classic-unlock">
          <h2 id="screen-lock-title">
            <LockKeyhole size={21} strokeWidth={1.75} aria-hidden="true" />
            {t(locale, 'screenLockTitle')}
          </h2>
          <UnlockForm locale={locale} {...actions} />
        </section>
      </main>
    </>
  );
}
