import { useRef, type PointerEvent, type RefObject } from 'react';
import { GripHorizontal } from 'lucide-react';
import { t, type Locale } from '../lib/i18n';

export interface KeyboardPosition {
  left: number;
  top: number;
}

const arrowSteps = new Map<string, [number, number]>([
  ['ArrowLeft', [-16, 0]], ['ArrowRight', [16, 0]], ['ArrowUp', [0, -16]], ['ArrowDown', [0, 16]],
]);

export function applyKeyboardPosition(panel: HTMLElement, position: KeyboardPosition) {
  panel.style.setProperty('--softbar-left', `${position.left}px`);
  panel.style.setProperty('--softbar-top', `${position.top}px`);
}

export function KeyboardDragHandle({ locale, panelRef, positionRef }: {
  locale: Locale;
  panelRef: RefObject<HTMLDivElement | null>;
  positionRef: RefObject<KeyboardPosition | null>;
}) {
  const dragRef = useRef<{ id: number; offsetX: number; offsetY: number } | null>(null);

  const startDrag = (event: PointerEvent<HTMLButtonElement>) => {
    const panel = panelRef.current;
    if (!panel || !event.isPrimary || event.button !== 0 || dragRef.current) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // The pointer is no longer active.
      return;
    }
    dragRef.current = {
      id: event.pointerId, offsetX: panel.offsetLeft - event.clientX, offsetY: panel.offsetTop - event.clientY,
    };
  };

  const moveDrag = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    const panel = panelRef.current;
    if (!panel || drag?.id !== event.pointerId) return;
    applyKeyboardPosition(panel, { left: event.clientX + drag.offsetX, top: event.clientY + drag.offsetY });
  };

  const rememberPosition = (panel: HTMLElement) => {
    // CSS constrains the requested position to the stage. Remember where the panel actually landed.
    positionRef.current = { left: panel.offsetLeft, top: panel.offsetTop };
    applyKeyboardPosition(panel, positionRef.current);
  };

  const endDrag = (event: PointerEvent<HTMLButtonElement>) => {
    if (dragRef.current?.id !== event.pointerId) return;
    dragRef.current = null;
    const panel = panelRef.current;
    if (panel?.style.getPropertyValue('--softbar-left')) rememberPosition(panel);
    event.stopPropagation();
  };

  const label = t(locale, 'softMoveKeyboard');
  return <button type="button" className="softbar-drag-handle" data-testid="keyboard-drag-handle" data-session-toolbar-entry
    aria-label={label} title={label}
    onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag}
    onPointerCancel={endDrag} onLostPointerCapture={endDrag}
    onKeyDown={event => {
      const panel = panelRef.current;
      if (!panel) return;
      const step = arrowSteps.get(event.key);
      if (!step) return;
      event.preventDefault();
      applyKeyboardPosition(panel, { left: panel.offsetLeft + step[0], top: panel.offsetTop + step[1] });
      rememberPosition(panel);
    }}>
    <GripHorizontal size={18} aria-hidden="true" />
  </button>;
}
