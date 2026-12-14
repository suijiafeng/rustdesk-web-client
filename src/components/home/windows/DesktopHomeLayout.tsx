import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { ChevronUp, Settings, Wallpaper } from 'lucide-react';
import { t, type Locale } from '../../../lib/i18n';

interface DesktopHomeLayoutProps {
  locale: Locale;
  settingsButton: Ref<HTMLButtonElement>;
  canSleep: boolean;
  onOpenSettings: () => void;
  children: ReactNode;
}

export function DesktopHomeLayout({
  locale, settingsButton, canSleep, onOpenSettings, children,
}: DesktopHomeLayoutProps) {
  const [asleep, setAsleep] = useState(false);
  const wakeRef = useRef<HTMLDivElement>(null);

  const [drag, setDrag] = useState<{ id: number; x: number; y: number } | null>(null);
  const [offset, setOffset] = useState(0);
  const [leaving, setLeaving] = useState(false);
  const resetDrag = () => {
    setDrag(null);
    setOffset(0);
  };

  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => {
      setAsleep(false);
      setLeaving(false);
    }, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 240);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    if (!asleep) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Delete' && event.shiftKey && event.altKey && !event.ctrlKey && !event.metaKey) {
        resetDrag();
        setAsleep(false);
        setLeaving(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.clearInterval(timer);
    };
  }, [asleep]);

  useEffect(() => {
    if (asleep) wakeRef.current?.focus({ preventScroll: true });
  }, [asleep]);

  if (asleep) {
    return (
      <div
        ref={wakeRef}
        role="region"
        tabIndex={-1}
        className="rd-desktop-wake"
        aria-label={t(locale, 'exitScreenSaver')}
        aria-keyshortcuts="Shift+Alt+Delete"
        data-dragging={drag !== null}
        style={{ transform: leaving ? 'translateY(-100%)' : `translateY(-${offset}px)` }}
        onPointerDown={(event) => {
          if (leaving || drag || !event.isPrimary || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          setDrag({ id: event.pointerId, x: event.clientX, y: event.clientY });
        }}
        onPointerMove={(event) => {
          const start = drag;
          if (start?.id !== event.pointerId) return;
          setOffset(Math.max(0, start.y - event.clientY));
        }}
        onPointerUp={(event) => {
          const start = drag;
          if (start?.id !== event.pointerId) return;
          const distance = start.y - event.clientY;
          resetDrag();
          if (distance >= 100 && distance > Math.abs(start.x - event.clientX)) setLeaving(true);
        }}
        onLostPointerCapture={(event) => {
          if (drag?.id === event.pointerId) resetDrag();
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

  return (
    <>
      {children}
      <footer className="rd-desktop-taskbar">
        <button type="button" className="rd-desktop-settings" disabled={!canSleep}
          aria-label={t(locale, 'startScreenSaver')} title={t(locale, 'exitScreenSaver')}
          data-testid="home-screensaver"
          onClick={() => { setNow(new Date()); setAsleep(true); }}>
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
