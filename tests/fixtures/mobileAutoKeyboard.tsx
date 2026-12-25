import { createRoot } from 'react-dom/client';
import { encodeRdv1Frame, CODEC_VP8 } from '../../shared/video';
import { GatewayMediaFramer } from '../../shared/gatewayMedia';
import App from '../../src/App';
import { defaultVault, EMPTY_VAULT_PROFILE } from '../../src/lib/vault';
import '../../src/index.css';

let width = 640, height = 480;
let header = { width, height, display: 0 };
let deliveryLag = 0;
const screen = Object.assign(document.createElement('canvas'), { width, height });
const ctx = screen.getContext('2d')!;
let socket: Session;
let click: { x: number; y: number } | undefined;

// Feed the browser's real VP8 encoder/decoder while leaving WS probes unanswered.
const mediaTest = 'gatewayMediaTest' in window;
const manualRefreshTest = 'manualRefreshTest' in window;
const framer = new GatewayMediaFramer();
const channels = new Map<string, RTCDataChannel>();
if (mediaTest) {
  Object.assign(window, { RTCPeerConnection: class {
    createDataChannel(label: string) {
      const channel = { label } as RTCDataChannel;
      channels.set(label, channel);
      return channel;
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription() {}
    close() { channels.clear(); }
  } });
}

class Session {
  static OPEN = 1;
  readyState = 1;
  onopen?: () => void;
  onmessage?: (event: { data: string | ArrayBuffer }) => void;
  constructor() {
    socket = this;
    queueMicrotask(() => this.onopen?.());
  }
  send(data: string) {
    const message = JSON.parse(data);
    if (message.type === 'ping') {
      result.probes++;
      if (manualRefreshTest) queueMicrotask(() => hostMessage({
        type: 'pong', seq: message.seq, clientTs: message.clientTs, serverTs: Date.now(),
        gatewayVideo: { queuedBytes: 0, receiveQueuedBytes: 0, droppedFrames: 0, recovering: false },
      }));
    }
    if (message.type === 'mediaOffer') {
      for (const channel of channels.values()) channel.onopen?.(new Event('open'));
      hostMessage({ type: 'mediaTransport', kind: 'webrtc' });
      result.upgrades++;
    }
    if (message.type === 'refresh') {
      if (manualRefreshTest && 'failManualRefresh' in window) {
        delete (window as Window & { failManualRefresh?: boolean }).failManualRefresh;
        throw new Error('Mock refresh send failure');
      }
      result.refreshes++;
    }
    if (message.type === 'captureDisplay') result.captures.push(message.display);
    if (message.type === 'key' && message.action !== 'up') result.keys++;
    if (message.type === 'mouse' && message.action === 'down') {
      click = message;
      result.clicks++;
      result.lastClick = [message.x, message.y];
    }
    if (message.type !== 'connect') return;
    result.logins++;
    this.onmessage?.({ data: JSON.stringify({ type: 'peer', platform: 'Windows', hostname: 'Test', version: '1.5.5', currentDisplay: 0,
      displays: [{ x: 0, y: 0, width, height, online: true }] }) });
    this.onmessage?.({ data: JSON.stringify({ type: 'status', state: 'live', mediaWebRtc: mediaTest }) });
  }
  close() { result.closes++; this.readyState = 3; }
}

const result = {
  status: 'running', error: '', clicks: 0, lastClick: [] as number[], keys: 0,
  captures: [] as (number | null)[],
  rendered: 0, refreshes: 0, logins: 0, closes: 0, deltas: 0, probes: 0, upgrades: 0,
};
// Encoder flush does not wait for decoding or painting on the remote canvas.
class ObservedWorker extends Worker {
  constructor(...args: ConstructorParameters<typeof Worker>) {
    super(...args);
    this.addEventListener('message', ({ data }) => {
      if (data.type === 'output') result.rendered++;
    });
  }
}

const encoder = new VideoEncoder({
  output(chunk) {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    if (chunk.type === 'delta') result.deltas++;
    const packet = encodeRdv1Frame({ codec: CODEC_VP8, key: chunk.type === 'key', ...header,
      pts: BigInt(chunk.timestamp), gatewayUnixMs: BigInt(Date.now() - deliveryLag), data });
    if (mediaTest) {
      const key = chunk.type === 'key';
      const channel = channels.get(key ? 'video-key' : 'video-delta');
      for (const part of framer.fragmentVideo(packet, key)) {
        channel?.onmessage?.(new MessageEvent('message', { data: part.buffer }));
      }
    } else socket.onmessage?.({ data: Uint8Array.from(packet).buffer });
  },
  error(error) { result.status = 'failed'; result.error = error.message; },
});
encoder.configure({ codec: 'vp8', width, height, latencyMode: 'realtime', bitrate: 1_000_000 });
async function paint(caret: boolean, w = width, h = height, display = 0, announced = { width: w, height: h }, lag = 0, keyFrame = true) {
  deliveryLag = lag;
  header = { display, ...announced };
  if (width !== w || height !== h) {
    screen.width = width = w;
    screen.height = height = h;
    encoder.configure({ codec: 'vp8', width, height, latencyMode: 'realtime', bitrate: 1_000_000 });
  }
  ctx.fillStyle = '#f4f4f4';
  ctx.fillRect(0, 0, width, height);
  if (caret && click) {
    ctx.fillStyle = '#111';
    ctx.fillRect(click.x, click.y - 10, 2, 20);
  }
  const frame = new VideoFrame(screen, { timestamp: Math.round(performance.now() * 1000) });
  try { encoder.encode(frame, { keyFrame }); } finally { frame.close(); }
  await encoder.flush();
}

function hostMessage(message: object) { socket.onmessage?.({ data: JSON.stringify(message) }); }
Object.assign(window, { WebSocket: Session, Worker: ObservedWorker, keyboardResult: result, paint, hostMessage });
localStorage.setItem('rd_web_prefs', JSON.stringify({ webRtcOptIn: mediaTest }));
void defaultVault.setup('fixture-master-pass', {
  ...EMPTY_VAULT_PROFILE,
  idServer: 'localhost',
  peerId: '123456789',
}).then(() => {
  const mount = document.body.appendChild(document.createElement('div'));
  mount.id = 'root';
  createRoot(mount).render(<App />);
  result.status = 'passed';
});
