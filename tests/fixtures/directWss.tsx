import { createRoot } from 'react-dom/client';
import { ConnTypeValues, decodeMessage, decodeRendezvous, encodeMessage, encodeRendezvous } from '../../shared/protos';
import App from '../../src/App';
import '../../src/index.css';
import { upsertRecentDevice } from '../../src/lib/devices';
import { setServerWss } from '../../src/lib/directWss/profiles';
import { defaultVault, EMPTY_VAULT_PROFILE } from '../../src/lib/vault';
import { readLog } from '../../src/lib/errorLog';
import { desktopFrame } from './desktopFrame.mjs';

let nextUuid = 0;
const sockets: Socket[] = [];
const webRtcOptIn = (window as Window & { testWebRtcFallback?: boolean }).testWebRtcFallback === true;
const base = 'wss://rd.example.test/ws/';
const fileRelay = 'files.example.test';
const device = { mode: 'id' as const, peerId: '123456789', idServer: 'localhost', hostname: 'Fixture', platform: 'Linux' };
class Socket {
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  onopen?: () => void;
  onmessage?: (event: MessageEvent) => void;
  onclose?: () => void;
  onerror?: () => void;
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
      const incoming = decodeRendezvous(bytes);
      const punch = incoming.punch_hole_request;
      if (this.url === base + 'id' && punch) {
        if (!punch.force_relay || punch.id !== device.peerId) throw new Error('Invalid punch hole request');
        this.connType = punch.conn_type ?? ConnTypeValues.DEFAULT_CONN;
        if (this.connType === ConnTypeValues.FILE_TRANSFER) {
          this.emit(encodeRendezvous({ punch_hole_response: { relay_server: fileRelay } }));
        } else {
          this.uuid = `fixture-relay-${++nextUuid}`;
          this.emit(encodeRendezvous({ relay_response: { uuid: this.uuid } }));
        }
      } else {
        const request = incoming.request_relay;
        if (!request?.uuid || request.id !== device.peerId) throw new Error('Invalid relay request');
        this.uuid = request.uuid;
        this.connType = request.conn_type ?? ConnTypeValues.DEFAULT_CONN;
        if (this.url === base + 'id') {
          if (request.relay_server !== fileRelay || request.secure) throw new Error('Invalid file relay request');
          this.emit(encodeRendezvous({ relay_response: {} }));
        } else {
          this.emit(encodeMessage({ hash: { salt: 's', challenge: 'c' } }));
        }
      }
      return;
    }
    const message = decodeMessage(bytes);
    if (message.login_request) {
      this.fileLogin = !!message.login_request.file_transfer;
      this.emit(encodeMessage({ login_response: { peer_info: { hostname: 'Fixture', platform: 'Linux', version: '1.5.3' } } }));
      if (!this.fileLogin) {
        this.emit(encodeMessage({ video_frame: { vp8s: { frames: [{ key: true, data: new Uint8Array(desktopFrame(), 32) }] } } }));
      }
    }
    if (this.fileLogin && (message.login_request || message.file_action?.read_dir)) {
      this.emit(encodeMessage({ file_response: { dir: { id: 0, path: '/home/test', entries: [] } } }));
    }
    if (message.file_action?.receive) this.upload = message.file_action.receive.path;
  }
}

let nextSocket = 0;
function checkSession(file: boolean, afterFallback = false) {
  if (afterFallback) {
    const signal = sockets[nextSocket++];
    if (signal?.url !== base + 'id' || signal.readyState !== 3 || signal.uuid) throw new Error('Missing closed WebRTC signal');
  }
  const type = file ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN;
  if (file) {
    const punch = sockets[nextSocket++];
    if (punch?.url !== base + 'id' || punch.readyState !== 3 || punch.connType !== type || punch.uuid) {
      throw new Error('Missing file transfer PunchHoleRequest');
    }
  }
  const [id, relay] = sockets.slice(nextSocket);
  nextSocket += 2;
  if (sockets.length !== nextSocket || id.url !== base + 'id' || relay.url !== base + 'relay' ||
      id.connType !== type || relay.connType !== type || id.uuid !== relay.uuid || relay.fileLogin !== file ||
      id.readyState !== 3 || relay.readyState !== Socket.OPEN) {
    throw new Error('Unexpected WSS session ' + JSON.stringify(sockets));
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
async function checkFiles() {
  await until(() => byId('file-transfer-upload')?.disabled === false, 'File session unavailable');
  const files = checkSession(true);
  await click('file-transfer-close');
  await until(() => files.readyState === 3, 'File session did not close');
}

async function checkReconnect(desktop: Socket) {
  const live = () => !byId('auto-reconnect-status') && byId('stage')?.dataset.remoteActive === 'true';
  desktop.onerror!();
  desktop.close();
  await until(() => byId('auto-reconnect-status'), 'Missing reconnect on transport error');
  await until(live, 'WSS did not reconnect');
  const reconnected = checkSession(false);
  if (result.offers !== 1) throw new Error('Files or reconnect retried WebRTC too soon');

  reconnected.close();
  await until(() => byId('auto-reconnect-status'), 'Missing reconnect on remote close');
  window.dispatchEvent(new Event('offline'));
  window.dispatchEvent(new Event('online'));
  await until(live, 'Reconnect after network change failed');
  const switched = checkSession(false, true);
  switched.close();
  await click('auto-reconnect-cancel');
  await until(() => !byId('auto-reconnect-status'), 'Cancel did not stop reconnecting');
  window.dispatchEvent(new Event('online'));
  await new Promise(resolve => setTimeout(resolve, 2200));
  if (sockets.length !== nextSocket) throw new Error('Cancelled reconnect opened a socket');
}

async function run() {
  Object.defineProperty(window, 'WebSocket', { value: Socket });
  if (webRtcOptIn) {
    Object.defineProperty(RTCPeerConnection.prototype, 'createOffer', { value: async () => {
      result.offers++;
      throw new DOMException('Cannot create offer', 'OperationError');
    } });
  }
  const originalFetch = window.fetch;
  const api: string[] = [];
  window.fetch = (url, init) => {
    const path = new URL(url instanceof Request ? url.url : url, location.href).pathname;
    if (!path.startsWith('/api/')) return originalFetch(url, init);
    api.push(path);
    return Promise.resolve(new Response(null, { status: 404 }));
  };
  localStorage.setItem('rd_web_prefs', JSON.stringify({ webRtcOptIn }));
  await defaultVault.setup('fixture-master-pass', {
    ...EMPTY_VAULT_PROFILE,
    peerId: device.peerId,
    idServer: device.idServer,
    directWssProfiles: setServerWss({ addresses: {} }, { idServer: device.idServer, serverKey: '' }, 'https://rd.example.test'),
    devices: upsertRecentDevice([], device, Date.now()),
  });
  createRoot(document.body.appendChild(document.createElement('div'))).render(<App />);
  if (!webRtcOptIn) {
    await click('device-menu-btn');
    await click('device-menu-files');
    await click('password-confirm-connect');
    await checkFiles();
  }

  await click('connect');
  await click('password-confirm-connect');
  await click('session-handle');
  const desktop = checkSession(false, webRtcOptIn);
  // Chrome also emits change for RTT and bandwidth updates on the same network.
  (navigator as Navigator & { connection?: EventTarget }).connection?.dispatchEvent(new Event('change'));
  await click('toolbar-open-menu');
  await click('menu-files');
  await checkFiles();

  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(['test'], 'drop.txt'));
  byId('canvas')!.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  await until(() => sockets.at(-1)?.upload === '/home/test/drop.txt', 'Drop did not start an independent upload');
  const drop = checkSession(true);
  if (desktop.readyState !== Socket.OPEN || desktop.upload) throw new Error('File transfer interfered with desktop');
  if (webRtcOptIn) {
    await click('file-transfer-cancel');
    await until(() => !byId('file-transfer-cancel'), 'Upload did not cancel');
    await click('file-transfer-close');
    await until(() => drop.readyState === 3, 'Drop session did not close');
    await checkReconnect(desktop);
  }
  if (!api.includes('/api/health') || api.includes('/api/webrtc/ice')) throw new Error('Unexpected API calls ' + api);
  const { entries } = await readLog();
  if (entries.some(e => e.event === 'gatewayWebRtcFailed' || e.event === 'logIce')) throw new Error('Unexpected gateway warning');
}

const result = { status: 'running', message: '', offers: 0 };
Object.assign(window, { directWssResult: result });
run().then(() => { result.status = 'passed'; }, error => { result.status = 'failed'; result.message = String(error); });
