import { useCallback, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { consumeTouchScroll, initialPanelDrag, LONG_PRESS_MS, TAP_SLOP_PX } from '../lib/gestures';
import type { Point } from '../lib/mapping';
import type { useTouchButtons } from './useTouchButtons';

type Action = 'left' | 'right' | 'wheel' | 'lock';
type ButtonEvent = PointerEvent<HTMLButtonElement>;
export type MousePanelLayout = 'move' | 'opening' | 'settings';

interface Contact {
  id: number;
  action: Action;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  lastTime: number;
  remainder: number;
  scrolled: boolean;
  moved: boolean;
  lockTimer?: number;
}

// A second finger on the panel may not generate a browser click. Commit via
// captured pointer events, reserving click(detail=0) for keyboard/assistive input.
export function useMousePanel(
  buttons: ReturnType<typeof useTouchButtons>,
  cursorPoint: () => Point,
  claimInput: (local: boolean) => boolean,
  moveHeldCursor: (dx: number, dy: number, elapsedMs: number) => void,
  onLeftTap: (point: Point) => void,
) {
  const contact = useRef<Contact | null>(null);
  const { drag, press, lockPress, release, wheel, hold } = buttons;
  // Native touch listeners need the current owner before React's next render.
  const layoutRef = useRef<MousePanelLayout | null>(null);
  const [layout, setLayout] = useState<MousePanelLayout | null>(null);

  function beginLayout(action: MousePanelLayout) {
    if (layoutRef.current || contact.current || drag.current || !claimInput(true)) return false;
    layoutRef.current = action;
    setLayout(action);
    return true;
  }

  const endLayout = useCallback(() => {
    layoutRef.current = null;
    setLayout(null);
  }, []);

  const clearContact = useCallback(() => {
    window.clearTimeout(contact.current?.lockTimer);
    contact.current = null;
  }, []);

  function claim(action: Action) {
    if (contact.current || layoutRef.current) return false;
    if (action === 'lock' && drag.current?.owner === 'lock') return true;
    return !drag.current && claimInput(false);
  }

  function activate(action: Action) {
    switch (action) {
      case 'left': press('left', cursorPoint()); break;
      case 'right': press('right', cursorPoint()); break;
      case 'wheel': press('middle', cursorPoint()); break;
      case 'lock':
        if (drag.current?.owner === 'lock') release('lock', undefined, true);
        else press('left', cursorPoint(), 'lock');
        break;
    }
  }

  function move(event: ButtonEvent) {
    const current = contact.current;
    if (!current || current.id !== event.pointerId) return;
    const { clientX, clientY, timeStamp } = event;
    if (current.action === 'left') {
      const elapsedMs = timeStamp - current.lastTime;
      // Once dragging or holding still, follow even a one-pixel reversal.
      const { dx, dy } = !current.moved && elapsedMs < LONG_PRESS_MS
        ? initialPanelDrag(clientX - current.startX, clientY - current.startY)
        : { dx: clientX - current.lastX, dy: clientY - current.lastY };
      current.lastX = clientX;
      current.lastY = clientY;
      if (!dx && !dy) return;
      current.moved = true;
      current.lastTime = timeStamp;
      moveHeldCursor(dx, dy, elapsedMs);
      return;
    }
    if (Math.hypot(clientX - current.startX, clientY - current.startY) > TAP_SLOP_PX) current.moved = true;
    if (current.action !== 'wheel') return;
    const { ticks, remainder } = consumeTouchScroll(current.remainder + clientY - current.lastY);
    current.lastY = clientY;
    current.remainder = remainder;
    if (ticks) {
      current.scrolled = true;
      wheel(ticks, cursorPoint());
    } else if (event.type === 'pointerup' && !current.scrolled &&
        Math.abs(remainder) > TAP_SLOP_PX && Math.abs(remainder) > Math.abs(clientX - current.startX)) {
      // A short vertical swipe still rolls one notch. Never round up an already scrolling gesture.
      wheel(Math.sign(remainder), cursorPoint());
    }
  }

  function end(event: ButtonEvent) {
    const current = contact.current;
    if (!current || current.id !== event.pointerId) return;
    const commit = event.type === 'pointerup';
    if (commit) move(event);
    clearContact();
    if (current.action === 'left') {
      if (drag.current?.owner === 'lock') {
        if (!commit) release('lock');
        return;
      }
      const tap = commit && !current.moved && event.timeStamp - current.lastTime < LONG_PRESS_MS &&
        drag.current?.owner === 'press' && drag.current.button === 'left';
      const point = cursorPoint();
      release('press', point, commit);
      if (tap) onLeftTap(point);
    } else if (commit && !current.moved) activate(current.action);
  }

  function bind(action: Action) {
    return {
      onPointerDown(event: ButtonEvent) {
        if (event.button !== 0 || !claim(action)) return;
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Never send a down if we can't track its release.
          return;
        }
        event.preventDefault();
        contact.current = {
          id: event.pointerId, action, startX: event.clientX, startY: event.clientY,
          lastX: event.clientX, lastY: event.clientY, lastTime: event.timeStamp,
          remainder: 0, scrolled: false, moved: false,
        };
        if (action === 'left') {
          press('left', cursorPoint(), 'press');
          const current = contact.current;
          current.lockTimer = window.setTimeout(() => {
            if (contact.current === current && !current.moved) lockPress();
          }, LONG_PRESS_MS);
        }
      },
      onPointerMove: move,
      onPointerUp: end,
      onLostPointerCapture: end,
      onPointerCancel: end,
      onClick(event: MouseEvent<HTMLButtonElement>) {
        if (event.detail === 0 && claim(action)) activate(action);
      },
    };
  }

  return { contact, clearContact, hold, bind, layoutRef, layout, beginLayout, endLayout };
}
