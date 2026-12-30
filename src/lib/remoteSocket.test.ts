import assert from 'node:assert/strict';
import test from 'node:test';
import { RemoteSocket } from './remoteSocket.ts';

test('RemoteSocket gateway fallback fires onclose once and clears answersPing after remote close', async () => {
  const prevWs = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  const prevSecure = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
  let underlying!: FakeSocket;
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = FakeSocket.OPEN;
    binaryType = 'arraybuffer';
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    constructor() { underlying = this; }
    send() {}
    close() {
      this.readyState = FakeSocket.CLOSED;
      this.onclose?.(new CloseEvent('close', { code: 1000, wasClean: true }));
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { value: FakeSocket, configurable: true });
  Object.defineProperty(globalThis, 'isSecureContext', { value: false, configurable: true });
  try {
    const socket = new RemoteSocket('ws://gateway.example.test/ws', { webRtcMode: 'off' });
    let closes = 0;
    socket.onclose = () => { closes++; };
    socket.send(JSON.stringify({
      type: 'connect',
      mode: 'id',
      peerId: '123456',
      idServer: 'id.example.test',
    }));
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assert.equal(socket.answersPing, true);
    underlying.readyState = FakeSocket.CLOSED;
    underlying.onclose?.(new CloseEvent('close', { code: 1006, wasClean: false }));
    assert.equal(closes, 1);
    assert.equal(socket.answersPing, false);
    socket.close();
    assert.equal(closes, 1);
  } finally {
    if (prevWs) Object.defineProperty(globalThis, 'WebSocket', prevWs);
    if (prevSecure) Object.defineProperty(globalThis, 'isSecureContext', prevSecure);
  }
});
