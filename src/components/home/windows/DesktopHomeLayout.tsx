import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { ChevronUp, Settings, Wallpaper } from 'lucide-react';
import { t, type Locale } from '../../../lib/i18n';

export interface HomeScreenSaver {
  active: boolean;
  setActive: (active: boolean) => void;
}

interface DesktopHomeLayoutProps {
  locale: Locale;
  settingsButton: Ref<HTMLButtonElement>;
  screenSaver?: HomeScreenSaver;
  onOpenSettings: () => void;
  children: ReactNode;
}

function ScreenSaver({ locale, setActive }: { locale: Locale; setActive: HomeScreenSaver['setActive'] }) {
  const wakeRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; offset: number } | null>(null);
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Delete' && event.shiftKey && event.altKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
        setActive(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    wakeRef.current?.focus({ preventScroll: true });
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.clearInterval(timer);
    };
  }, [setActive]);

  const settle = (element: HTMLDivElement, unlock: boolean) => {
    drag.current = null;
    element.dataset.dragging = 'false';
    element.style.transform = unlock ? 'translateY(-100%)' : '';
    if (!unlock) return;
    const slide = element.getAnimations().find(a => a instanceof CSSTransition && a.transitionProperty === 'transform');
    // Reduced motion has no transition. A new drag cancels an in-flight slide.
    if (!slide) setActive(false);
    else slide.onfinish = () => setActive(false);
  };

  return (
    <div
      ref={wakeRef}
      role="region"
      tabIndex={-1}
      className="rd-desktop-wake"
      aria-label={t(locale, 'exitScreenSaver')}
      aria-keyshortcuts="Shift+Alt+Delete"
      data-dragging="false"
      onPointerDown={event => {
        if (drag.current || !event.isPrimary || event.button !== 0) return;
        const element = event.currentTarget;
        const offset = (element.parentElement?.getBoundingClientRect().top ?? 0) - element.getBoundingClientRect().top;
        element.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, offset };
        element.dataset.dragging = 'true';
        element.style.transform = `translateY(${-offset}px)`;
      }}
      onPointerMove={event => {
        const start = drag.current;
        if (start?.id !== event.pointerId) return;
        const offset = Math.max(0, start.offset + start.y - event.clientY);
        event.currentTarget.style.transform = `translateY(-${offset}px)`;
      }}
      onPointerUp={event => {
        const start = drag.current;
        if (start?.id !== event.pointerId) return;
        const distance = start.y - event.clientY;
        const threshold = event.currentTarget.getBoundingClientRect().height / 3;
        settle(event.currentTarget, distance >= threshold && distance > Math.abs(start.x - event.clientX));
      }}
      onLostPointerCapture={event => {
        if (drag.current?.id === event.pointerId) settle(event.currentTarget, false);
      }}
    >
      <span className="rd-screensaver-clock">
        <time>{now.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time>
        <span>{now.toLocaleDateString(locale, { month: 'long', day: 'numeric', weekday: 'long' })}</span>
      </span>
      <span className="rd-wake-hint" title={t(locale, 'exitScreenSaver')}>
        <ChevronUp size={24} aria-hidden="true" />
        {t(locale, 'swipeToUnlock')}
      </span>
    </div>
  );
}

export function DesktopHomeLayout({
  locale, settingsButton, screenSaver, onOpenSettings, children,
}: DesktopHomeLayoutProps) {
  if (screenSaver?.active) return <ScreenSaver locale={locale} setActive={screenSaver.setActive} />;

  return (
    <>
      {children}
      <footer className="rd-desktop-taskbar">
        <button type="button" className="rd-desktop-settings" disabled={!screenSaver}
          aria-label={t(locale, 'startScreenSaver')} title={t(locale, 'exitScreenSaver')}
          data-testid="home-screensaver"
          onClick={() => screenSaver?.setActive(true)}>
          <Wallpaper size={18} aria-hidden="true" />
        </button>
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
