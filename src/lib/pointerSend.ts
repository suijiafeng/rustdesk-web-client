import { SEND_PRESSURE_BYTES } from '../../shared/framing';
import type { ClientMessage } from './protocol';

type Mouse = Extract<ClientMessage, { type: 'mouse' }>;
type Socket = Pick<WebSocket, 'bufferedAmount' | 'send'>;

/** Only absolute movement is replaceable. Buttons include their own position. */
export function createPointerSender(current: () => Socket | null, onError: (error: unknown) => void) {
  let pending: { socket: Socket; move: Mouse } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pending = undefined;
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
  const drain = () => {
    timer = undefined;
    if (!pending || pending.socket !== current()) return cancel();
    if (pending.socket.bufferedAmount > SEND_PRESSURE_BYTES / 2) {
      timer = setTimeout(drain, 50);
      return;
    }
    const { socket, move } = pending;
    cancel();
    write(socket, move);
  };
  return {
    cancel,
    send(socket: Socket, message: Mouse) {
      if (pending && pending.socket !== socket) cancel();
      if (message.action === 'move' && socket.bufferedAmount > (pending ? SEND_PRESSURE_BYTES / 2 : SEND_PRESSURE_BYTES)) {
        pending = { socket, move: message };
        timer ??= setTimeout(drain, 50);
        return false;
      }
      const previous = pending;
      cancel();
      // Wheel x/y are scroll distances, so the cursor must arrive first.
      if (message.action === 'wheel' && previous && !write(socket, previous.move)) return false;
      return write(socket, message);
    },
  };
}
