import { Profiler, useEffect, useRef, useState } from 'react';
import { createRoot, flushSync } from 'react-dom/profiling';
import { useVideoPipeline } from '../../src/hooks/useVideoPipeline';
import { useRemotePointer } from '../../src/hooks/useRemotePointer';
import { RemoteStage } from '../../src/components/RemoteStage';
import { DiagnosticOverlay } from '../../src/components/DiagnosticOverlay';
import { SessionContext, SessionUIContext } from '../../src/components/SessionContext';
import { SessionMenu } from '../../src/components/SessionMenu';
import { DEFAULT_DISPLAY_PREFS, type DisplayPrefs } from '../../src/lib/displayPrefs';
import type { SessionWarning } from '../../src/lib/errors';
import type { OnCaretBlink } from '../../src/lib/caretBlink';
import { computeDiagnosticsSummary, createDiagnosticsState } from '../../src/lib/diagnostics';
import { createTelemetryStore, EMPTY_STATS } from '../../src/lib/sessionStats';
import { recordRenderedFrame } from '../../src/lib/stats';
import type { ClientMessage } from '../../src/lib/protocol';
import type { WorkerInMessage, WorkerOutMessage, WorkerReply } from '../../src/lib/videoDecoderWorker';
import { mapToRemote, type ViewTransform } from '../../src/lib/mapping';
import '../../src/index.css';

const result = { status: 'running', error: '', checks: [] as string[], counts: {} };
Object.assign(window, { presentationResult: result });
let now = 10_000;
Object.defineProperty(performance, 'now', { value: () => now });
const timers = new Map<number, () => void>();
let timerId = -1;
const realSetInterval = window.setInterval.bind(window);
const realClearInterval = window.clearInterval.bind(window);
window.setInterval = ((handler: TimerHandler, interval?: number, ...args: unknown[]) => {
  if (interval !== 250 || typeof handler !== 'function') return realSetInterval(handler, interval, ...args);
  const id = timerId--;
  timers.set(id, () => handler(...args));
  return id;
}) as typeof window.setInterval;
window.clearInterval = id => { if (typeof id === 'number' && timers.has(id)) timers.delete(id); else realClearInterval(id); };
const counters = { app: 0, stage: 0, diagnostics: 0, menu: 0, debug: 0 };
const keyboard = { opened: 0, blink: undefined as OnCaretBlink | undefined, point: { x: 0, y: 0 } };
const noop = () => {};
const qualityChanges: Extract<ClientMessage, { type: 'quality' }>[] = [];
const mouseEvents: Extract<ClientMessage, { type: 'mouse' }>[] = [];
let failRestore = true;
let refreshes = 0;
function send(message: ClientMessage) {
  if (message.type === 'refresh') refreshes++;
  if (message.type === 'mouse') mouseEvents.push(message);
  if (message.type === 'quality') {
    if (message.quality === 'balanced' && failRestore) {
      failRestore = false;
      return false;
    }
    qualityChanges.push(message);
  }
  return true;
}
const summary = computeDiagnosticsSummary(createDiagnosticsState(), now);
const telemetryStore = createTelemetryStore(summary);
const mount = document.createElement('div');
document.body.append(mount);
const root = createRoot(mount);
let api: {
  video: ReturnType<typeof useVideoPipeline>;
  sessionWarning: SessionWarning | null;
  placeCursor: (x: number, y: number) => void;
  setTouchMode: (enabled: boolean) => void;
  setTextCursor: (enabled: boolean) => void;
  prefs: DisplayPrefs;
  setView: (view: ViewTransform) => void;
  setPanels: (open: boolean) => void;
  setEnlarge: (enabled: boolean) => void;
  setViewport: (box: { left: number; top: number; width: number; height: number }) => void;
  debugDecoded: number;
};
const check = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };
const near = (actual: number, expected: number, message: string) => check(Math.abs(actual - expected) < .1, `${message}: ${actual} != ${expected}`);
const element = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

function Fixture({ mobile = false }: { mobile?: boolean }) {
  counters.app++;
  const inputBlockedRef = useRef(false);
  const [sessionWarning, onWarning] = useState<SessionWarning | null>(null);
  const video = useVideoPipeline({ phase: 'live', mobile, onWarning, send, inputBlockedRef, telemetryStore, quality: 'balanced', targetFps: 30 });
  const [view, setView] = useState<ViewTransform>({ scale: 1, panX: 0, panY: 0 });
  const [panels, setPanels] = useState(true);
  const [enlarge, setEnlarge] = useState(false);
  const [viewport, setViewport] = useState({ left: 0, top: 0, width: 1000, height: 700 });
  const [touchMode, setTouchMode] = useState(false);
  const [textCursor, setTextCursor] = useState(true);
  const stageRef = useRef<HTMLElement>(null);
  const { canvasRef } = video;
  const cursorElRef = useRef<HTMLDivElement>(null);
  const cursorCanvasRef = useRef<HTMLCanvasElement>(null);
  const cursorRef = useRef({ x: 300, y: 200 });
  const lastInputPointRef = useRef(null);
  const followCursorRef = useRef(noop);
  const viewRef = useRef(view); viewRef.current = view;
  const displayPrefsRef = useRef({ ...DEFAULT_DISPLAY_PREFS, followRemoteCursor: false, autoKeyboard: true });
  const decoderRef = useRef({
    watchCaret(point: { x: number; y: number }, callback: OnCaretBlink) {
      keyboard.point = point;
      keyboard.blink = location => { keyboard.blink = undefined; callback(location); };
      return () => { keyboard.blink = undefined; };
    },
  });
  const chromeRef = useRef({ menu: false, submenu: false, dialog: false });
  const captureRef = useRef<HTMLInputElement>(null);
  const captureComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const [cursorShape] = useState(() => ({ pixels: new ImageData(16, 12), hotX: 3, hotY: 4 }));
  const remoteW = video.videoLayout.width || 1280;
  const remoteH = video.videoLayout.height || 720;
  const pointer = useRemotePointer({ isCoarseDevice: false, touchMode, setTouchMode,
    isMobileViewport: false, isTouchLayout: false, remoteInput: true, send: video.sendPointer,
    displayPrefsRef, stageRef, canvasRef, cursorElRef, cursorCanvasRef, cursorShape,
    sizeRef: video.sizeRef, cursorRef, lastInputPointRef, followCursorRef, viewRef, view,
    box: { w: viewport.width, h: viewport.height }, keyboardLayout: { bottomInset: 0 },
    remoteW, remoteH, panBy: noop, setScaleAround: noop, applyPinchStep: noop,
    openSoftKeyboard: () => { keyboard.opened++; }, decoderRef, softKeys: false, textCursor, chromeRef, closeChrome: noop,
    captureComposingRef, focusDesktopCapture: noop, toolbarExpanded: false, toolbarPinned: false, setToolbarExpanded: noop,
  });
  api = { video, sessionWarning, placeCursor: pointer.placeCursor, setTouchMode, setTextCursor, prefs: displayPrefsRef.current,
    setView, setPanels, setEnlarge, setViewport, debugDecoded: api?.debugDecoded ?? 0 };
  useEffect(() => {
    const update = () => { counters.debug++; api.debugDecoded = video.statsStore.getSnapshot().decoded; };
    update();
    return video.statsStore.subscribe(update);
  }, [video.statsStore]);
  counters.stage++;
  return <RemoteStage stageRef={stageRef} live stageViewport={viewport} keyboardAvoiding={viewport.height < 600}
    remoteInput pointer={pointer}
    canvas={{ canvasRef, canvasKey: video.canvasKey, remoteW, remoteH, view }}
    cursor={{ cursorElRef, cursorCanvasRef, cursorShape, showRemoteCursor: true, enlargeCursor: enlarge }}
    capture={{ label: 'Remote keyboard input', captureRef, captureComposingRef, lastCompositionEndAtRef, displayPrefsRef, sendText: noop }}>
    <button id="test-panel-left" {...pointer.mousePanel.bind('left')} />
    {panels && <Profiler id="diagnostics" onRender={() => counters.diagnostics++}>
      <DiagnosticOverlay locale="zh" statsStore={video.statsStore} summary={summary}
        route="relay" onClose={noop} />
    </Profiler>}
    {panels && <Profiler id="menu" onRender={() => counters.menu++}>
      <SessionContext.Provider value={{
        locale: 'zh', phase: 'live', locked: false, peer: null, sessionWarning, telemetryStore,
        displayPrefs: { ...DEFAULT_DISPLAY_PREFS, codec: 'auto', customBitrate: 100, followWindow: false },
        updateDisplayPrefs: noop, changeViewOnly: noop, toggleRemoteIme: noop, resetZoom: noop,
        display: {
          current: 0, pending: null, switchTo: noop, sizes: [{ width: 1280, height: 720 }], setResolution: () => true,
          quality: 'balanced', targetFps: 30, codecSupport: null, refreshAfterQualityChange: noop,
        },
        audio: { enabled: false, toggle: noop }, privacy: { enabled: false, pending: false, toggle: noop },
        clipboard: { enabled: false, allowed: true, toggle: noop }, files: { label: '' },
        touchMode: false, toggleTouchMode: noop, quickKey: noop, showCtrlAltDel: false, restart: noop, disconnect: noop,
      }}>
        <SessionUIContext.Provider value={{
          isTouchLayout: false, mousePanel: pointer.mousePanel, touchKeyboard: false, menuOpen: true, mobilePanel: 'display', openConnection: noop,
          diagnosticsOpen: false, setDiagnosticsOpen: noop, isFullscreen: false, toggleFullscreen: noop,
          openMenu: noop, openMobileMenu: noop, setMobilePanel: noop, closeChrome: noop, toolbarExpanded: false,
          setToolbarExpanded: noop, toolbarPinned: false, toggleToolbarPin: noop,
          softKeys: false, toggleSoftKeyboard: noop, showSessionTip: noop,
        }}>
          <SessionMenu />
        </SessionUIContext.Provider>
      </SessionContext.Provider>
    </Profiler>}
  </RemoteStage>;
}

function tick() {
  flushSync(() => {
    for (let frame = 0; frame < 8; frame++) {
      now += 31.25;
      api.video.noteFrame('h264', 1280, 720, 1000, performance.timeOrigin + now - 5, 5);
      recordRenderedFrame(api.video.frameStatsRef.current, now);
      api.video.statAccRef.current.decoded++;
    }
    for (const timer of timers.values()) timer();
  });
}

function checkSurfaceRecovery() {
  const nativeWorker = window.Worker;
  let worker: TestWorker;
  let failInit = false;
  class TestWorker {
    onmessage!: (event: { data: WorkerReply }) => void;
    terminated = false;
    generation = 0;
    constructor() { worker = this; }
    postMessage(msg: WorkerInMessage) {
      if (msg.type === 'init' && failInit) throw new Error('Worker initialization failed after transfer');
      if (msg.type === 'close') this.generation++;
    }
    terminate() { this.terminated = true; }
    emit(data: WorkerOutMessage) {
      flushSync(() => this.onmessage({ data: { ...data, generation: this.generation, received: 1 } }));
    }
  }
  const start = () => {
    const decoder = api.video.ensureDecoder();
    if (!decoder) throw new Error('Expected an available decoder');
    decoder.push({ codec: 1, codecName: 'vp8', key: true, display: 0, width: 1280, height: 720,
      pts: 0, gatewayUnixMs: 0, data: Uint8Array.of(1) }, element('canvas') as HTMLCanvasElement);
    return worker;
  };
  const lose = () => {
    const current = start();
    current.emit({ type: 'surfaceLost' });
    check(current.terminated, 'A lost surface must release its Worker');
    current.emit({ type: 'surfaceLost' });
  };
  try {
    window.Worker = TestWorker as unknown as typeof Worker;
    const firstKey = api.video.canvasKey;
    for (let i = 0; i < 3; i++) lose();
    check(api.video.canvasKey === firstKey + 3, 'Each lost surface should cause one remount');
    check(element('canvas').dataset.offscreenTransferred === 'true',
      'The replacement canvas should be ready while waiting for a recovery keyframe');
    const recovered = start();
    const paint = (count: number) => recovered.emit({
      type: 'output', width: 1280, height: 720, renderedCount: count,
      renderedAtEpochMs: performance.timeOrigin + now, metrics: api.video.decoderRef.current!.getMetrics(),
    });
    paint(1);
    now += 10_000;
    paint(2);
    for (let i = 0; i < 4; i++) lose();
    check(api.video.canvasKey === firstKey + 6, 'Stable playback should restore three recovery attempts');
    check(!api.video.ensureDecoder() && !!api.sessionWarning, 'Repeated losses must stop automatic rebuilds');
    const broken = element('canvas');
    const oldWorker = worker!;
    flushSync(() => {
      api.video.prepareDecoder(true);
      check(!api.video.ensureDecoder() && worker === oldWorker, 'The retiring canvas must never be rebound');
    });
    check(element('canvas') !== broken, 'Reconnect must replace a permanently lost canvas');
    const warmWorker = worker!;
    check(warmWorker !== oldWorker && element('canvas').dataset.offscreenTransferred === 'true',
      'Reconnect must warm up the replacement canvas before the first packet');
    check(start() === warmWorker, 'The first packet must reuse the prewarmed worker');
    lose();
    check(!!api.video.ensureDecoder(), 'Reconnect must restore the recovery budget');
    result.checks.push('lost surfaces have bounded retries that reset after playback and reconnect');

    const current = start();
    const showFrame = (width: number, waitingForKey = false, renderedCount = 1, paintByEpochMs?: number) => current.emit({
      type: 'output', width, height: 720, renderedCount,
      renderedAtEpochMs: performance.timeOrigin + now, paintByEpochMs,
      metrics: { ...api.video.decoderRef.current!.getMetrics(), waitingForKey, renderedCount },
    });
    showFrame(1280);
    flushSync(() => api.video.resetDecoder(true));
    flushSync(() => api.video.setStats(prev => ({ ...prev, width: 960 })));
    check(api.video.awaitingFreshFrame && api.video.videoLayout.width === 1280,
      'New metadata must not stretch the retained picture or unlock input');
    showFrame(960, true);
    check(api.video.awaitingFreshFrame && api.video.videoLayout.width === 960,
      'A resized preview must use its own geometry without unlocking input');
    showFrame(960, false, 2);
    check(!api.video.awaitingFreshFrame && api.video.videoLayout.width === 960,
      'The first complete frame must unlock the new desktop');
    result.checks.push('reconnect preserves the old picture geometry until the first fresh paint');

    const reportQueue = (queuedBytes: number) => flushSync(() => {
      telemetryStore.setGatewayVideo({ queuedBytes, droppedFrames: 1, recovering: false });
    });
    for (const elapsed of [101, 99]) {
      flushSync(() => api.video.resetDecoder(true));
      reportQueue(512 * 1024);
      showFrame(960, false, 1, performance.timeOrigin + now + 100);
      check(api.video.awaitingFreshFrame, 'A congested transport must keep input blocked');
      now += elapsed;
      reportQueue(0);
      check(api.video.awaitingFreshFrame === (elapsed > 100),
        'A drain notification must activate only a still-fresh paint before the next poll');
    }
    result.checks.push('a drained queue can immediately release a fresh static picture');

    flushSync(() => api.video.resetDecoder(true));
    reportQueue(512 * 1024);
    showFrame(960, false, 1, performance.timeOrigin + now + 100);
    now += 101;
    start();
    const generation = current.generation;
    reportQueue(0);
    check(api.video.awaitingFreshFrame && current.generation === generation,
      'An expired paint must neither unlock input nor discard a newer frame in flight');
    showFrame(960, false, 2, performance.timeOrigin + now + 500);
    check(!api.video.awaitingFreshFrame, 'The newer paint should unlock input');
    result.checks.push('new decoding work survives a drain after an expired paint');

    const previousKey = api.video.canvasKey;
    const previousRefreshes = refreshes;
    failInit = true;
    current.emit({ type: 'surfaceLost' });
    check(current.terminated && worker! !== current && worker!.terminated, 'Both failed Workers must be terminated');
    check(api.video.canvasKey === previousKey + 2 && !element('canvas').dataset.offscreenTransferred,
      'A failed replacement Worker must leave a fresh canvas for main-thread playback');
    check(api.video.awaitingFreshFrame && refreshes === previousRefreshes + 1,
      'Only the final surface should request a recovery frame, keeping input blocked until it arrives');
    result.checks.push('a failed replacement Worker consumes a single live refresh');
  } finally {
    api.video.decoderRef.current?.dispose?.();
    window.Worker = nativeWorker;
  }
}

async function run() {
  try {
    flushSync(() => root.render(<Fixture />));
    for (let i = 0; i < 5; i++) {
      now += 250;
      flushSync(() => { for (const timer of timers.values()) timer(); });
    }
    check(refreshes === 1, 'A live connection must recover before its first video packet');
    check(!element('canvas').dataset.offscreenTransferred, 'Polling alone must not transfer the canvas');
    const decoder = api.video.ensureDecoder();
    if (!decoder) throw new Error('Missing initial decoder');
    const metrics = decoder.getMetrics();
    decoder.getMetrics = () => ({ ...metrics, decodedCount: api.video.statAccRef.current.decoded,
      renderedCount: api.video.statAccRef.current.decoded, waitingForKey: false });
    decoder.checkStall = noop;
    result.checks.push('live polling requests a missing first frame before decoder startup');
    tick();
    const before = { ...counters };
    for (let i = 0; i < 24; i++) tick();
    check(counters.app === before.app && counters.stage === before.stage, 'Telemetry updates must not render the parent or desktop stage');
    check(counters.diagnostics >= before.diagnostics + 24, 'Each video statistics update must reach diagnostics');
    const delay = () => element('menu-diagnostics').querySelector('small')?.textContent;
    check(counters.menu === before.menu && !delay(), 'Frame age must not supply a missing RTT or render the session menu');
    for (let ms = 1; ms <= 24; ms++) {
      flushSync(() => telemetryStore.setRtt(ms));
      check(delay() === `${ms} ms`, 'The session menu must show the latest measured RTT');
    }
    check(counters.menu === before.menu + 24 && counters.app === before.app && counters.stage === before.stage,
      'Only the session menu should render for each changed RTT');
    flushSync(() => telemetryStore.setRtt(0));
    check(!delay(), 'Resetting the measured RTT must clear the reading');
    check(api.debugDecoded === 200, 'Debug listeners must receive current telemetry without a parent render');
    check(element('diag-value-fps').textContent === '32 帧/秒', 'Actual hook statistics must reach the overlay');
    check(element('diag-value-quality').textContent === '67%', 'Balanced must use the pacing reference ratio');
    result.checks.push('24 video and RTT updates reach their respective subscribers without parent/stage renders');
    flushSync(() => api.setPanels(false));
    const hidden = { ...counters };
    flushSync(() => telemetryStore.setRtt(25));
    for (let i = 0; i < 12; i++) tick();
    check(counters.app === hidden.app && counters.diagnostics === hidden.diagnostics && counters.menu === hidden.menu,
      'Closed panels must not retain React subscriptions');
    const wheel = () => element('canvas').dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, clientX: 300, clientY: 200, deltaY: 120,
    }));
    wheel();
    tick();
    check(!qualityChanges.length, 'An isolated wheel tick must not change quality');
    wheel();
    wheel();
    tick();
    check(!qualityChanges.length, 'Scrolling without video pressure must preserve quality');
    check(counters.app === hidden.app, 'Motion feedback must not render the desktop');
    result.checks.push('repeated wheel events preserve quality on a healthy stream');
    flushSync(() => api.video.setStats(prev => ({ ...prev, width: 1440, height: 900 })));
    check(counters.app === hidden.app + 1, 'A real resolution change must still update layout');
    const left = document.querySelector<HTMLButtonElement>('#test-panel-left')!;
    left.setPointerCapture = () => {};
    const panelEvent = (type: string, x: number, time: number) => {
      const event = new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch',
        pointerId: 48, isPrimary: true, clientX: x, clientY: 42 });
      Object.defineProperty(event, 'timeStamp', { value: now + time });
      flushSync(() => left.dispatchEvent(event));
    };
    api.placeCursor(1200, 700);
    panelEvent('pointerdown', 0, 0);
    panelEvent('pointermove', 6, 30);
    // A video packet can change layout before decoder output or a display message.
    const beforeResize = mouseEvents.length;
    flushSync(() => api.video.noteFrame('h264', 800, 600, 1000, performance.timeOrigin + now));
    const target = element('remote-cursor');
    near(target.getBoundingClientRect().left, 799.5, 'Pointer X after a video-only resize');
    near(target.getBoundingClientRect().top, 599.5, 'Pointer Y after a video-only resize');
    const drop = mouseEvents.slice(beforeResize);
    check(drop.map(e => e.action).join() === 'move,up' && drop.every(e => e.x === 799 && e.y === 599),
      'A queued move and release must both use the smaller desktop bounds');
    check(!target.hasAttribute('data-cursor-marker'), 'A transparent pointer outside the virtual mouse stays transparent');
    flushSync(() => api.video.setStats(EMPTY_STATS));
    check(api.video.statsStore.getSnapshot().streamState === 'waiting', 'Disconnect reset must clear sampled values');
    result.checks.push('closed subscribers stop rendering, layout changes and reset remain observable');

    for (const [scale, panX, panY, enlarged] of [[.5, 100, 60, false], [1.75, -20, 35, true], [3, -500, -200, false]] as const) {
      const viewport = { left: 41, top: 53, width: 900, height: 400 };
      flushSync(() => { api.setViewport(viewport); api.setView({ scale, panX, panY }); api.setEnlarge(enlarged); });
      api.placeCursor(300, 200);
      const canvas = element('canvas');
      const rect = canvas.getBoundingClientRect();
      near(rect.left, viewport.left + panX, 'Canvas X'); near(rect.top, viewport.top + panY, 'Canvas Y');
      near(rect.width, 1280 * scale, 'Canvas scaled width'); near(rect.height, 720 * scale, 'Canvas scaled height');
      check(canvas.style.width === '1280px' && canvas.style.left === '0px', 'Pan and zoom must use transform instead of changing CSS bounds');
      const point = mapToRemote(panX + 300.5 * scale, panY + 200.5 * scale, 1280, 720, { scale, panX, panY });
      check(point?.x === 300 && point?.y === 200, 'Input coordinates must round-trip through the unchanged transform');
      const cursor = element('remote-cursor');
      const pixels = cursor.querySelector('canvas')!.getBoundingClientRect();
      const size = enlarged ? 2 : 1;
      near(pixels.left, viewport.left + panX + 300.5 * scale - 3 * size, 'Cursor hotspot X');
      near(pixels.top, viewport.top + panY + 200.5 * scale - 4 * size, 'Cursor hotspot Y');
      near(pixels.width, 16 * size, 'Cursor magnification');
      check(cursor.style.transform.startsWith('translate3d') && cursor.style.left === '0px', 'Cursor placement must retain its own translation');
      check(element('stage').dataset.keyboardAvoiding === 'true', 'Reduced keyboard viewport must remain active');
    }
    result.checks.push('canvas transforms, cursor hotspots and enlargement, inverse input mapping and keyboard viewport');
    const tap = () => {
      for (const type of ['pointerdown', 'pointerup']) {
        element('canvas').dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 22, isPrimary: true, clientX: 370, clientY: 220,
        }));
      }
    };
    tap();
    check(keyboard.point.x === 300 && keyboard.point.y === 200, 'Trackpad taps must follow the remote mouse position');
    check(keyboard.blink && !keyboard.opened, 'A text-shaped mouse alone must not open the keyboard');
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    check(!keyboard.blink && !keyboard.opened, 'An unrelated tap must cancel pending caret detection');
    window.dispatchEvent(new Event('blur'));
    tap();
    keyboard.blink?.('near');
    check(keyboard.opened === 1, 'A blink after a new tap must open the keyboard once');
    result.checks.push('a tap waits for a blinking caret and can be superseded');

    flushSync(() => { api.setTouchMode(true); api.setTextCursor(false); });
    api.placeCursor(600, 350);
    tap();
    check(keyboard.blink && keyboard.point.x === 276 && keyboard.point.y === 122,
      'The first direct tap must watch its transformed position even when the old pointer is elsewhere');
    keyboard.blink?.('near');
    check(keyboard.opened === 2, 'A local caret works without a cursor bitmap');
    tap();
    keyboard.blink?.('same-row');
    check(keyboard.opened === 2, 'A distant blink without a text pointer must not open the keyboard');
    tap();
    flushSync(() => api.setTextCursor(true));
    check(keyboard.opened === 2, 'A late text pointer over read-only text is insufficient');
    keyboard.blink?.('same-row');
    check(keyboard.opened === 3, 'Use the post-click cursor for a caret at the start of a wide field');
    tap();
    api.placeCursor(600, 350);
    keyboard.blink?.('near');
    check(keyboard.opened === 3, 'A blink after moving away must be ignored');
    for (const key of ['autoKeyboard', 'viewOnly', 'swapMouseButtons'] as const) {
      api.prefs[key] = !api.prefs[key];
      tap();
      check(!keyboard.blink, key + ' must prevent sampling in this configuration');
      api.prefs[key] = !api.prefs[key];
    }
    result.checks.push('first direct tap, late text cursor, unrelated blink and disabled keyboard detection');
    flushSync(() => api.setTouchMode(false));
    const panelPress = (end: string, dx = 0, duration = 80, moves: [number, number][] = []) => {
      panelEvent('pointerdown', 0, 0);
      for (const [x, time] of moves) panelEvent('pointermove', x, time);
      panelEvent(end, dx, duration);
    };
    panelPress('pointercancel');
    check(!keyboard.blink, 'A cancelled mouse press cannot open the keyboard');
    panelPress('pointerup', 0, 750);
    check(!keyboard.blink, 'Holding the mouse button cannot open the keyboard');
    const startX = target.getBoundingClientRect().left;
    panelPress('pointerup', 3, 600, [[2, 70]]);
    near(target.getBoundingClientRect().left, startX + 1, 'A long hold allows a one-pixel drag without replaying jitter');
    panelPress('pointerup', 2, 120, [[4, 80]]);
    near(target.getBoundingClientRect().left, startX, 'Reversing a drag must not reapply tap slop');
    panelPress('pointerup', 80);
    check(!keyboard.blink, 'A one-handed drag must not open the keyboard');
    panelPress('pointerup');
    check(keyboard.blink && keyboard.opened === 3, 'A virtual mouse click waits for an insertion caret');
    keyboard.blink?.('near');
    check(keyboard.opened === 4, 'A short virtual mouse click can focus a remote input');
    result.counts = { ...counters };
    flushSync(() => root.render(<Fixture mobile />));
    tick();
    const beforeDrag = counters.app;
    const drag = (action: 'down' | 'move' | 'up', x: number) => api.video.sendPointer({
      type: 'mouse', action, x, y: 100, button: action === 'move' ? undefined : 'left',
    });
    drag('move', 100);
    drag('down', 100);
    drag('move', 100);
    check(!qualityChanges.length, 'Hover, press and stationary moves must preserve quality');
    drag('move', 130);
    drag('move', 160);
    tick();
    drag('up', 160);
    tick();
    tick();
    check(!qualityChanges.length, 'A healthy mobile drag must preserve the selected quality');
    result.checks.push('smooth mobile drags keep the selected quality');

    drag('down', 160);
    drag('move', 180);
    for (const lag of [55, 75, 95]) {
      now += 33;
      api.video.statAccRef.current.decoded++;
      api.video.noteFrame('h264', 1280, 720, 1000, performance.timeOrigin + now - lag, lag);
    }
    drag('up', 180);
    check(qualityChanges.length === 1 && qualityChanges[0].customQuality === 50 && qualityChanges[0].fps === 30,
      'Late frames during a mobile drag must reduce bitrate before polling');
    for (let i = 0; i < 24 && failRestore; i++) tick();
    check(!failRestore && qualityChanges.length === 1, 'A rejected restore must not count as sent');
    check(api.video.statsStore.getSnapshot().requestedQualityRatio === 50, 'A failed restore keeps the reduced request');
    tick();
    check(qualityChanges.length === 2 && qualityChanges[1].quality === 'balanced' && !qualityChanges[1].codec,
      'The next sample must retry the preset without a codec switch');
    check(api.video.statsStore.getSnapshot().requestedQualityRatio === 67, 'A successful restore publishes the preset ratio');
    check(counters.app === beforeDrag, 'Mobile feedback must not render the desktop');
    result.checks.push('late mobile drag frames lower bitrate without lowering FPS and a failed restore is retried');
    for (let i = 0; i < 9; i++) tick();
    const normalMetrics = decoder.getMetrics;
    decoder.getMetrics = () => ({
      ...normalMetrics(), inFlightFrames: 4, oldestFrameAgeMs: 90, decodeLatencyMs: 60,
    });
    for (let i = 1; i <= 8; i++) {
      now += 31.25;
      if (i % 2 === 0) api.video.statAccRef.current.decoded++;
      api.video.noteFrame('h264', 1280, 720, 1000, performance.timeOrigin + now - 60, 60);
    }
    flushSync(() => { for (const timer of timers.values()) timer(); });
    decoder.getMetrics = normalMetrics;
    check(qualityChanges.length === 3 && qualityChanges[2].fps === 12 && !qualityChanges[2].quality,
      'Per-frame checks must preserve the decoder throughput sample and reduce only FPS');
    result.checks.push('frequent late frames preserve decoder throughput feedback');
    flushSync(() => root.render(<Fixture />));

    const risingSourceLag = () => {
      tick();
      for (const lag of [0, 33, 66]) {
        now += 66;
        api.video.statAccRef.current.decoded++;
        api.video.noteFrame('h264', 1280, 720, 1000, performance.timeOrigin + now - lag, lag, lag);
      }
    };
    risingSourceLag();
    check(qualityChanges.length === 3, 'Desktop sessions keep their current frame rate');
    flushSync(() => root.render(<Fixture mobile />));
    risingSourceLag();
    check(qualityChanges.length === 4 && qualityChanges[3].fps === 12 && !qualityChanges[3].quality &&
      !qualityChanges[3].codec, 'Growing upstream delay must reduce only the requested mobile FPS before polling');
    result.checks.push('mobile sessions respond to growing source lag independently of bitrate and decoder load');
    flushSync(() => root.render(<Fixture />));

    checkSurfaceRecovery();
    flushSync(() => root.unmount());
    check(timers.size === 0, 'Unmount must stop statistics sampling');
    result.status = 'passed';
  } catch (error) {
    result.status = 'failed'; result.error = error instanceof Error ? error.message : String(error);
  }
}
void run();
