import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ChevronUp } from 'lucide-react';
import { t, type Locale } from '../../../lib/i18n';

function sizeChanged(element: HTMLDivElement, start: DOMRect) {
  const { width, height } = element.getBoundingClientRect();
  return width !== start.width || height !== start.height;
}

export function DesktopScreenSaver({ locale, onWake }: { locale: Locale; onWake: () => void }) {
  const wakeRef = useRef<HTMLDivElement>(null);
  const tapped = useRef(false);
  const drag = useRef<{ id: number; x: number; y: number; offset: number; bounds: DOMRect } | null>(null);
  const [now, setNow] = useState(() => new Date());

  function settle(element: HTMLDivElement, unlock = false) {
    drag.current = null;
    element.dataset.dragging = 'false';
    element.style.transform = unlock ? 'translateY(-100%)' : '';
  }

  function unlockAfterSlide(element: HTMLDivElement) {
    const slide = element.getAnimations().find(a => a instanceof CSSTransition && a.transitionProperty === 'transform');
    // Reduced motion has no transition. A new drag cancels an in-flight slide.
    if (!slide) onWake();
    else slide.onfinish = () => onWake();
  }

  const wakeFromKeyboard = useEffectEvent(onWake);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat || event.ctrlKey || event.metaKey) return;
      const shortcut = event.key === 'Delete' && event.shiftKey && event.altKey;
      const activate = (event.key === 'Enter' || event.key === ' ') && !event.shiftKey && !event.altKey;
      if (shortcut || activate) {
        event.preventDefault();
        event.stopPropagation();
        wakeFromKeyboard();
      }
    };
    const onResize = () => {
      const element = wakeRef.current;
      if (element && drag.current && sizeChanged(element, drag.current.bounds)) settle(element);
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    wakeRef.current?.focus({ preventScroll: true });
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      window.clearInterval(timer);
    };
  }, []);

  return (
    <div
      ref={wakeRef}
      role="button"
      tabIndex={0}
      className="rd-screen-clock"
      aria-label={t(locale, 'exitScreenSaver')}
      aria-keyshortcuts="Enter Space Shift+Alt+Delete"
      data-dragging="false"
      onClick={event => {
        // A short drag can also emit a click. Keyboard and assistive clicks have no pointer count.
        if (event.detail === 0 || tapped.current) onWake();
      }}
      onPointerDown={event => {
        tapped.current = false;
        if (drag.current || !event.isPrimary || event.button !== 0) return;
        const element = event.currentTarget;
        const bounds = element.getBoundingClientRect();
        const offset = (element.parentElement?.getBoundingClientRect().top ?? 0) - bounds.top;
        element.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, offset, bounds };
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
        // A pointer release can arrive before the resize event.
        const resized = sizeChanged(event.currentTarget, start.bounds);
        const horizontal = Math.abs(start.x - event.clientX);
        tapped.current = !resized && Math.hypot(horizontal, distance) <= 8;
        const unlock = !resized && distance >= start.bounds.height / 3 && distance > horizontal;
        settle(event.currentTarget, unlock);
        if (unlock) unlockAfterSlide(event.currentTarget);
      }}
      onLostPointerCapture={event => {
        if (drag.current?.id === event.pointerId) settle(event.currentTarget);
      }}
    >
      <span className="rd-clock-time">
        <time>{now.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time>
        <span>{now.toLocaleDateString(locale, { month: 'long', day: 'numeric', weekday: 'long' })}</span>
      </span>
      <span className="rd-clock-hint" title={t(locale, 'exitScreenSaver')}>
        <ChevronUp size={24} aria-hidden="true" />
        {t(locale, 'swipeToUnlock')}
      </span>
    </div>
  );
}
