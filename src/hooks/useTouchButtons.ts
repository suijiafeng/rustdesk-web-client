import { useCallback, useRef, useState, type RefObject } from 'react';
import { applyMouseButtonSwap, applyWheelDirection, type DisplayPrefs } from '../lib/displayPrefs';
import { MAX_WHEEL_TICKS_PER_EVENT } from '../lib/gestures';
import type { Point } from '../lib/mapping';
import type { ClientMessage } from '../lib/protocol';

type Button = 'left' | 'right' | 'middle';
export type TouchButtonHold = 'press' | 'lock';
type Drag = { owner: TouchButtonHold | 'gesture'; button: Button };
export type TouchFeedback = { id: number; point: Point; button: Button };

export function isPanelDrag(drag: Drag | null): boolean {
  return drag?.owner === 'press' || drag?.owner === 'lock';
}

interface Options {
  send: (message: ClientMessage) => void;
  displayPrefsRef: RefObject<DisplayPrefs>;
  remoteInputRef: RefObject<boolean>;
  lastInputPointRef: RefObject<Point | null>;
  cursorPoint: () => Point;
  cancelQueuedMove: () => void;
  flushMove: () => void;
}

// Only the owner that sent a down may release it. Remember the mapped button
// across preference changes and keep a panel hold across separate stage swipes.
export function useTouchButtons({
  send, displayPrefsRef, remoteInputRef, lastInputPointRef, cursorPoint, cancelQueuedMove, flushMove,
}: Options) {
  const pending = useRef<{ button: Button; point: Point; timer: number } | null>(null);
  const drag = useRef<Drag | null>(null);
  const [hold, setHold] = useState<TouchButtonHold | null>(null);
  const feedbackId = useRef(0);
  const [feedback, setFeedback] = useState<TouchFeedback | null>(null);

  const finishClick = useCallback(() => {
    const click = pending.current;
    if (!click) return;
    pending.current = null;
    window.clearTimeout(click.timer);
    send({ type: 'mouse', action: 'up', button: click.button, ...click.point });
  }, [send]);

  function press(raw: Button, point: Point, owner?: Drag['owner']) {
    if (!remoteInputRef.current || displayPrefsRef.current.viewOnly || drag.current) return;
    finishClick();
    cancelQueuedMove();
    const button = applyMouseButtonSwap(raw, displayPrefsRef.current.swapMouseButtons);
    if (button === 'left') lastInputPointRef.current = point;
    send({ type: 'mouse', action: 'move', ...point });
    send({ type: 'mouse', action: 'down', button, ...point });
    if (displayPrefsRef.current.touchFeedback && owner !== 'gesture') {
      setFeedback({ id: ++feedbackId.current, point, button });
    }
    if (owner) {
      drag.current = { owner, button };
      if (owner !== 'gesture') setHold(owner);
    } else {
      pending.current = { button, point, timer: window.setTimeout(finishClick, 40) };
    }
  }

  // Transfer ownership of the existing down without sending a second press.
  function lockPress() {
    if (drag.current?.owner !== 'press') return;
    drag.current.owner = 'lock';
    setHold('lock');
  }

  const release = useCallback((owner?: Drag['owner'], point = cursorPoint(), completed = false) => {
    const current = drag.current;
    if (!current || (owner && owner !== current.owner)) return;
    drag.current = null;
    if (current.owner !== 'gesture') setHold(null);
    flushMove();
    // A cancelled drag can report a stale position. Keep its press point in that case.
    if (completed && current.button === 'left') lastInputPointRef.current = point;
    send({ type: 'mouse', action: 'up', button: current.button, ...point });
  }, [cursorPoint, flushMove, lastInputPointRef, send]);

  function wheel(ticks: number, point: Point) {
    if (!ticks || !remoteInputRef.current || displayPrefsRef.current.viewOnly || drag.current) return;
    finishClick();
    const clamped = Math.max(-MAX_WHEEL_TICKS_PER_EVENT, Math.min(MAX_WHEEL_TICKS_PER_EVENT, ticks));
    const y = applyWheelDirection(clamped, displayPrefsRef.current.reverseMouseWheel);
    cancelQueuedMove();
    send({ type: 'mouse', action: 'move', ...point });
    send({ type: 'mouse', action: 'wheel', x: 0, y });
  }

  return { press, lockPress, release, finishClick, wheel, hold, drag, feedback, setFeedback };
}
