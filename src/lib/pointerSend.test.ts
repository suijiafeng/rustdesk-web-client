import assert from 'node:assert/strict';
import test from 'node:test';
import { createPointerSender } from './pointerSend';

test('a slow WebSocket keeps one position, orders wheel events and never replays across resets', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: string[] = [];
  const socket = {
    bufferedAmount: 1024 * 1024,
    send: (data: string) => {
      const { action, x } = JSON.parse(data);
      sent.push(action + x);
    },
  };
  let current: typeof socket | null = socket;
  const sender = createPointerSender(() => current, error => { throw error; });
  const push = (x: number, action: 'move' | 'wheel' | 'up' | 'down' = 'move') =>
    sender.send(socket, { type: 'mouse', action, x, y: 1 });
  for (let i = 0; i < 24; i++) push(i);
  t.mock.timers.tick(200);
  assert.deepEqual(sent, []);
  socket.bufferedAmount = 0;
  t.mock.timers.tick(50);
  assert.deepEqual(sent, ['move23']);
  socket.bufferedAmount = 1024 * 1024;
  push(24);
  push(0, 'wheel');
  push(25);
  push(26, 'down');
  push(27);
  push(28, 'up');
  push(29);
  sender.cancel();
  push(30);
  current = { ...socket };
  socket.bufferedAmount = 0;
  t.mock.timers.tick(50);
  assert.deepEqual(sent, ['move23', 'move24', 'wheel0', 'down26', 'up28']);
});
