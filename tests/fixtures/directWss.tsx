import { createRoot } from 'react-dom/client';
import { ConnTypeValues, decodeMessage, decodeRendezvous, encodeMessage, encodeRendezvous } from '../../shared/protos';
import App from '../../src/App';
import '../../src/index.css';
import { persistSavedDevices, upsertRecentDevice } from '../../src/lib/devices';
import { readLog } from '../../src/lib/errorLog';

const sockets: Socket[] = [];
const base = 'wss://rd.example.test/ws/';
const device = { mode: 'id' as const, peerId: '123456789', idServer: 'localhost', hostname: 'Fixture', platform: 'Linux' };
class Socket {
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  onopen?: () => void;
  onmessage?: (event: MessageEvent) => void;
  onclose?: () => void;
  uuid?: string;
  connType?: number;
  fileLogin?: boolean;
  upload?: string;
  constructor(readonly url: string) {
    sockets.push(this);
    queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
  }
  close() { this.readyState = 3; this.onclose?.(); }
  emit(bytes: Uint8Array) {
    queueMicrotask(() => this.onmessage?.(new MessageEvent('message', { data: new Uint8Array(bytes).buffer })));
  }
  send(bytes: Uint8Array) {
    if (!this.uuid) {
      const request = decodeRendezvous(bytes).request_relay;
      if (!request?.uuid || request.id !== device.peerId) throw new Error('Invalid relay request');
      this.uuid = request.uuid;
      this.connType = request.conn_type ?? ConnTypeValues.DEFAULT_CONN;
      if (this.url === base + 'id') this.emit(encodeRendezvous({ relay_response: { uuid: this.uuid } }));
      else this.emit(encodeMessage({ hash: { salt: 's', challenge: 'c' } }));
      return;
    }
    const message = decodeMessage(bytes);
    if (message.login_request) {
      this.fileLogin = !!message.login_request.file_transfer;
      this.emit(encodeMessage({ login_response: { peer_info: { hostname: 'Fixture', platform: 'Linux', version: '1.5.3' } } }));
    }
    if (this.fileLogin && (message.login_request || message.file_action?.read_dir)) {
      this.emit(encodeMessage({ file_response: { dir: { id: 0, path: '/home/test', entries: [] } } }));
    }
    if (message.file_action?.receive) this.upload = message.file_action.receive.path;
  }
}

function checkSession(index: number, file: boolean) {
  const [id, relay] = sockets.slice(index * 2);
  const type = file ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN;
  if (sockets.length !== index * 2 + 2 || id.url !== base + 'id' || relay.url !== base + 'relay' ||
      id.connType !== type || relay.connType !== type || id.uuid !== relay.uuid || relay.fileLogin !== file ||
      id.readyState !== 3 || relay.readyState !== Socket.OPEN) {
    throw new Error('Unexpected WSS session ' + index + ' ' + JSON.stringify(sockets));
  }
  return relay;
}

async function until<T>(get: () => T | null | undefined | false, reason: string): Promise<T> {
  for (let i = 0; i < 150; i++) {
    const value = get();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(reason + ' — ' + sockets.map(s => s.url).join(', '));
}
const byId = (id: string) => document.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]');
const click = async (id: string) => (await until(() => byId(id), id)).click();
async function checkFiles(index: number) {
  await until(() => byId('file-transfer-upload')?.disabled === false, 'File session unavailable');
  const files = checkSession(index, true);
  await click('file-transfer-close');
  await until(() => files.readyState === 3, 'File session did not close');
}

async function run() {
  Object.defineProperty(window, 'WebSocket', { value: Socket });
  const originalFetch = window.fetch;
  const api: string[] = [];
  window.fetch = (url, init) => {
    const path = new URL(url instanceof Request ? url.url : url, location.href).pathname;
    if (!path.startsWith('/api/')) return originalFetch(url, init);
    api.push(path);
    return Promise.resolve(new Response(null, { status: 404 }));
  };
  localStorage.setItem('rd_web_prefs', JSON.stringify({
    peerId: device.peerId, idServer: device.idServer, directWssUrl: 'https://rd.example.test', webRtcOptIn: false,
  }));
  persistSavedDevices(upsertRecentDevice([], device, Date.now()));
  createRoot(document.body.appendChild(document.createElement('div'))).render(<App />);
  await click('device-menu-btn');
  await click('device-menu-files');
  await click('password-confirm-connect');
  await checkFiles(0);

  await click('connect');
  await click('password-confirm-connect');
  await click('session-handle');
  const desktop = checkSession(1, false);
  await click('toolbar-open-menu');
  await click('menu-files');
  await checkFiles(2);

  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(['test'], 'drop.txt'));
  byId('canvas')!.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  await until(() => sockets[7]?.upload === '/home/test/drop.txt', 'Drop did not start an independent upload');
  checkSession(3, true);
  if (desktop.readyState !== Socket.OPEN || desktop.upload) throw new Error('File transfer interfered with desktop');
  if (!api.includes('/api/health') || api.includes('/api/webrtc/ice')) throw new Error('Unexpected API calls ' + api);
  const { entries } = await readLog();
  if (entries.some(e => e.event === 'gatewayWebRtcFailed' || e.event === 'logIce')) throw new Error('Unexpected gateway warning');
}

const result = { status: 'running', message: '' };
Object.assign(window, { directWssResult: result });
run().then(() => { result.status = 'passed'; }, error => { result.status = 'failed'; result.message = String(error); });
