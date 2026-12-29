import { useRef, type PointerEvent, type RefObject } from 'react';
import type { MouseControls } from './MousePanel';
import { t, type Locale } from '../lib/i18n';
import type { Point } from '../lib/mapping';

const steps: Record<string, Point> = {
  ArrowLeft: { x: -16, y: 0 }, ArrowRight: { x: 16, y: 0 },
  ArrowUp: { x: 0, y: -16 }, ArrowDown: { x: 0, y: 16 },
};

function translate(position: number, delta: number, space: number) {
  return space > 0 ? Math.min(1, Math.max(0, position + delta / space)) : position;
}

export function MousePanelHandle({ locale, controls, panelRef }: {
  locale: Locale;
  controls: MouseControls;
  panelRef: RefObject<HTMLElement | null>;
}) {
  const { prefs, save, layout, beginLayout, endLayout, hold } = controls;
  const start = useRef<{ id: number; x: number; y: number } | null>(null);

  function position(dx: number, dy: number, preview = false) {
    const panel = panelRef.current;
    const bounds = panel?.parentElement;
    if (!bounds || !panel) return prefs;
    const width = bounds.clientWidth - panel.offsetWidth;
    const height = bounds.clientHeight - panel.offsetHeight;
    const x = translate(prefs.x, dx, width);
    const y = translate(prefs.y, dy, height);
    if (preview) {
      // Only applied while moving. A lost capture or blur restores the saved position.
      panel.style.setProperty('--mouse-offset', `${(x - prefs.x) * width}px ${(y - prefs.y) * height}px`);
    }
    return { x, y };
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const origin = start.current;
    if (layout !== 'move' || origin?.id !== event.pointerId) return;
    if (event.type === 'pointermove' || event.type === 'pointerup') {
      const dx = event.clientX - origin.x;
      const dy = event.clientY - origin.y;
      if (event.type === 'pointermove') {
        position(dx, dy, true);
        return;
      }
      if (dx || dy) save({ ...prefs, ...position(dx, dy) });
    }
    start.current = null;
    endLayout();
  }

  const label = t(locale, 'moveMousePanel');
  return (
    <button type="button" className="mouse-panel-grip" data-testid="mouse-panel-handle"
      aria-label={label} title={label} disabled={Boolean(hold) || layout === 'settings'}
      onPointerDown={event => {
        if (event.button !== 0 || !beginLayout('move')) return;
        event.preventDefault();
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          endLayout();
          return;
        }
        start.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        panelRef.current?.style.removeProperty('--mouse-offset');
      }}
      onPointerMove={move} onPointerUp={move} onPointerCancel={move} onLostPointerCapture={move}
      onKeyDown={event => {
        const step = steps[event.key];
        if (!step || !beginLayout('move')) return;
        event.preventDefault();
        save({ ...prefs, ...position(step.x, step.y) });
        endLayout();
      }}>
      <svg width="32" height="12" viewBox="0 0 32 12" fill="none" aria-hidden="true">
        <path d="M3 3C9 10.5 23 10.5 29 3" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
      </svg>
    </button>
  );
}
