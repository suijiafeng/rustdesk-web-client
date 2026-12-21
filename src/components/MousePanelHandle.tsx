import { useRef, type PointerEvent, type RefObject } from 'react';
import { GripHorizontal } from 'lucide-react';
import type { MousePanelLayout } from '../hooks/useMousePanel';
import type { TouchButtonHold } from '../hooks/useTouchButtons';
import type { MousePanelPrefs } from '../lib/displayPrefs';
import { t, type Locale } from '../lib/i18n';
import type { Point } from '../lib/mapping';

interface MousePanelHandleControls {
  prefs: MousePanelPrefs;
  save: (prefs: MousePanelPrefs) => void;
  layout: MousePanelLayout | null;
  beginLayout: (action: MousePanelLayout) => boolean;
  endLayout: () => void;
  hold: TouchButtonHold | null;
  movePointer: (dx: number, dy: number) => void;
}

const steps: Record<string, Point> = {
  ArrowLeft: { x: -16, y: 0 }, ArrowRight: { x: 16, y: 0 },
  ArrowUp: { x: 0, y: -16 }, ArrowDown: { x: 0, y: 16 },
};

function translate(position: number, delta: number, space: number) {
  return space > 0 ? Math.min(1, Math.max(0, position + delta / space)) : position;
}

export function MousePanelHandle({ locale, controls, panelRef, preview }: {
  locale: Locale;
  controls: MousePanelHandleControls;
  panelRef: RefObject<HTMLElement | null>;
  preview: (point: Point) => void;
}) {
  const { prefs, save, layout, beginLayout, endLayout, hold, movePointer } = controls;
  const start = useRef<{ id: number; x: number; y: number; lastX: number; lastY: number } | null>(null);

  function position(dx: number, dy: number) {
    const panel = panelRef.current;
    const bounds = panel?.parentElement;
    if (!bounds || !panel) return prefs;
    return {
      x: translate(prefs.x, dx, bounds.clientWidth - panel.offsetWidth),
      y: translate(prefs.y, dy, bounds.clientHeight - panel.offsetHeight),
    };
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const origin = start.current;
    if (layout !== 'move' || origin?.id !== event.pointerId) return;
    if (event.type === 'pointermove' || event.type === 'pointerup') {
      const dx = event.clientX - origin.x;
      const dy = event.clientY - origin.y;
      // Use raw travel for the pointer even if the mouse body reaches a safe-area edge.
      movePointer(event.clientX - origin.lastX, event.clientY - origin.lastY);
      origin.lastX = event.clientX;
      origin.lastY = event.clientY;
      if (event.type === 'pointermove') {
        preview(position(dx, dy));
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
        start.current = {
          id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY,
        };
        preview(prefs);
      }}
      onPointerMove={move} onPointerUp={move} onPointerCancel={move} onLostPointerCapture={move}
      onKeyDown={event => {
        const step = steps[event.key];
        if (!step || !beginLayout('move')) return;
        event.preventDefault();
        movePointer(step.x, step.y);
        save({ ...prefs, ...position(step.x, step.y) });
        endLayout();
      }}>
      <GripHorizontal size={23} aria-hidden="true" />
    </button>
  );
}
