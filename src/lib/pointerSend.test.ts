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

test('congested wheel bursts preserve ticks and order across moves, reversals and keyboard input', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: string[] = [];
  const socket = {
    bufferedAmount: 1024 * 1024,
    send(data: string) {
      const { action, x, y } = JSON.parse(data);
      sent.push(action + (action === 'wheel' ? y : x));
    },
  };
  let current: typeof socket | null = socket;
  const sender = createPointerSender(() => current, error => { throw error; });
  const scroll = (x: number, y: number) => {
    sender.send(socket, { type: 'mouse', action: 'move', x, y: 2 });
    sender.send(socket, { type: 'mouse', action: 'wheel', x: 0, y });
  };
  for (let i = 0; i < 24; i++) scroll(42, -1);
  t.mock.timers.tick(50);
  assert.deepEqual(sent, ['move42', ...Array(4).fill('wheel-6')]);
  sent.length = 0;
  scroll(55, 3);
  scroll(55, -1);
  sender.flushBeforeKeyboard();
  sent.push('key');
  scroll(55, -2);
  sender.send(socket, { type: 'mouse', action: 'up', x: 88, y: 1, button: 'left' });
  assert.deepEqual(sent, ['move55', 'wheel3', 'wheel-1', 'key', 'move55', 'wheel-2', 'up88']);
  sent.length = 0;
  scroll(1, 1);
  sender.cancel();
  scroll(2, 1);
  current = null;
  t.mock.timers.tick(100);
  assert.deepEqual(sent, []);
  current = socket;
  socket.bufferedAmount = 0;
  scroll(1, 1);
  assert.deepEqual(sent, ['move1', 'wheel1']);
});

test('keyboard input flushes the latest congested move exactly once and never across sockets', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: string[] = [];
  const socket = { bufferedAmount: 1024 * 1024, send: (data: string) => sent.push('move' + JSON.parse(data).x) };
  let current = socket;
  const sender = createPointerSender(() => current, error => { throw error; });
  const move = (x: number) => sender.send(socket, { type: 'mouse', action: 'move', x, y: 1 });
  move(1);
  move(2);
  sender.flushBeforeKeyboard();
  sent.push('key');
  move(3);
  sender.flushBeforeKeyboard();
  sent.push('text');
  move(4);
  current = { ...socket };
  sender.flushBeforeKeyboard();
  socket.bufferedAmount = 0;
  t.mock.timers.tick(100);
  assert.deepEqual(sent, ['move2', 'key', 'move3', 'text']);
});
