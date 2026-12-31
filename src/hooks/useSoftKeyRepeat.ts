import { useLayoutEffect, useRef, type DOMAttributes } from 'react';
import { TAP_SLOP_PX } from '../lib/gestures';
import type { SoftKeyboardMode } from './useKeyboardViewport';

const REPEAT_DELAY_MS = 420;
const REPEAT_INTERVAL_MS = 75;
const repeatableKeys = new Set(['Backspace', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown']);

export function useSoftKeyRepeat(mode: SoftKeyboardMode, enabled: boolean) {
  const cancelPress = useRef<(() => void) | null>(null);
  const skipClick = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => () => cancelPress.current?.(), [mode, enabled]);

  return function bind(control: string | undefined, tap: () => void): DOMAttributes<HTMLButtonElement> {
    if (!control || !repeatableKeys.has(control)) return { onClick: tap };
    return {
      onPointerDown(event) {
        if (event.button !== 0 || !event.isPrimary) return;
        const { currentTarget: button, pointerId, clientX, clientY } = event;
        skipClick.current = null;
        if (!enabled) return;

        // Listen only for the duration of this press. Leave native strip scrolling intact.
        const listeners = new AbortController();
        const { signal } = listeners;
        const capture = { capture: true, signal };
        let repeated = false;
        let timer: number;
        const finish = (cancelled: boolean) => {
          listeners.abort();
          window.clearTimeout(timer);
          cancelPress.current = null;
          if (cancelled || repeated) skipClick.current = button;
        };
        const cancel = () => finish(true);
        cancelPress.current = cancel;

        const rect = button.getBoundingClientRect();
        // Include the extra touch area around compact function keys.
        const minX = Math.min(rect.left - 1, clientX);
        const maxX = Math.max(rect.right + 1, clientX);
        const minY = Math.min(rect.top - 3, clientY);
        const maxY = Math.max(rect.bottom + 3, clientY);
        const insideButton = (x: number, y: number) =>
          x >= minX && x <= maxX && y >= minY && y <= maxY;

        const track = (e: PointerEvent) => {
          if (e.pointerId !== pointerId) return;
          if (e.type !== 'pointermove' && e.type !== 'pointerup') return cancel();
          if (Math.hypot(e.clientX - clientX, e.clientY - clientY) > TAP_SLOP_PX ||
              !insideButton(e.clientX, e.clientY)) {
            return cancel();
          }
          if (e.type === 'pointerup') finish(false);
        };
        window.addEventListener('pointerdown', cancel, capture);
        window.addEventListener('pointermove', track, capture);
        window.addEventListener('pointerup', track, capture);
        window.addEventListener('pointercancel', track, capture);
        window.addEventListener('lostpointercapture', track, capture);
        button.addEventListener('pointerleave', track, { signal });
        window.addEventListener('blur', cancel, { signal });
        // A rotation can move the keyboard without delivering pointercancel.
        window.addEventListener('resize', cancel, { signal });
        window.screen.orientation?.addEventListener('change', cancel, { signal });
        document.addEventListener('visibilitychange', cancel, { signal });

        const repeat = () => {
          if (!button.isConnected || button.disabled || button.closest('[inert]')) return cancel();
          repeated = true;
          timer = window.setTimeout(repeat, REPEAT_INTERVAL_MS);
          tap();
        };
        timer = window.setTimeout(repeat, REPEAT_DELAY_MS);
      },
      onClick(event) {
        // Keyboard and assistive activation do not start a pointer sequence.
        if (event.detail > 0 && skipClick.current === event.currentTarget) {
          skipClick.current = null;
          return;
        }
        tap();
      },
    };
  };
}
