import type { ClientMessage } from './protocol';

const REPEAT_MS = 250;
const SETTLE_MS = 750;

/** Observe only mouse events forwarded to the host. Local pan and zoom never enter this path. */
export function createVideoMotion(immediateDrag = false) {
  let drag: { x: number; y: number; lastMove: number } | undefined;
  let lastWheel = -Infinity;
  let activeUntil = -Infinity;
  return {
    record({ action, button, x, y }: Extract<ClientMessage, { type: 'mouse' }>, now: number) {
      if (action === 'wheel' && (x || y)) {
        if (now - lastWheel <= REPEAT_MS) activeUntil = now + SETTLE_MS;
        lastWheel = now;
      } else if (action === 'down' && button === 'left') {
        drag = { x, y, lastMove: -Infinity };
      } else if (action === 'up' && button === 'left') {
        drag = undefined;
      } else if (action === 'move' && drag && (x !== drag.x || y !== drag.y)) {
        const started = now >= activeUntil;
        if (immediateDrag || now - drag.lastMove <= REPEAT_MS) activeUntil = now + SETTLE_MS;
        drag.x = x;
        drag.y = y;
        drag.lastMove = now;
        return immediateDrag && started;
      }
      return false;
    },
    active: (now: number) => now < activeUntil,
  };
}
