import { SEND_PRESSURE_BYTES } from '../../shared/transportLimits';
import { MAX_WHEEL_TICKS_PER_EVENT } from './gestures';
import type { ClientMessage } from './protocol';

type Mouse = Extract<ClientMessage, { type: 'mouse' }>;
type Socket = Pick<WebSocket, 'bufferedAmount' | 'send'>;
type Pending = { socket: Socket; move: Mouse; wheel?: Mouse };

const samePoint = (a: Mouse, b: Mouse) => a.x === b.x && a.y === b.y;
const canCombine = (a: Mouse, b: Mouse) =>
  Math.sign(a.x) === Math.sign(b.x) && Math.sign(a.y) === Math.sign(b.y) &&
  Math.max(Math.abs(a.x + b.x), Math.abs(a.y + b.y)) <= MAX_WHEEL_TICKS_PER_EVENT;

/** Under pressure, retain one absolute position and at most one wheel packet. */
export function createPointerSender(current: () => Socket | null, onError: (error: unknown) => void) {
  let pending: Pending | undefined;
  let lastWheel: { socket: Socket; move: Mouse; at: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  };
  const cancel = () => {
    clear();
    lastWheel = undefined;
  };
  const write = (socket: Socket, message: Mouse) => {
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch (error) {
      onError(error);
      return false;
    }
  };
  const flush = () => {
    if (!pending) return true;
    const { socket, move, wheel } = pending;
    clear();
    if (socket !== current()) {
      lastWheel = undefined;
      return false;
    }
    // Wheel x/y are tick counts. Position the remote cursor at the start
    // of each burst and again if it moves or another input intervenes.
    const now = performance.now();
    const positioned = wheel && lastWheel?.socket === socket &&
      now - lastWheel.at < 180 && samePoint(lastWheel.move, move);
    lastWheel = undefined;
    if (!positioned && !write(socket, move)) return false;
    if (wheel) {
      if (!write(socket, wheel)) return false;
      lastWheel = { socket, move, at: now };
    }
    return true;
  };
  const drain = () => {
    timer = undefined;
    if (!pending || pending.socket !== current()) return cancel();
    if (!pending.wheel && pending.socket.bufferedAmount > SEND_PRESSURE_BYTES / 2) {
      timer = setTimeout(drain, 50);
      return;
    }
    flush();
  };
  const flushWheel = () => {
    if (pending?.wheel) flush();
    lastWheel = undefined;
  };
  return {
    cancel,
    flushWheel,
    send(socket: Socket, message: Mouse) {
      if (pending && pending.socket !== socket) cancel();
      const pressure = socket.bufferedAmount > (pending ? SEND_PRESSURE_BYTES / 2 : SEND_PRESSURE_BYTES);
      if (message.action === 'move' && pressure) {
        if (pending?.wheel) {
          if (samePoint(pending.move, message)) return false;
          flush();
        }
        pending = { socket, move: message };
        timer ??= setTimeout(drain, 50);
        return false;
      }
      if (message.action === 'wheel' && pending) {
        const { move, wheel } = pending;
        if (wheel && canCombine(wheel, message)) {
          pending.wheel = { ...wheel, x: wheel.x + message.x, y: wheel.y + message.y };
        } else {
          if (wheel && !flush()) return false;
          pending = { socket, move, wheel: message };
          timer ??= setTimeout(drain, 50);
        }
        return pressure || flush();
      }
      // Buttons include their own position. Even on a failed wheel write,
      // an up event must always get its own send attempt.
      if (pending?.wheel) flush();
      cancel();
      return write(socket, message);
    },
  };
}
