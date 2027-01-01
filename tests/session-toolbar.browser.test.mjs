// npm run browser -- session-toolbar
import assert from 'node:assert/strict';
import { actionDelay, encryptedVault, gatewayAuthMock, unlockScreen } from './browserSession.mjs';
import { desktopFrame } from './fixtures/desktopFrame.mjs';
import { launchChrome } from './chromeReady.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
let debuggerUrl = process.env.CDP_URL || 'http://127.0.0.1:9224';
const appUrl = process.env.APP_URL || 'http://127.0.0.1:4175/';
let tab;
let socket;
const waiting = new Map();
const browserErrors = [];
let id = 0;
function onProtocolMessage({ data }) {
  const response = JSON.parse(data);
  if (response.method === 'Runtime.exceptionThrown') {
    const details = response.params.exceptionDetails;
    browserErrors.push(details.exception?.description ?? details.text);
  }
  const request = waiting.get(response.id);
  if (request) {
    waiting.delete(response.id);
    if (response.error) request.reject(response.error);
    else request.resolve(response.result);
  }
}
const cdp = (method, params = {}) => new Promise((resolve, reject) => {
  waiting.set(++id, { resolve, reject });
  socket.send(JSON.stringify({ id, method, params }));
});
async function evaluate(expression) {
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function until(expression, interval = 100) {
  for (let i = 0; i < Math.ceil(6000 / interval); i++) {
    if (await evaluate(`Boolean(${expression})`)) return;
    await delay(interval);
  }
  throw Error('Timed out: ' + expression);
}
const select = name => `document.querySelector('[data-testid="${name}"]')`;
const list = "document.querySelector('[role=listbox]')";
const css = (element, property) => evaluate(`getComputedStyle(${element}).${property}`);
async function setSystemTheme(theme) {
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
  await until(`document.documentElement.dataset.theme === '${theme}'`);
}
const hasPrivacySwitch = `Array.from(${select('session-menu')}.querySelectorAll('[role="switch"]'))
  .some(input => /Privacy mode|隐私模式/.test(input.closest('label').textContent))`;
async function touch(type, touchPoints = []) {
  await cdp('Input.dispatchTouchEvent', { type, touchPoints });
}
async function waitForPaint() {
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
}
async function press(code, windowsVirtualKeyCode, modifiers = 0, key = code) {
  for (const type of ['keyDown', 'keyUp']) {
    await cdp('Input.dispatchKeyEvent', { type, code, key, windowsVirtualKeyCode, modifiers });
  }
}
async function tap(x, y) {
  await touch('touchStart', [{ x, y }]);
  await touch('touchEnd');
  await delay(120);
}
// Pause at menu boundaries, never between events of a gesture or shortcut.
const touchMenuActions = new Set(['mobile-dock-expand', 'dock-menu', 'dock-display', 'dock-keyboard'].map(select));
const desktopMenuActions = new Set(['session-handle', 'toolbar-open-menu', 'toolbar-virtual-keyboard'].map(select));
async function tapElement(el) {
  if (actionDelay && touchMenuActions.has(el)) await delay(actionDelay);
  const point = await evaluate(`(() => { const e = ${el}; const r = e.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    return { x, y, hit: e.contains(document.elementFromPoint(x,y)) };
  })()`);
  assert.equal(point.hit, true, el);
  await tap(point.x, point.y);
}

// Scroll by touch over the controls themselves. A programmatic scroll cannot
// catch a panel that accidentally routes a swipe to the desktop instead.
async function swipePanelUp(panel) {
  const start = await evaluate(`(() => {
    const el = ${panel}, rect = el.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.bottom - 20, end: rect.top + 20, top: el.scrollTop };
  })()`);
  await touch('touchStart', [{ x: start.x, y: start.y }]);
  for (let step = 1; step <= 6; step++) {
    await touch('touchMove', [{ x: start.x, y: start.y + (start.end - start.y) * step / 6 }]);
    await delay(35);
  }
  await touch('touchEnd');
  await until(`${panel}.scrollTop > ${start.top}`);
}
async function checkHelpTip(helpId) {
  await evaluate(select(helpId) + '.click()');
  await until(`document.querySelector('.rd-settings-help-tip')`);
  const placement = await evaluate(`(() => {
    const tip = document.querySelector('.rd-settings-help-tip').getBoundingClientRect();
    const menu = ${select('session-menu')}.getBoundingClientRect();
    const hit = document.elementFromPoint(tip.left + tip.width / 2, tip.top + tip.height / 2);
    return { inside: tip.left >= menu.left && tip.right <= menu.right && tip.top >= menu.top && tip.bottom <= menu.bottom,
      visible: Boolean(hit?.closest('.rd-settings-help-tip')) };
  })()`);
  assert.deepEqual(placement, { inside: true, visible: true }, helpId + ' tip stays visible inside its menu');
  await evaluate(select(helpId) + '.click()');
  await until(`!document.querySelector('.rd-settings-help-tip')`);
}
async function checkMenuRowSpacing() {
  const layout = await evaluate(`(() => {
    const menu = ${select('session-menu')};
    const gaps = selector => Array.from(menu.querySelectorAll(selector), row =>
      row.getBoundingClientRect().top - row.previousElementSibling.getBoundingClientRect().bottom);
    return {
      rows: gaps('.tool-row + .tool-row:not(.screen-quick-actions > *), .session-setting-row + .session-setting-row'),
      groups: Array.from(menu.querySelectorAll('.tool-group + .tool-group, .session-group + .session-group'),
        group => parseFloat(getComputedStyle(group).borderTopWidth)),
      overflow: [menu, ...menu.querySelectorAll('.session-menu-body,.menu-action-scroll')].some(el => el.scrollWidth > el.clientWidth),
    };
  })()`);
  assert.ok(layout.rows.length && layout.rows.every(gap => Math.abs(gap) <= 1), JSON.stringify(layout));
  assert.ok(layout.groups.length && layout.groups.every(gap => gap >= 4 && gap <= 8), JSON.stringify(layout));
  assert.equal(layout.overflow, false, 'Rows and group separators stay inside the panel');
}
const sent = () => evaluate("window.sent.filter(e => e.type === 'mouse' || e.type === 'quality')");
const profile = { idServer: 'localhost', peerId: '123456789' };
const devices = [
  { key: 'id:987654321', mode: 'id', peerId: '987654321', alias: '工作 Mac', hostname: 'Demo Mac', idServer: 'localhost',
    platform: 'macOS', favorite: true, lastConnectedAt: 1700000000000 },
  { key: 'id:456789123', mode: 'id', peerId: '456789123', alias: '书房电脑', hostname: 'Study PC', idServer: 'localhost',
    platform: 'Windows', favorite: false, lastConnectedAt: 1600000000000 },
  { key: 'direct:127.0.0.1:21118', mode: 'direct', host: '127.0.0.1', port: '21118', hostname: '家里电脑（IP）',
    platform: 'Windows', favorite: false, lastConnectedAt: 1500000000000 },
];
const vaults = {
  desktop: await encryptedVault(profile),
  mobile: await encryptedVault({ ...profile, devices }),
  emptyInput: await encryptedVault({ ...profile, devices, peerId: '' }),
  relay: await encryptedVault({ ...profile, forceRelay: true }),
};
function paintDemoDesktop(ctx, w, h) {
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#162e5e'); bg.addColorStop(1, '#187680');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#0d1f3b'; ctx.fillRect(0, 0, w, 48);
  ctx.fillStyle = '#eaf5ff'; ctx.font = 'bold 23px sans-serif';
  ctx.fillText('Demo Mac', 32, 32);
  ctx.fillStyle = '#f3f6fa'; ctx.fillRect(w * .16, h * .23, w * .68, h * .52);
  ctx.fillStyle = '#385169'; ctx.font = 'bold 38px sans-serif';
  ctx.fillText('Remote desktop', w * .21, h * .39);
  ctx.font = '25px sans-serif'; ctx.fillText('Simulated session', w * .21, h * .48);
}

const mock = `const testParams = new URLSearchParams(location.search);
${desktopFrame.toString()}
${paintDemoDesktop.toString()}
if (testParams.has('standaloneOrientation')) {
  const originalMatchMedia = window.matchMedia.bind(window);
  const standalone = Object.assign(new EventTarget(), { matches: true });
  window.matchMedia = query => query === '(display-mode: standalone)'
    ? standalone : originalMatchMedia(query);
  window.orientationCalls = [];
  const scenario = testParams.get('standaloneOrientation');
  if (testParams.has('afterPwaUpdate')) {
    window.__rdStartupHealth = { updated: true, controller: new AbortController(), response: Promise.resolve(undefined) };
  }
  const needsFullscreen = scenario === 'fullscreen';
  Object.defineProperty(document, 'fullscreenEnabled', { value: needsFullscreen });
  if (needsFullscreen) {
    let fullscreen = null;
    const change = element => {
      fullscreen = element;
      standalone.matches = !element;
      standalone.dispatchEvent(new MediaQueryListEvent('change', { matches: standalone.matches }));
      document.dispatchEvent(new Event('fullscreenchange'));
    };
    Object.defineProperty(document, 'fullscreenElement', { get: () => fullscreen });
    Element.prototype.requestFullscreen = async function () {
      window.orientationCalls.push('fullscreen');
      if (window.denyFullscreen || !navigator.userActivation.isActive) throw new TypeError('Fullscreen denied');
      change(this);
    };
    document.exitFullscreen = async () => change(null);
  }
  window.rejectOrientationLock = scenario === 'denied';
  window.orientationUnavailable = scenario === 'unavailable';
  Object.defineProperties(window.screen.orientation, {
    lock: { value: scenario === 'unsupported' ? undefined : async mode => {
      window.orientationCalls.push(mode);
      if (window.orientationUnavailable) throw new DOMException('Unavailable', 'NotSupportedError');
      if (needsFullscreen && !document.fullscreenElement) {
        throw new DOMException('Fullscreen required', 'SecurityError');
      }
      if (window.rejectOrientationLock) throw new DOMException('Lock denied', 'SecurityError');
      if (window.delayOrientationLock) await new Promise(resolve => { window.finishOrientationLock = resolve; });
    } },
    unlock: { value: () => { window.orientationCalls.push('unlock'); } },
  });
}
const captureSplash = new MutationObserver(() => {
  const indicator = document.querySelector('#app-splash .rd-spinner');
  if (!indicator) return;
  const style = getComputedStyle(indicator);
  window.splashBorder = [style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor];
  window.splashScheme = getComputedStyle(document.documentElement).colorScheme;
  captureSplash.disconnect();
});
captureSplash.observe(document, { childList: true, subtree: true });
if (location.protocol === 'http:') {
  if (!testParams.has('preservePrefs')) localStorage.removeItem('rd_web_prefs');
  if (!testParams.has('preserveVault')) {
    const vaults = ${JSON.stringify(vaults)};
    const vault = testParams.has('forceRelay') ? vaults.relay
      : testParams.has('checkLocale') ? vaults.emptyInput
      : testParams.has('mobileUx') ? vaults.mobile
      : vaults.desktop;
    localStorage.setItem('rd_web_vault_v1', vault);
  }
}
if (testParams.has('mobileUx')) {
  localStorage.setItem('rd_web_locale', testParams.get('feedbackLocale') ?? 'zh');
  localStorage.removeItem('rd_web_display_prefs');
}
window.sent = [];
const tokenTest = new URLSearchParams(location.search).has('tokenTest');
const webRtcTest = new URLSearchParams(location.search).has('webRtcTest');
window.openedConnections = [];
if (tokenTest || webRtcTest) {
  const browserFetch = window.fetch.bind(window);
  window.fetch = (input, options) => input === '/api/health'
    ? Promise.resolve(Response.json({ authRequired: tokenTest, webRtcEnabled: webRtcTest && !testParams.has('noWebRtcCapability'),
        supportsRelayPreference: testParams.has('noWebRtcCapability') }))
    : browserFetch(input, options);
}
${gatewayAuthMock}
const BrowserSocket = window.WebSocket;
window.WebSocket = class extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  set onmessage(handler) {
    this.deliver = handler && (event => {
      handler(event);
      if (this.pathname !== '/ws' || typeof event.data !== 'string') return;
      const msg = JSON.parse(event.data);
      const login = msg.type === 'status' && msg.state === 'live';
      if (login) this.live = true;
      if (!this.live || (!login && msg.type !== 'peer' && msg.type !== 'display')) return;
      const index = msg.display ?? msg.currentDisplay ?? 0;
      const size = msg.displays?.[index] ?? msg;
      const demo = ${Boolean(process.env.RUSTDESK_UX_SCREENSHOT_DIR)} && testParams.has('checkLocale');
      handler({ data: desktopFrame(size.width ?? 1280, size.height ?? (testParams.has('mobileUx') ? 800 : 720), index,
        demo ? paintDemoDesktop : undefined) });
    });
  }
  get onmessage() { return this.deliver; }
  constructor(url, protocols) {
    super();
    this.pathname = new URL(url, location.href).pathname;
    if (this.pathname !== '/ws' && !(webRtcTest && this.pathname === '/ws/webrtc')) {
      return new BrowserSocket(url, protocols);
    }
    window.openedConnections.push(this.pathname);
    if (this.pathname === '/ws') window.sessionSocket = this;
    this.readyState = 0;
    setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 10);
  }
  send(data) {
    const message = JSON.parse(data);
    if (this.pathname === '/ws/webrtc') {
      if (message.type === 'offer') {
        window.webRtcOffer = message;
        window.rejectWebRtcOffer = (reason = 'Incompatible ID server') => this.onmessage?.({
          data: JSON.stringify(typeof reason === 'string' ? { type: 'error', message: reason } : { type: 'error', ...reason }),
        });
      }
      return;
    }
    window.sent.push(message);
    if (message.type === 'ping') setTimeout(() => this.onmessage?.({ data: JSON.stringify({
      type: 'pong', seq: message.seq, clientTs: message.clientTs, serverTs: Date.now(),
      gatewayVideo: { queuedBytes: 131072, droppedFrames: 42, recovering: window.gatewayRecovering === true },
    }) }), 10);
    if (message.type === 'connect') setTimeout(() => {
      if (window.nextConnectFailure) {
        const failure = window.nextConnectFailure;
        window.nextConnectFailure = undefined;
        this.onmessage?.({ data: JSON.stringify(failure) });
        this.close();
        return;
      }
      if (new URLSearchParams(location.search).has('requireToken') || (tokenTest && !window.authenticated())) {
        this.onmessage?.({ data: JSON.stringify({ type: 'status', state: 'error', detail: 'gateway token required' }) });
        return;
      }
      const connected = () => {
        for (const reply of [
          { type: 'peer', platform: new URLSearchParams(location.search).get('platform') ?? 'Windows',
            ...(testParams.has('noWebRtcCapability') && { route: message.preferRelay ? 'relay' : 'direct' }),
            hostname: 'Test host', fileTransferAllowed: testParams.has('mobileUx'), currentDisplay: 0, ...(testParams.has('keyboardDenied') && { keyboardAllowed: false }), displays: testParams.has('mobileUx')
              ? [{ x: 0, y: 0, width: 1280, height: 800, name: 'Demo display', online: true }] : [], privacyAllowed: true },
          { type: 'status', state: 'live' },
          { type: 'resolutions', display: 0, sizes: Array.from({length: 12}, (_, i) => ({width: 800+i*80, height: 600+i*50})) },
        ]) this.onmessage?.({ data: JSON.stringify(reply) });
      };
      if (webRtcTest && new URLSearchParams(location.search).has('holdGateway')) {
        window.finishGatewayConnect = connected;
      } else if (testParams.has('checkLocale')) {
        this.onmessage?.({ data: JSON.stringify({ type: 'status', state: 'connecting', detail: 'dialing the host' }) });
        window.finishLocalizedConnect = connected;
      } else if (window.holdFeedbackReconnect) {
        window.finishFeedbackReconnect = connected;
      } else connected();
    }, testParams.has('requireToken') ? 150 : 10);
  }
  close() { this.readyState = 3; this.onclose?.(new CloseEvent('close', { code: 1000, wasClean: true })); }
};`;
let navigation = 0;
async function connect(platform = 'Windows', diagnostics = false, mobileUx = false, standaloneOrientation = false, keyboardDenied = false, feedbackLocale) {
  const url = new URL(appUrl);
  url.searchParams.set('platform', platform);
  if (diagnostics) url.searchParams.set('diag', '1');
  if (mobileUx) url.searchParams.set('mobileUx', '1');
  if (standaloneOrientation) url.searchParams.set('standaloneOrientation', '1');
  if (keyboardDenied) url.searchParams.set('keyboardDenied', '1');
  if (feedbackLocale) url.searchParams.set('feedbackLocale', feedbackLocale);
  // Make repeated connects a new document, not a same-URL navigation that can
  // leave a live React session mounted after a viewport change.
  url.searchParams.set('nav', String(++navigation));
  const { errorText } = await cdp('Page.navigate', { url: url.href });
  assert.equal(errorText, undefined);
  try {
    await until('location.href === ' + JSON.stringify(url.href) + ' && window.sent && ' + select('screen-lock-password'));
  } catch (cause) {
    const state = await evaluate(`({ url: location.href, ready: document.readyState, sent: Boolean(window.sent),
      phase: window.__rd?.state, text: document.body?.innerText?.slice(0, 700) })`);
    throw new Error(`Connection page did not render after navigation: ${JSON.stringify(state)}; errors: ${JSON.stringify(browserErrors.slice(-3))}`, { cause });
  }
  await unlockScreen(evaluate, until);
  if (actionDelay) await delay(actionDelay);
  await evaluate(select('connect') + '.click()');
  await until(select('password-confirm-connect'));
  if (actionDelay) await delay(actionDelay);
  await evaluate(select('password-confirm-connect') + '.click()');
  await until(select('stage') + '.dataset.remoteActive === "true"');
}

async function click(x, y) {
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function clickButton(button) {
  const center = () => evaluate(`(() => {
    const rect = ${button}.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  if (actionDelay && desktopMenuActions.has(button)) {
    // Hover during the pause so the toolbar cannot auto-hide before the click.
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await center() });
    await delay(actionDelay);
  }
  const point = await center();
  await click(point.x, point.y);
}


// Wait for the intended viewport and the same reachable target on consecutive
// rendered frames. Sample once and dispatch one trusted click, never retry it.
async function settledDesktopTarget(button, width) {
  const deadline = Date.now() + 6_000;
  let last;
  do {
    last = await evaluate(`new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), 1000);
      const read = () => {
        const target = ${button};
        const stage = ${select('stage')};
        const rect = target?.getBoundingClientRect();
        const x = rect?.x + rect?.width / 2, y = rect?.y + rect?.height / 2;
        return { x, y, width: innerWidth, stage: stage?.getBoundingClientRect().width,
          hit: Boolean(target && target.contains(document.elementFromPoint(x, y))) };
      };
      requestAnimationFrame(() => {
        const first = read();
        requestAnimationFrame(() => {
          clearTimeout(timer);
          resolve({ first, next: read() });
        });
      });
    })`);
    if (!last) continue;
    const { first, next } = last;
    if ([first, next].every(p => p.hit && p.width === width && Math.abs(p.stage - width) < 1) &&
        Math.abs(first.x - next.x) < .5 && Math.abs(first.y - next.y) < .5) return next;
  } while (Date.now() < deadline);
  assert.fail('Desktop target did not settle after viewport resize: ' + button + ' ' + JSON.stringify(last));
}
async function clickDesktopAfterResize(button, width) {
  let point = await settledDesktopTarget(button, width);
  if (actionDelay && desktopMenuActions.has(button)) {
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await delay(actionDelay);
    point = await settledDesktopTarget(button, width);
  }
  await click(point.x, point.y);
}

async function openDesktopToolbar() {
  await until(select('session-handle'));
  await clickButton(select('session-handle'));
  await until(select('toolbar-open-menu'));
}

async function checkTopNotice(name) {
  await until(select(name));
  const position = await evaluate(`(() => {
    const notice = ${select(name)}.getBoundingClientRect();
    const stage = ${select('stage')}.getBoundingClientRect();
    const toolbar = ${select('desktop-toolbar')}?.getBoundingClientRect();
    return {
      centerOffset: notice.left + notice.width / 2 - (stage.left + stage.width / 2),
      gap: notice.top - (toolbar?.bottom ?? stage.top),
    };
  })()`);
  assert.ok(Math.abs(position.centerOffset) < 1, name + ' should be horizontally centered');
  assert.ok(position.gap >= 0 && position.gap <= 24, name + ' should sit at the top, clear of the toolbar');
}

async function checkSessionLock() {
  await connect('Windows', true);
  await openDesktopToolbar();
  await clickButton(select('toolbar-open-menu'));
  await until(select('session-menu'));
  await evaluate(select('menu-connections') + '.click()');
  await until(select('connection-panel'));

  // A separate document generates a real storage event. Wait for the last login write first.
  const changeStorage = reset => evaluate(`navigator.locks.request('rd_web_vault_v1', () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const storage = frame.contentWindow.localStorage;
    const key = 'rd_web_vault_v1';
    if (${reset}) storage.removeItem(key);
    else storage.setItem(key, storage.getItem(key) + ' ');
    frame.remove();
  })`);
  await changeStorage(false);
  const password = select('screen-lock-password');
  await until(`${password} && document.activeElement === ${password}`);
  assert.equal(await css(select('canvas'), 'visibility'), 'hidden');
  const remoteKeys = "window.sent.filter(msg => msg.type === 'key').length";
  const before = await evaluate(remoteKeys);
  for (const key of [{ key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, text: 'a' },
    { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }]) {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...key, text: '' });
  }
  assert.equal(await evaluate(`${password}?.value`), 'a', 'The lock owns typing and Escape');
  assert.equal(await evaluate(remoteKeys), before, 'No local password keys reach the remote desktop');
  await unlockScreen(evaluate, until, `!${select('screen-lock')} && !${select('connection-panel')}`);
  assert.equal(await css(select('canvas'), 'visibility'), 'visible');

  assert.ok(await evaluate('document.activeElement === ' + select('capture')), 'Unlock restores desktop IME capture');

  // Remove the record while offline. Returning online must not reuse the previous request.
  await evaluate(`Object.defineProperty(navigator,'onLine',{configurable:true,value:false});
    window.dispatchEvent(new Event('offline')); window.sessionSocket.close()`);
  await until(select('auto-reconnect-status'));
  await changeStorage(true);
  await until(`${select('peer-id')} && !${select('auto-reconnect-status')} && !${select('screen-lock-now')}`);
  await evaluate("delete navigator.onLine; window.dispatchEvent(new Event('online'))");
  await delay(150);
  assert.equal(await evaluate("window.sent.filter(msg => msg.type === 'connect').length"), 1);
  assert.equal(await evaluate(select('peer-id') + '.value'), '');
}

async function checkDesktopClipboard() {
  await connect();
  await openDesktopToolbar();
  const uploads = "window.sent.filter(e => e.type === 'clipboard').map(e => e.text)";
  const pasteKeys = "window.sent.filter(e => e.type === 'key' && e.chr === 'v' && e.action === 'down')";
  const clipboardTip = select('clipboard-tip');
  const emptyTip = `/没有可用的文本|No text is available/.test(${select('session-tip')}?.textContent)`;
  const receiveText = text => evaluate(`window.sessionSocket.onmessage({
    data: JSON.stringify({ type: 'clipboard', text: ${JSON.stringify(text)} })
  })`);
  const paste = async () => {
    for (const type of ['keyDown', 'keyUp']) {
      await cdp('Input.dispatchKeyEvent', { type, key: 'v', code: 'KeyV', modifiers: 2, windowsVirtualKeyCode: 86 });
    }
  };
  await evaluate(`
    window.writes = [];
    navigator.permissions.query = async () => ({ state: 'granted' });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      readText: async () => 'initial',
      writeText: async text => { window.writes.push(text); },
    } });
  `);
  assert.match(await evaluate(select('toolbar-clipboard') + '.title'), /后续连接|future connections/i);
  await clickButton(select('toolbar-clipboard'));
  await until(uploads + '.length === 1');
  await evaluate("navigator.clipboard.readText = async () => { throw new DOMException('Denied', 'NotAllowedError'); }");
  await paste();
  await until(`/剪贴板权限|clipboard permissions/.test(${select('session-tip')}?.textContent)`);
  assert.equal(await evaluate(pasteKeys + '.length'), 0, 'Denied reads cannot paste old remote contents');
  await evaluate('navigator.clipboard.readText = () => new Promise(resolve => { window.finishRead = resolve; })');
  await paste();
  await until(`/读取剪贴板超时|clipboard timed out/.test(${select('session-tip')}?.textContent)`);
  await evaluate("window.finishRead('late')");
  assert.equal(await evaluate(pasteKeys + '.length'), 0, 'Timed-out reads cannot replay paste');
  assert.deepEqual(await evaluate(uploads), ['initial']);
  await evaluate("navigator.clipboard.readText = async () => 'new copy'");
  await paste();
  await until(pasteKeys + '.length === 1');
  assert.deepEqual(await evaluate(uploads), ['initial', 'new copy']);

  // Start an automatic read, then open the local connection manager before it resolves.
  await evaluate(`
    window.finishRead = null;
    navigator.clipboard.readText = () => new Promise(resolve => { window.finishRead = resolve; });
    window.dispatchEvent(new Event('focus'));
  `);
  await until('window.finishRead');
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(select('session-menu'));
  await evaluate(select('menu-connections') + '.click()');
  await until(select('connection-panel'));
  await evaluate(`
    navigator.clipboard.readText = async () => 'private local copy';
    window.dispatchEvent(new Event('focus'));
    window.sessionSocket.onmessage({ data: JSON.stringify({ type: 'clipboard', text: 'remote copy' }) });
  `);
  await evaluate(select('main-topbar') + '.querySelector("button").click()');
  await until(select('connection-panel') + ' === null');
  await evaluate("window.finishRead('stale copy')");
  assert.deepEqual(await evaluate(uploads), ['initial', 'new copy']);
  assert.deepEqual(await evaluate('window.writes'), []);
  await evaluate("navigator.clipboard.readText = async () => 'resumed'; window.dispatchEvent(new Event('focus'))");
  await until(uploads + '.length === 3');
  assert.deepEqual(await evaluate(uploads), ['initial', 'new copy', 'resumed']);

  // With only an image on the clipboard, readText returns an empty string.
  await evaluate(`
    window.binaryClipboardCalls = [];
    navigator.clipboard.readText = async () => '';
    navigator.clipboard.read = async () => { window.binaryClipboardCalls.push('read'); return []; };
    navigator.clipboard.write = async () => { window.binaryClipboardCalls.push('write'); };
  `);
  await paste();
  await until(emptyTip);
  assert.deepEqual(await evaluate(uploads), ['initial', 'new copy', 'resumed']);
  assert.equal(await evaluate(pasteKeys + '.length'), 1, 'An image-only clipboard must not paste stale remote contents');

  // The empty read invalidates the last sync. A new copy of the same remote text must reach this device.
  await receiveText('resumed');
  await receiveText('resumed');
  assert.deepEqual(await evaluate('window.writes'), ['resumed'], 'Restore the text once, then ignore its echo');
  await evaluate(`
    window.sessionSocket.onmessage({ data: JSON.stringify({ type: 'clipboard', image: 'iVBORw0KGgo=' }) });
  `);
  await receiveText('remote text');
  assert.deepEqual(await evaluate('window.writes'), ['resumed', 'remote text']);

  // A remote image is filtered out by the gateway. Only an explicit paste should resend unchanged text.
  await evaluate(`
    navigator.clipboard.readText = async () => { window.readOnReturn = true; return 'remote text'; };
    window.dispatchEvent(new Event('focus'));
  `);
  await until('window.readOnReturn');
  assert.deepEqual(await evaluate(uploads), ['initial', 'new copy', 'resumed'], 'Do not echo text on focus');
  const beforePaste = await evaluate('window.sent.length');
  await paste();
  await until(pasteKeys + '.length === 2');
  assert.deepEqual(await evaluate(`window.sent.slice(${beforePaste})
    .filter(e => e.type === 'clipboard' || (e.type === 'key' && e.chr === 'v' && e.action === 'down'))
    .map(e => e.type === 'clipboard' ? e.text : 'V')`), ['remote text', 'V'], 'Refresh the clipboard before pasting');

  // A successful retry with no text should dismiss the read prompt without sending anything.
  await evaluate(`
    navigator.clipboard.readText = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
    window.dispatchEvent(new Event('focus'));
  `);
  await until(clipboardTip);
  await evaluate("navigator.clipboard.readText = async () => ''");
  await clickButton(clipboardTip + '.querySelector("button")');
  await until(`${clipboardTip} === null && ${emptyTip}`);
  assert.deepEqual(await evaluate(uploads), ['initial', 'new copy', 'resumed', 'remote text']);

  // An empty local paste must leave a pending remote copy available for retry.
  await evaluate("navigator.clipboard.writeText = async () => { throw new DOMException('Denied', 'NotAllowedError'); }");
  await receiveText('waiting');
  await until(clipboardTip);
  await paste();
  assert.equal(await evaluate(pasteKeys + '.length'), 2);
  await evaluate('navigator.clipboard.writeText = async text => { window.writes.push(text); }');
  await clickButton(clipboardTip + '.querySelector("button")');
  await until(clipboardTip + ' === null');
  assert.deepEqual(await evaluate('window.writes'), ['resumed', 'remote text', 'waiting']);
  assert.deepEqual(await evaluate('window.binaryClipboardCalls'), [], 'Clipboard sync must use text APIs only');

  const toggle = select('toolbar-clipboard');
  const setPermission = allowed => evaluate(`window.sessionSocket.onmessage({
    data: JSON.stringify({ type: 'permissions', privacyAllowed: true, clipboardAllowed: ${allowed} })
  })`);
  await setPermission(false);
  await until(`${toggle}?.disabled`);
  assert.ok(await evaluate(toggle + '.getAttribute("aria-description")'));
  assert.ok(await evaluate(toggle + '.title.includes(' + toggle + '.getAttribute("aria-description"))'));
  const consent = "JSON.parse(localStorage.getItem('rd_web_display_prefs')).clipboardSyncEnabled";
  assert.equal(await evaluate(consent), true, 'Host permission does not revoke local consent');
  const deniedUploads = await evaluate(uploads);
  const deniedWrites = await evaluate('window.writes');
  await receiveText('not permitted');
  await evaluate("window.dispatchEvent(new Event('focus'))");
  await delay(120);
  assert.deepEqual(await evaluate(uploads), deniedUploads);
  assert.deepEqual(await evaluate('window.writes'), deniedWrites);
  await setPermission(true);
  await until(`${toggle}?.disabled === false`);
  assert.equal(await evaluate(toggle + '.getAttribute("aria-pressed")'), 'true',
    'Restoring permission reflects the persisted opt-in without changing it');

  const leave = async () => {
    if (!await evaluate(`Boolean(${select('toolbar-disconnect')})`)) await openDesktopToolbar();
    await clickButton(select('toolbar-disconnect'));
    await until(select('confirm-action-submit'));
    await clickButton(select('confirm-action-submit'));
    await until("window.__rd?.state === 'idle' && " + select('peer-id'));
    await evaluate(select('mobile-open-settings') + '.click()');
    await until(select('settings-opt-sync-clipboard'));
  };
  const globalSync = select('settings-opt-sync-clipboard');
  await leave();
  assert.equal(await evaluate(globalSync + '.checked'), true, 'Session opt-in is visible in global settings');
  await evaluate(globalSync + '.click()');
  await until(`!${globalSync}.checked && !${consent}`);
  const reconnect = async peerId => {
    await evaluate(select('mobile-settings-back') + '.click()');
    await until(select('connect'));
    await evaluate(`(() => {
      const input = ${select('peer-id')};
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(peerId)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evaluate(select('connect') + '.click()');
    await until(select('password-confirm-connect'));
    await evaluate(select('password-confirm-connect') + '.click()');
    await until("window.__rd?.state === 'live'");
    assert.equal(await evaluate("window.sent.filter(e => e.type === 'connect').at(-1).peerId"), peerId);
    await openDesktopToolbar();
    await until(toggle);
  };
  await reconnect('765432109');
  assert.equal(await evaluate(toggle + '.getAttribute("aria-pressed")'), 'false', 'Global disable applies to another device');
  assert.equal(await evaluate(toggle + '.disabled'), false, 'Local opt-out is not a host capability denial');
  await leave();
  await evaluate(globalSync + '.click()');
  await until(`${globalSync}.checked && ${consent}`);
  await reconnect(profile.peerId);
  assert.equal(await evaluate(toggle + '.getAttribute("aria-pressed")'), 'true', 'Global opt-in applies on returning to the first device');
  await clickButton(toggle);
  await until(`${toggle}.getAttribute('aria-pressed') === 'false' && !${consent}`);
  await leave();
  assert.equal(await evaluate(globalSync + '.checked'), false, 'Session opt-out is reflected in global settings after disconnect');
  console.log('Clipboard preference: one persisted opt-in controls global settings and live sessions; host permission remains independent.');
}

async function checkDesktopSessionView() {
  await connect('Windows', false, true);
  await openDesktopToolbar();
  await evaluate(`(() => {
    let fullscreen = null;
    const change = el => {
      fullscreen = el;
      document.dispatchEvent(new Event('fullscreenchange'));
    };
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fullscreen });
    ${select('stage')}.requestFullscreen = async function () { change(this); };
    document.exitFullscreen = async () => change(null);
  })()`);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 700, height: 800, deviceScaleFactor: 1, mobile: false });
  for (const type of ['keyDown', 'keyUp']) {
    await cdp('Input.dispatchKeyEvent', { type, key: 'F', code: 'KeyF', modifiers: 11, windowsVirtualKeyCode: 70 });
  }
  await until('document.fullscreenElement === ' + select('stage'));
  assert.equal(await evaluate("window.sent.some(e => e.type === 'key')"), false);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await until('window.__rdView?.width === 1280');
  await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 500, y: 300, deltaX: 0, deltaY: -120, modifiers: 1 });
  await until('window.__rdView?.scale > 1');
  const zoomed = await evaluate('window.__rdView');
  assert.ok(zoomed.panX < 0 && zoomed.panY < 0);
  await evaluate('window.sessionSocket.close()');
  await until(select('auto-reconnect-status'));
  await evaluate("window.dispatchEvent(new Event('online'))");
  await until("window.__rd?.state === 'live' && window.sent.filter(e => e.type === 'connect').length === 2");
  assert.deepEqual(await evaluate('window.__rdView'), zoomed, 'Retry keeps the current zoom and pan');
  assert.equal(await evaluate('document.fullscreenElement === ' + select('stage')), true);
  if (!await evaluate('Boolean(' + select('toolbar-disconnect') + ')')) await openDesktopToolbar();
  await clickButton(select('toolbar-disconnect'));
  await until(select('confirm-action-submit'));
  await clickButton(select('confirm-action-submit'));
  await until("window.__rd?.state === 'idle' && !document.fullscreenElement");
  await until(select('peer-id'));
  assert.equal(await evaluate(select('screen-lock')), null, 'Disconnecting returns to the unlocked home');
  await evaluate(`(() => {
    const input = ${select('peer-id')};
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '765432109');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate(select('connect') + '.click()');
  await until(select('password-confirm-connect'));
  await evaluate(select('password-confirm-connect') + '.click()');
  await until("window.__rd?.state === 'live'");
  assert.equal(await evaluate("window.sent.filter(e => e.type === 'connect').at(-1).peerId"), '765432109');
  assert.deepEqual(await evaluate('window.__rdView'), { scale: 1, panX: 0, panY: 0, width: 1280, height: 800 },
    'A new desktop in the same tab starts with its configured default view');
}

async function checkDesktopIdle() {
  await connect('Windows', false, true);
  await until("window.__rd?.state === 'live'");
  await evaluate(`(() => {
    let time = Date.now();
    Date.now = () => time;
    let focused = true;
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => focused });
    window.setFocusAfter = (ms, value) => {
      time += ms;
      focused = value;
      window.dispatchEvent(new Event(value ? 'focus' : 'blur'));
    };
    window.sessionSocket.onmessage({data:JSON.stringify({
      type:'peer', hostname:'Demo', platform:'Windows', version:'1.5.5', currentDisplay:1,
      displays:[0,1].map(index=>({index, x:0, y:0, width:1280, height:800, online:true}))
    })});
  })()`);
  const focus = (ms, focused) => evaluate(`window.setFocusAfter(${ms}, ${focused})`);
  const events = "window.sent.filter(m=>['quality','captureDisplay','refresh'].includes(m.type))";
  const connects = "window.sent.filter(m=>m.type==='connect').length";
  await until("window.sent.some(m=>m.type==='followWindow')");
  const before = await evaluate(events + '.length');
  const media = () => evaluate(events + '.slice(' + before + ')');
  await evaluate(`window.originalTimeout = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => window.originalTimeout(fn, ms === 10_000 ? 20 : ms, ...args)`);
  await focus(0, false);
  await until("window.sent.some(m=>m.type==='keepAlive')");
  await evaluate('window.setTimeout = window.originalTimeout');
  await focus(29_999, true);
  assert.deepEqual(await media(), [], 'short app switches keep full video');
  await focus(0, false);
  await focus(30_000, false);
  await focus(150_000, false);
  await checkTopNotice('desktop-paused');
  await focus(1, false);
  assert.deepEqual(await media(), [{ type: 'quality', fps: 5 }, { type: 'captureDisplay', display: null }]);
  // The focus event can precede visibility, and hasFocus() may lag until the
  // next frame. Playback must resume without any further window events.
  await evaluate(`(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    window.setFocusAfter(1, true);
    delete document.visibilityState;
    const actualFocus = document.hasFocus;
    Object.defineProperty(document, 'hasFocus', { value: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hasFocus', { value: actualFocus });
  })()`);
  await until(select('desktop-paused') + ' === null');
  assert.deepEqual((await media()).slice(2), [
    { type: 'captureDisplay', display: 1 }, { type: 'quality', fps: 60 }, { type: 'refresh' },
  ]);
  await focus(0, false);
  await evaluate('window.sessionSocket.close()');
  await until(select('auto-reconnect-status'));
  await evaluate("window.dispatchEvent(new Event('online'))");
  await until(`/返回此窗口/.test(${select('auto-reconnect-status')}?.textContent)`);
  assert.equal(await evaluate(connects), 1);
  await focus(1000, true);
  await until("window.__rd?.state === 'live' && " + connects + ' === 2');
  // The default mock reports no version. Avoid sending it newer display controls.
  const captures = "window.sent.filter(m=>m.type==='captureDisplay').length";
  const subscribed = await evaluate(captures);
  await evaluate(`Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'))`);
  await focus(180_000, false);
  await until(select('desktop-paused'));
  assert.equal(await evaluate(captures), subscribed);
  await evaluate('delete document.visibilityState');
  await focus(720_000, true);
  await until(select('resume-desktop'));
  assert.equal(await evaluate('window.sessionSocket.readyState'), 3);
  assert.equal(await evaluate("window.sent.at(-1).type"), 'disconnect');
  await evaluate("window.dispatchEvent(new Event('online'))");
  await evaluate(select('resume-desktop') + '.click()');
  await until(select('password-confirm-connect'));
  assert.equal(await evaluate(connects), 2, 'idle release requires normal login without a saved password');
  await evaluate(select('password-confirm-connect') + '.click()');
  await until("window.__rd?.state === 'live' && " + connects + ' === 3');
  await focus(0, false);
  await evaluate('window.sessionSocket.close()');
  await until(select('auto-reconnect-status'));
  await evaluate("window.dispatchEvent(new Event('online'))");
  await focus(900_000, true);
  await until(select('resume-desktop'));
  await delay(100);
  assert.equal(await evaluate(connects), 3, 'an overdue suspended retry never resumes');
  await evaluate(select('resume-desktop') + '.click()');
  await until(select('password-confirm-connect'));
  await evaluate(select('password-confirm-connect') + '.click()');
  await until("window.__rd?.state === 'live' && " + connects + ' === 4');
  // Every login succeeds, but only a sustained connection replenishes the budget.
  let requests = 4;
  for (const attempt of [1, 2, 1, 2, 3, 4, 5]) {
    await focus(requests === 6 ? 120_000 : 55_000, true);
    await evaluate('window.sessionSocket.close()');
    // Countdown and dialing have different localized wording but report the same retry budget.
    await until(`(() => {
      const status = ${select('auto-reconnect-status')}?.textContent ?? '';
      return status.includes('(${attempt}/5)') || status.includes('第 ${attempt} 次尝试，共 5 次') ||
        status.includes('Attempt ${attempt} of 5');
    })()`);
    await evaluate("window.dispatchEvent(new Event('online'))");
    await until("window.__rd?.state === 'live' && " + connects + ' === ' + ++requests);
  }
  await evaluate('window.sessionSocket.close()');
  await until(select('error-action-retry'));
  assert.equal(await evaluate(select('auto-reconnect-status')), null);
  await evaluate("window.dispatchEvent(new Event('online'))");
  await delay(100);
  assert.equal(await evaluate(connects), requests);
  console.log('Desktop idle: heartbeat, FPS, pause, display restore, retry limits and idle release verified.');
}

async function checkDesktopAllWindows() {
  const button = select('toolbar-all-windows');
  const keys = "window.sent.filter(e => e.type === 'key')";
  const setPlatform = platform => evaluate(`window.sessionSocket.onmessage({data:JSON.stringify({
    type:'peer', platform:${JSON.stringify(platform)}, hostname:'Test host', currentDisplay:0, displays:[], privacyAllowed:true
  })})`);
  await connect('Windows');
  await openDesktopToolbar();
  await until(button);
  assert.match(await evaluate(button + '.title'), /Win\+Tab/);
  let before = await evaluate(keys + '.length');
  await clickButton(button);
  await until(keys + '.length === ' + (before + 4));
  assert.deepEqual(await evaluate(keys + '.slice(' + before + ').map(e => ({ action: e.action, control: e.control, modifiers: e.modifiers }))'), [
    { action: 'down', control: 'Meta', modifiers: ['Meta'] },
    { action: 'down', control: 'Tab', modifiers: ['Meta'] },
    { action: 'up', control: 'Tab', modifiers: ['Meta'] },
    { action: 'up', control: 'Meta', modifiers: ['Meta'] },
  ]);

  await setPlatform('Mac OS');
  await until(`(${button})?.title.includes('Control+↑')`);
  before = await evaluate(keys + '.length');
  await clickButton(button);
  await until(keys + '.length === ' + (before + 4));
  assert.deepEqual(await evaluate(keys + '.slice(' + before + ').map(e => ({ action: e.action, mode: e.mode, rawCode: e.rawCode, modifiers: e.modifiers }))'), [
    { action: 'down', mode: 'map', rawCode: 0x3b, modifiers: ['Control'] },
    { action: 'down', mode: 'map', rawCode: 0x7e, modifiers: ['Control'] },
    { action: 'up', mode: 'map', rawCode: 0x7e, modifiers: ['Control'] },
    { action: 'up', mode: 'map', rawCode: 0x3b, modifiers: ['Control'] },
  ]);

  await setPlatform('Linux');
  await until(`(${button})?.title.includes('Super')`);
  before = await evaluate(keys + '.length');
  await clickButton(button);
  await until(keys + '.length === ' + (before + 2));
  assert.deepEqual(await evaluate(keys + '.slice(' + before + ').map(e => ({ action: e.action, control: e.control }))'), [
    { action: 'down', control: 'Meta' },
    { action: 'up', control: 'Meta' },
  ]);

  await cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 800, deviceScaleFactor: 1, mobile: false });
  await clickDesktopAfterResize(select('toolbar-open-menu'), 320);
  await until(select('session-menu') + ' && ' + button);
  before = await evaluate(keys + '.length');
  await clickDesktopAfterResize(button, 320);
  await until(select('session-menu') + ' === null && ' + keys + '.length === ' + (before + 2));
  assert.deepEqual(await evaluate(keys + '.slice(' + before + ').map(e => ({ action: e.action, control: e.control }))'), [
    { action: 'down', control: 'Meta' },
    { action: 'up', control: 'Meta' },
  ]);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  console.log('Desktop all-windows action: Windows/macOS/Linux chords and narrow desktop menu verified.');
}

async function checkMobileAllWindowsExcluded() {
  const button = select('toolbar-all-windows');
  await connect('Windows', false, true);
  await until(select('mobile-dock-expand'));
  await tapElement(select('mobile-dock-expand'));
  await until(select('mobile-dock'));
  assert.equal(await evaluate(button), null, 'Mobile dock must not render all-windows button');
  await tapElement(select('dock-menu'));
  await until(select('session-menu'));
  assert.equal(await evaluate(button), null, 'Mobile actions menu must not render all-windows button');
  console.log('Mobile all-windows exclusion: dock and actions menu omit toolbar-all-windows.');
}

async function checkHostKeyboardPermission() {
  const activeInputs = "window.sent.filter(e => ['mouse','key','text'].includes(e.type))";
  const banner = select('host-control-denied');
  const board = select('softbar');
  const keyboardAction = select('toolbar-virtual-keyboard');
  const allWindowsAction = select('toolbar-all-windows');
  const permission = async keyboardAllowed => {
    const msg = { type: 'permissions', privacyAllowed: true, clipboardAllowed: true,
      ...(keyboardAllowed !== undefined && { keyboardAllowed }) };
    await evaluate('window.sessionSocket.onmessage({data:' + JSON.stringify(JSON.stringify(msg)) + '})');
  };
  const key = (type, key, code) => cdp('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) });
  await connect();
  await openDesktopToolbar();
  await clickButton(keyboardAction);
  await until(board);
  await click(600, 270);
  await key('keyDown', 'a', 'KeyA');
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: 600, y: 270, button: 'left', buttons: 1, clickCount: 1 });
  await until(activeInputs + ".some(e => e.type === 'key' && e.action === 'down' && e.chr === 'a')");
  const deniedStart = await evaluate(activeInputs + '.length');
  await permission(false);
  await until(banner + ' && !' + board);
  assert.match(await evaluate(banner + '.textContent'), /被控端已关闭控制权限|Remote device disabled input/);
  await key('keyUp', 'a', 'KeyA');
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 600, y: 270, button: 'left', buttons: 0, clickCount: 1 });
  await click(600, 270);
  await key('keyDown', 'b', 'KeyB');
  await key('keyUp', 'b', 'KeyB');
  await permission(undefined);
  await delay(100);
  assert.equal(await evaluate(activeInputs + '.length'), deniedStart, 'No remote input, including stale key/mouse releases, leaves a denied session');
  assert.ok(await evaluate('Boolean(' + banner + ')'), 'Unrelated permissions do not restore host input');
  if (!await evaluate('Boolean(' + select('desktop-toolbar') + ')')) await openDesktopToolbar();
  assert.equal(await evaluate(keyboardAction), null);
  assert.equal(await evaluate(allWindowsAction), null);
  assert.equal(await evaluate(select('toolbar-remote-ime')), null);
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(select('session-view-only-toggle'));
  assert.equal(await evaluate(select('menu-lock')), null);
  assert.equal(await evaluate(banner), null, 'While the menu is open the denial is explained inside it');
  assert.match(await evaluate(select('session-menu') + '.innerText'), /被控端已关闭控制权限|Remote device disabled input/);
  assert.equal(await evaluate(select('session-view-only-toggle') + '.checked'), false, 'Host denial must not change the local preference');
  await evaluate(select('session-view-only-toggle') + '.click()');
  await permission(true);
  await until(banner + ' === null && ' + select('view-only-banner'));
  if (!await evaluate('Boolean(' + select('desktop-toolbar') + ')')) await openDesktopToolbar();
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(select('session-view-only-toggle'));
  assert.equal(await evaluate(select('session-view-only-toggle') + '.checked'), true, 'Host grant must not clear local view-only');
  await evaluate(select('session-view-only-toggle') + '.click()');
  await until(select('session-menu') + ' === null');
  await click(600, 270);
  await key('keyDown', 'c', 'KeyC');
  await key('keyUp', 'c', 'KeyC');
  await until(activeInputs + ".some(e => e.type === 'key' && e.action === 'down' && e.chr === 'c')");
  await connect('Windows', false, false, false, true);
  await until(banner);
  await openDesktopToolbar();
  assert.equal(await evaluate(keyboardAction), null, 'An initial denial never offers a keyboard');
  assert.equal(await evaluate(allWindowsAction), null, 'An initial denial never offers all-windows');
  const initialDeniedStart = await evaluate(activeInputs + '.length');
  await click(600, 270);
  await key('keyDown', 'd', 'KeyD');
  await key('keyUp', 'd', 'KeyD');
  assert.equal(await evaluate(activeInputs + '.length'), initialDeniedStart);
  await connect();
  await openDesktopToolbar();
  assert.ok(await evaluate('Boolean(' + keyboardAction + ') && Boolean(' + allWindowsAction + ') && !' + banner), 'A new session with an older peer starts without stale denial');
  console.log('Host control permission: initial denial, revoke, local view-only, grant, legacy peer and input isolation verified.');
}

async function checkRemoteActionConfirm() {
  const dialog = select('confirm-action-dialog');
  await until(dialog);
  const geometry = await evaluate(`(() => {
    const dialog = ${dialog};
    const buttons = [...dialog.querySelectorAll('button')];
    const cancel = dialog.querySelector('footer button');
    return {
      remote: dialog.hasAttribute('data-remote-action-confirm'),
      count: buttons.length,
      cancelFocused: document.activeElement === cancel,
      noOverflow: dialog.scrollWidth <= dialog.clientWidth,
      targetsReachable: buttons.every(button => {
        const r = button.getBoundingClientRect();
        return r.width >= 44 && r.height >= 44 && button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }),
    };
  })()`);
  assert.deepEqual(geometry, {
    remote: true, count: 2, cancelFocused: true, noOverflow: true, targetsReachable: true,
  }, 'Remote confirmations have a single safe cancel action and reachable operation buttons');
}

async function checkCustomShortcuts() {
  const settings = select('soft-shortcut-toggle');
  const picker = select('soft-shortcut-settings');
  const editor = select('soft-shortcut-editor');
  const add = select('soft-custom-add');
  const preview = select('soft-custom-preview') + '.textContent';
  const key = value => `${editor}.querySelector('[data-shortcut-key="${value}"]')`;
  const modifier = value => `${editor}.querySelector('[data-shortcut-modifier="${value}"]')`;
  const saved = id => `${select('soft-key-strip')}.querySelector('[data-key-feedback="shortcut-${id}"]')`;
  const scrollTo = async target => {
    await evaluate(`${target}.scrollIntoView({ block:'nearest', inline:'nearest' })`);
    await waitForPaint();
  };
  const inputs = "window.sent.filter(e => ['key', 'text', 'mouse', 'clipboard'].includes(e.type))";
  const storage = 'rd_web_soft_function_keys';
  await openMobileTestTab();
  await cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: true });
  await connect('Windows', false, true);
  const original = await evaluate(`localStorage.getItem('${storage}')`);
  await evaluate(`localStorage.removeItem('${storage}')`);
  await tapElement(select('capsule-keyboard'));
  await until('document.activeElement === ' + select('soft-input'));
  await evaluate(`Object.defineProperty(visualViewport, 'height', { value: 304, configurable: true });
    visualViewport.dispatchEvent(new Event('resize'))`);
  await until(select('stage') + '.offsetHeight === 304');
  const before = await evaluate(inputs);
  await tapElement(settings);
  await tapElement(select('soft-custom-open'));
  await until(editor);
  assert.ok(await evaluate(`${add}.disabled && document.activeElement === ${select('soft-input')}`));
  await cdp('Input.insertText', { text: 'local' });
  await press('Enter', 13);
  await cdp('Input.imeSetComposition', { text: 'ci', selectionStart: 2, selectionEnd: 2 });
  await press('Escape', 27);
  assert.ok(await evaluate(`Boolean(${editor})`), 'Escape during composition belongs to the IME');
  await cdp('Input.insertText', { text: '词' });
  await evaluate(`(() => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'local paste');
    document.activeElement.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  })()`);
  assert.equal(await evaluate(select('soft-input') + '.value'), '');
  await tapElement(modifier('Shift'));
  await tapElement(modifier('Control'));
  assert.equal(await evaluate(add + '.disabled'), true);
  await scrollTo(key('F12'));
  await tapElement(key('F12'));
  assert.equal(await evaluate(preview), 'Ctrl+Shift+F12');
  assert.ok(await evaluate(`${editor}.getBoundingClientRect().bottom <= visualViewport.height`));
  await tapElement(add);
  await until(picker);
  const custom = saved('Control-Shift:F12');
  assert.equal(await evaluate(custom + '.textContent'), 'Ctrl+Shift+F12');
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.${storage}).at(-1)`), { key: 'F12', modifiers: ['Control', 'Shift'] });
  await cdp('Input.imeSetComposition', { text: 'ji', selectionStart: 2, selectionEnd: 2 });
  await tapElement(select('soft-keyboard-switch'));
  assert.ok(await evaluate(`${picker} && document.activeElement === ${select('soft-input')}`),
    'A blocked keyboard switch must not dismiss the local picker before composition ends');
  await cdp('Input.insertText', { text: '记' });
  assert.equal(await evaluate(select('soft-input') + '.value'), '');
  await tapElement(settings);
  assert.deepEqual(await evaluate(inputs), before, 'The native IME, Enter, paste and editor controls all stay local');
  await tapElement(custom);
  assert.deepEqual((await evaluate(inputs)).slice(before.length).map(e => [e.action, e.control]), [
    ['down','Control'], ['down','Shift'], ['down','F12'], ['up','F12'], ['up','Shift'], ['up','Control'],
  ]);
  await tapElement(select('soft-keyboard-switch'));
  await evaluate(`delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize'))`);
  await until(select('virtual-keyboard') + ' && !' + select('virtual-keyboard') + '.inert');
  await tapElement(settings);
  await until(`${picker}?.contains(document.activeElement)`);
  await press('KeyB', 66, 0, 'b');
  await tapElement(select('soft-custom-open'));
  await tapElement(modifier('Control'));
  await tapElement(modifier('Shift'));
  await cdp('Emulation.setSafeAreaInsetsOverride', { insets: { left: 44, right: 32, bottom: 21 } });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 568, height: 320, deviceScaleFactor: 1, mobile: true,
    screenOrientation: { type: 'landscapePrimary', angle: 90 } });
  await until(`(() => {
    const panel = ${editor}, rect = panel.getBoundingClientRect(), list = panel.querySelector('.soft-editor-list');
    return rect.left >= 44 && rect.right <= 536 && rect.top >= 0 && rect.bottom <= 299 &&
      list.clientWidth === list.scrollWidth && list.clientHeight >= 120;
  })()`);
  await waitForPaint();
  await swipePanelUp(`${editor}.querySelector('.soft-editor-list')`);
  assert.equal(await evaluate(preview), 'Ctrl+Shift+…', 'Swiping over the key grid keeps the pending modifiers');
  await scrollTo(key('F12'));
  await tapElement(key('F12'));
  assert.equal(await evaluate(preview), 'Ctrl+Shift+F12');
  assert.equal(await evaluate(add + '.disabled'), true, 'Modifier order cannot create a duplicate');
  await tapElement(select('soft-custom-preview'));
  await press('KeyK', 75, 2, 'k');
  assert.equal(await evaluate(preview), 'Ctrl+K', 'A phone keyboard can record a chord after tapping the preview');
  await tapElement(add);
  await until(`${picker}?.contains(document.activeElement)`);
  await evaluate(`${picker}.querySelector('[data-remove-key="Control:k"]').focus()`);
  await press('Space', 32, 0, ' ');
  await until(`!${saved('Control:k')} && ${picker}?.contains(document.activeElement)`);
  await press('KeyH', 72, 0, 'h');
  assert.equal(await evaluate(inputs + '.length'), before.length + 6, 'External keyboard input stays in the phone picker after deletion');
  await tapElement(settings);
  await until('!' + picker);
  await press('KeyH', 72, 0, 'h');
  assert.deepEqual((await evaluate(inputs)).slice(before.length + 6).map(e => [e.action, e.chr]),
    [['down', 'h'], ['up', 'h']], 'Closing the picker by touch resumes the external keyboard');
  await closeTestTab();

  await openTestTab();
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await connect('Mac OS');
  await openDesktopToolbar();
  await clickButton(select('toolbar-virtual-keyboard'));
  await until(custom);
  const keyboardBounds = `${select('softbar')}.getBoundingClientRect().toJSON()`;
  const beforeEditing = await evaluate(keyboardBounds);
  assert.equal(await evaluate(custom + '.textContent'), 'Ctrl+Shift+F12', 'Explicit modifiers survive a reload and remote OS change');
  await clickButton(settings);
  await clickButton(select('soft-custom-open'));
  await until(`${editor}?.contains(document.activeElement)`);
  assert.ok(await evaluate(`(() => {
    const list = ${editor}.querySelector('.soft-editor-list');
    return list.scrollWidth === list.clientWidth && list.scrollHeight === list.clientHeight;
  })()`), 'A desktop with room for all keys should not hide function or navigation keys below the fold');
  const baseline = await evaluate(inputs);
  await press('Tab', 9, 8);
  assert.ok(await evaluate(`document.activeElement === ${key('Delete')}`));
  await press('Tab', 9);
  assert.ok(await evaluate(`document.activeElement === ${select('soft-custom-back')}`));
  await press('Delete', 46, 3);
  assert.equal(await evaluate(add + '.disabled'), true, 'Windows secure attention cannot be added on macOS');
  await clickButton(select('soft-custom-preview'));
  await press('KeyS', 83, 2, 's');
  assert.equal(await evaluate(preview), 'Ctrl+S');
  await evaluate(`${add}.focus()`);
  await press('F12', 123, 10);
  await waitForPaint();
  assert.ok(await evaluate(`${add}.disabled && ${editor}.contains(document.activeElement)`),
    'Recording an existing shortcut while Add has focus keeps the editor active');
  await press('KeyK', 75, 5, 'k');
  assert.equal(await evaluate(preview), 'Option+Command+K');
  await clickButton(add);
  await until(picker);
  assert.deepEqual(await evaluate(keyboardBounds), beforeEditing, 'Adding a shortcut restores the floating keyboard bounds');
  await clickButton(settings);
  await until('document.activeElement === ' + select('capture'));
  assert.deepEqual(await evaluate(inputs), baseline, 'Recording a hardware shortcut must not execute it');
  await clickButton(saved('Alt-Meta:k'));
  assert.deepEqual((await evaluate(inputs)).slice(baseline.length).map(e => [e.action, e.mode, e.rawCode]), [
    ['down','map',0x3a], ['down','map',0x37], ['down','map',0x28],
    ['up','map',0x28], ['up','map',0x37], ['up','map',0x3a],
  ]);
  const desktopSize = (width, height) => cdp('Emulation.setDeviceMetricsOverride',
    { width, height, deviceScaleFactor: 1, mobile: false });
  await desktopSize(320, 320);
  await waitForPaint();
  await clickButton(settings);
  await clickButton(select('soft-custom-open'));
  await until(`${editor}?.contains(document.activeElement)`);
  await scrollTo(key('F7'));
  await clickButton(key('F7'));
  assert.ok(await evaluate(`(() => {
    const list = ${editor}.querySelector('.soft-editor-list');
    const visible = button => {
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    };
    return list.scrollWidth === list.clientWidth && list.clientHeight >= 160 &&
      visible(${select('soft-custom-back')}) && visible(${add}) && visible(${key('F7')});
  })()`), 'A short floating editor keeps its controls and scrolled keys reachable');
  await press('Escape', 27);
  await until(picker);
  const remove = `${picker}.querySelector('[data-shortcut-option="Control-Shift:F12"]')`;
  await scrollTo(remove);
  await evaluate(`${remove}.focus()`);
  assert.ok(await evaluate(`${picker}.scrollTop > 0`));
  await press('Space', 32, 0, ' ');
  assert.equal(await evaluate(custom), null);
  assert.ok(await evaluate(`(() => {
    const active = document.activeElement, rect = active.getBoundingClientRect();
    return ${picker}.contains(active) && active.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  })()`), 'After removing a scrolled shortcut the next focused action must be visible');
  await desktopSize(1280, 800);
  await waitForPaint();
  await press('KeyZ', 90, 0, 'z');
  // Browsers can move focus to the document or restore the hidden IME input
  // when a local control disappears. Neither may resume the remote keyboard.
  await evaluate('document.activeElement.blur()');
  await press('KeyB', 66, 0, 'b');
  await evaluate(select('capture') + '.focus()');
  await cdp('Input.insertText', { text: '本地' });
  await press('KeyV', 86, 2, 'v');
  assert.equal(await evaluate(inputs + '.length'), baseline.length + 6);
  await scrollTo(select('soft-custom-open'));
  await clickButton(select('soft-custom-open'));
  await press('Escape', 27);
  await until(`${picker}?.contains(document.activeElement)`);
  await clickButton(select('soft-custom-open'));
  await press('KeyL', 76, 2, 'l');
  const beforeDrag = await evaluate(keyboardBounds);
  const grip = await evaluate(select('keyboard-drag-handle') + '.getBoundingClientRect().toJSON()');
  const start = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
  const end = { x: start.x + 70, y: start.y - 64 };
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', buttons: 1, clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...end, button: 'left', buttons: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', clickCount: 1 });
  assert.ok(await evaluate(`${editor}?.contains(document.activeElement)`), 'Dragging the floating keyboard must keep the draft open');
  assert.equal(await evaluate(preview), 'Ctrl+L');
  const moved = await evaluate(keyboardBounds);
  assert.deepEqual([moved.x - beforeDrag.x, moved.y - beforeDrag.y], [70, -64], 'The editor tracks the pointer');
  await evaluate(`window.sessionSocket.onmessage({data: JSON.stringify({type:'permissions',keyboardAllowed:false})})`);
  await until('!' + select('softbar'));
  assert.equal(await evaluate(`JSON.parse(localStorage.${storage}).some(item => ['F12','l'].includes(item.key))`), false);
  assert.equal(await evaluate(inputs + '.length'), baseline.length + 6, 'Revoking input discards an unsaved chord');
  await evaluate(`window.sessionSocket.onmessage({data: JSON.stringify({type:'permissions',keyboardAllowed:true})})`);
  await until('document.activeElement === ' + select('capture'));
  await press('KeyQ', 81, 0, 'q');
  assert.deepEqual((await evaluate(inputs)).slice(baseline.length + 6).map(e => [e.type, e.action]),
    [['key', 'down'], ['key', 'up']], 'Closing the editor on permission loss must not block later remote input');
  if (!await evaluate(`Boolean(${select('desktop-toolbar')})`)) await openDesktopToolbar();
  await clickButton(select('toolbar-virtual-keyboard'));
  await until(settings);
  await evaluate(settings + '.focus()');
  await press('Space', 32, 0, ' ');
  await until(`${picker}?.contains(document.activeElement)`);
  await press('Escape', 27);
  await until(`!${picker} && document.activeElement === ${settings}`);
  assert.equal(await evaluate(inputs + '.length'), baseline.length + 8, 'Keyboard navigation returns to the toolbar without sending Escape');
  await evaluate(original === null ? `localStorage.removeItem('${storage}')` : `localStorage.setItem('${storage}', ${JSON.stringify(original)})`);
  await closeTestTab();
  console.log('Custom shortcuts: local mobile IME, rotation, duplicate prevention, macOS recording, persistence, releases and revocation verified.');
}

async function checkMobileSecureAttention() {
  await connect('Windows', false, true);
  const board = select('softbar');
  const confirm = select('confirm-action-dialog');
  const keys = "window.sent.filter(e => e.type === 'key')";
  await evaluate(`(() => {
    const viewport = window.visualViewport;
    let height = viewport.height;
    Object.defineProperty(viewport, 'height', { get: () => height });
    window.setCadViewportHeight = next => {
      height = next;
      viewport.dispatchEvent(new Event('resize'));
    };
  })()`);
  const fullHeight = await evaluate('window.visualViewport.height');
  await until(select('capsule-keyboard'));
  await tapElement(select('capsule-keyboard'));
  await until(board + '?.dataset.keyboardMode === "system"');
  await evaluate(`window.setCadViewportHeight(${fullHeight - 260})`);
  await until(select('stage') + '?.dataset.keyboardAvoiding === "true"');
  const before = await evaluate(keys + '.length');
  await tapElement(select('soft-mod-ctrl'));
  await tapElement(select('soft-mod-alt'));
  await until('document.activeElement === ' + select('soft-input'));
  // Native Delete with latched Ctrl and Alt must not emit ordinary keys or repeat SAS.
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
  await until(confirm);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46, autoRepeat: true });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
  assert.equal(await evaluate(keys + '.length'), before);
  await evaluate(`window.setCadViewportHeight(${fullHeight})`);
  await until(board + ' === null');
  await checkRemoteActionConfirm();
  await tapElement(select('confirm-action-submit'));
  await until(confirm + ' === null');
  await until(keys + '.length === ' + (before + 2));
  assert.deepEqual(await evaluate(keys + '.slice(' + before + ').map(e => [e.action,e.control])'), [['down','CtrlAltDel'],['up','CtrlAltDel']]);
  console.log('Mobile native keyboard: latched CAD, held Delete and confirmation survives keyboard dismissal.');
}

async function checkSecureAttentionShortcut() {
  const keyboard = select('toolbar-virtual-keyboard');
  const board = select('softbar');
  const picker = select('soft-shortcut-settings');
  const preset = `${picker}.querySelector('[data-shortcut-option="Alt-Control:Delete"]')`;
  const deleteChoice = `${picker}.querySelector('[data-shortcut-option=":Delete"]')`;
  const button = `Array.from(${select('soft-key-strip')}?.querySelectorAll('button') ?? []).find(el => el.textContent.trim() === 'Ctrl+Alt+Del')`;
  const keys = "window.sent.filter(e => e.type === 'key')";
  const confirm = select('confirm-action-dialog');
  const storageKey = 'rd_web_soft_function_keys';
  const openKeyboard = async () => {
    if (!await evaluate('Boolean(' + select('desktop-toolbar') + ')')) await openDesktopToolbar();
    await until(keyboard);
    await clickButton(keyboard);
    await until(board);
  };
  const permission = allowed => evaluate(`window.sessionSocket.onmessage({data: JSON.stringify({type:'permissions',keyboardAllowed:${allowed},privacyAllowed:true,clipboardAllowed:true})})`);
  const platform = name => evaluate(`window.sessionSocket.onmessage({data: JSON.stringify({type:'peer',platform:${JSON.stringify(name)},currentDisplay:0,displays:[],hostname:'Test host',privacyAllowed:true})})`);
  await connect('Windows');
  const oldStorage = await evaluate(`localStorage.getItem('${storageKey}')`);
  await openKeyboard();
  await clickButton(select('soft-shortcut-toggle'));
  await until(preset);
  if (!await evaluate('Boolean(' + button + ')')) {
    await evaluate(preset + '.click()');
  }
  assert.equal(await evaluate(preset + '.getAttribute("aria-pressed")'), 'true');
  const deleteSelected = await evaluate(deleteChoice + '.getAttribute("aria-pressed")') === 'true';
  if (!deleteSelected) await evaluate(deleteChoice + '.click()');
  await clickButton(select('soft-shortcut-toggle'));
  await until(button);
  const before = await evaluate(keys + '.length');
  await evaluate(button + '.click()');
  await checkRemoteActionConfirm();
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(confirm + ' === null');
  assert.equal(await evaluate(keys + '.length'), before, 'CAD cancellation sends no keys');

  await evaluate(button + '.click()');
  await checkRemoteActionConfirm();
  await evaluate(select('confirm-action-submit') + '.click()');
  await until(confirm + ' === null');
  await until(keys + '.length === ' + (before + 2));
  assert.deepEqual(await evaluate(keys + '.slice(' + before + ').map(e => [e.action,e.control])'),
    [['down','CtrlAltDel'],['up','CtrlAltDel']], 'One dedicated command, never raw Ctrl/Alt/Delete');

  // Manually latched Ctrl + Alt + Del follows the same dedicated path, even with remote IME.
  await evaluate(select('soft-mod-ctrl') + '.click()');
  await evaluate(select('soft-mod-alt') + '.click()');
  await evaluate(`${select('soft-key-strip')}.querySelector('[data-function-key="Delete"]').click()`);
  await checkRemoteActionConfirm();
  await evaluate(select('confirm-action-submit') + '.click()');
  await until(keys + '.length === ' + (before + 4));
  assert.deepEqual(await evaluate(keys + '.slice(' + (before+2) + ').map(e=>[e.action,e.control])'), [['down','CtrlAltDel'],['up','CtrlAltDel']]);

  // Other combinations are unchanged and must neither open confirmation nor send SAS.
  await evaluate(select('soft-mod-ctrl') + '.click()');
  await evaluate(`${select('soft-key-strip')}.querySelector('[data-function-key="Delete"]').click()`);
  await until(keys + '.length === ' + (before+8));
  assert.deepEqual(await evaluate(keys + '.slice(' + (before+4) + ').map(e=>[e.action,e.control])'),
    [['down','Control'],['down','Delete'],['up','Delete'],['up','Control']]);
  assert.equal(await evaluate(confirm), null);

  // A platform change invalidates a pending confirmation and hides the saved Windows command.
  await evaluate(button + '.click()');
  await until(confirm);
  await platform('Mac OS');
  await until(confirm + '===null && !(' + button + ')');
  assert.equal(await evaluate(keys + '.length'), before + 8);
  await evaluate(select('soft-shortcut-toggle') + '.click()');
  await until(picker);
  assert.equal(await evaluate(preset), null);
  await evaluate(select('soft-shortcut-toggle') + '.click()');
  await platform('Windows');
  await until(button);
  await evaluate(button + '.click()');
  await until(confirm);
  await permission(false);
  await until(confirm + '===null && !' + board);
  assert.equal(await evaluate(keys + '.length'), before + 8, 'Revoked input cancels pending SAS');
  await permission(true);
  await openKeyboard();
  await until(button);
  assert.equal(await evaluate(confirm), null);
  await evaluate(select('soft-hide') + '.click()');
  await until(board + '===null');
  if (!await evaluate('Boolean(' + select('desktop-toolbar') + ')')) await openDesktopToolbar();
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(select('session-view-only-toggle'));
  await evaluate(select('session-view-only-toggle') + '.click()');
  await until(select('toolbar-open-menu'));
  assert.equal(await evaluate(keyboard), null, 'View-only cannot open a SAS shortcut');
  assert.equal(await evaluate(keys + '.length'), before+8);
  await evaluate(`localStorage.${oldStorage === null ? 'removeItem(' + JSON.stringify(storageKey) + ')' : 'setItem(' + JSON.stringify(storageKey) + ',' + JSON.stringify(oldStorage) + ')'}`);
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(select('session-view-only-toggle'));
  await evaluate(select('session-view-only-toggle') + '.click()');
  console.log('Windows secure attention shortcut: optional picker, confirmation, exact chord, permission and platform changes verified.');
}

async function checkCompactDesktopActions() {
  await connect();
  await openDesktopToolbar();
  const allowInput = allowed => evaluate(`window.sessionSocket.onmessage({data:JSON.stringify({
    type:'permissions', keyboardAllowed:${allowed}, clipboardAllowed:true, privacyAllowed:true
  })})`);
  const sentKeys = "window.sent.filter(e => e.type === 'key' || e.type === 'text')";
  const initialKeys = await evaluate(sentKeys);
  const badge = select('live-connection-badge');
  const resize = width => cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate(select('toolbar-all-windows') + '.focus()');
  await allowInput(false);
  await until(`!${select('toolbar-all-windows')} && document.activeElement === ${badge}`);
  await allowInput(true);
  await until(select('toolbar-all-windows'));
  assert.ok(await evaluate('document.activeElement === ' + badge), 'Granting input keeps the toolbar focused');
  await evaluate(select('toolbar-audio') + '.focus()');
  await resize(520);
  await until(`document.activeElement === ${badge} && !${select('toolbar-audio')}.offsetWidth`);
  await press('KeyX', 88, 0, 'x');
  await clickButton(select('toolbar-open-menu'));
  await until(select('toolbar-remote-ime') + '?.offsetWidth');
  await evaluate(select('toolbar-remote-ime') + '.focus()');
  await resize(1280);
  await until(`document.activeElement === ${select('session-close')} && !${select('toolbar-remote-ime')}.offsetWidth`);
  await press('Tab', 9);
  assert.ok(await evaluate('document.activeElement === ' + select('menu-tab-control')));
  await press('Escape', 27);
  await until(`!${select('session-menu')} && document.activeElement === ${select('capture')}`);
  assert.deepEqual(await evaluate(sentKeys), initialKeys, 'Responsive changes keep local toolbar keystrokes off the host');
  await evaluate("window.sessionSocket.onmessage({ data: JSON.stringify({ type: 'restartPermission', allowed: true }) })");
  await clickButton(select('toolbar-open-menu'));
  await until(select('session-menu'));
  assert.doesNotMatch(await evaluate(select('session-menu') + '.textContent'), /重启设备|Restart device/i);
  for (const id of ['session-reverse-scroll', 'session-modifier-mapping', 'menu-toolbar-pin']) {
    assert.equal(await evaluate(select(id)), null);
  }
  assert.ok(await evaluate('Boolean(' + select('disconnect') + ')'));
  assert.equal(await evaluate(select('menu-files')), null);
  assert.doesNotMatch(await evaluate(select('session-menu') + '.innerText'), /远程声音|剪贴板|Remote audio|Clipboard|Ctrl\+Alt\+Del/i);
  assert.deepEqual(await evaluate(`Array.from(${select('session-menu')}.querySelectorAll('.session-menu-footer button'), e => e.dataset.testid)`),
    ['menu-lock', 'disconnect']);
  await clickButton(select('menu-diagnostics'));
  await until(select('diagnostic-overlay') + ' && !' + select('session-menu'));
  await clickButton(select('diag-close'));
  if (!await evaluate('Boolean(' + select('desktop-toolbar') + ')')) await openDesktopToolbar();
  await clickButton(select('toolbar-open-menu'));
  await until(select('session-menu'));
  const keys = control => `window.sent.filter(e => e.type === 'key' && e.control === '${control}')`;
  const lockAction = `Array.from(${select('session-menu')}.querySelectorAll('button'))
    .find(button => /^(Lock device|锁定设备)$/.test(button.textContent.trim()))`;
  await clickButton(select('menu-lock'));
  await checkRemoteActionConfirm();
  await allowInput(false);
  await until('!' + select('confirm-action-dialog') + ' && !' + select('menu-lock'));
  await until('document.activeElement === ' + select('session-close'));
  await press('Tab', 9);
  assert.ok(await evaluate('document.activeElement === ' + select('menu-tab-control')),
    'Losing the focused lock action keeps the desktop menu usable');
  await allowInput(true);
  await until(select('menu-lock'));
  assert.equal(await evaluate(select('confirm-action-dialog')), null, 'Granting control cannot revive a cancelled lock');
  assert.deepEqual(await evaluate(keys('LockScreen')), []);
  for (const [action, control] of [[lockAction, 'LockScreen']]) {
    const before = await evaluate(keys(control) + '.length');
    await evaluate(action + '.click()');
    await checkRemoteActionConfirm();
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await until(select('confirm-action-dialog') + ' === null');
    assert.equal(await evaluate(keys(control) + '.length'), before, 'Escape cancels without sending a remote key');
    await until(select('session-menu'));
    await evaluate(action + '.click()');
    await checkRemoteActionConfirm();
    await evaluate(select('confirm-action-submit') + '.click()');
    await until(select('confirm-action-dialog') + ' === null');
    await until(keys(control) + '.length === ' + (before + 2));
    assert.deepEqual(await evaluate(keys(control) + '.slice(' + before + ').map(e => e.action)'), ['down', 'up'],
      'Confirming sends the intended remote key exactly once');
    if (!await evaluate('Boolean(' + select('desktop-toolbar') + ')')) await openDesktopToolbar();
    await evaluate(select('toolbar-open-menu') + '.click()');
    await until(select('session-menu'));
  }
  const disconnects = "window.sent.filter(e => e.type === 'disconnect').length";
  const before = await evaluate(disconnects);
  await evaluate(select('disconnect') + '.click()');
  await checkRemoteActionConfirm();
  await evaluate(select('confirm-action-dialog') + '.querySelector("footer button").click()');
  await until(select('confirm-action-dialog') + ' === null');
  assert.equal(await evaluate(disconnects), before, 'Cancel preserves the connected session');
  await evaluate(select('disconnect') + '.click()');
  await checkRemoteActionConfirm();
  await evaluate(select('confirm-action-submit') + '.click()');
  await until("window.__rd?.state === 'idle'");
  assert.equal(await evaluate(disconnects), before + 1, 'Confirm disconnect sends exactly one disconnect');
  console.log('Remote action confirmations: safe initial focus, touch targets, Escape/cancel and explicit remote actions verified.');
}

async function openTestTab() {
  const newTab = await fetch(`${debuggerUrl}/json/new?about:blank`, { method: 'PUT' });
  assert.ok(newTab.ok, 'Chrome must allow creating a test tab');
  tab = await newTab.json();
  socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
  socket.onmessage = onProtocolMessage;
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: mock });
}

async function openMobileTestTab() {
  await openTestTab();
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 740, deviceScaleFactor: 1, mobile: true });
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
}
async function closeTestTab() {
  if (!tab) return;
  socket?.close();
  const closed = await fetch(`${debuggerUrl}/json/close/${tab.id}`);
  assert.ok(closed.ok, 'Chrome must allow closing the test tab');
  tab = undefined;
}

async function assertDesktopMenuIcons(expectedPointer) {
  const measured = await evaluate(`(() => {
    const menu = ${select('session-menu')};
    const pointer = ['fine', 'coarse', 'none'].find(value => matchMedia('(pointer: ' + value + ')').matches);
    return { pointer, desktop: menu.classList.contains('sheet-menu'), tabs: [...menu.querySelectorAll('[role=tab]')].map(tab => {
      const svg = tab.querySelector('svg'), icon = svg.getBoundingClientRect(), rect = tab.getBoundingClientRect();
      return { id: tab.dataset.testid, width: icon.width, height: icon.height, target: rect.height,
        centerHit: tab.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)) };
    }) };
  })()`);
  if (expectedPointer) assert.equal(measured.pointer, expectedPointer);
  assert.equal(measured.desktop, true);
  assert.equal(measured.tabs.length, 2);
  assert.ok(measured.tabs.every(tab => tab.width === 18 && tab.height === 18 && tab.target >= 38 && tab.centerHit),
    'Desktop menu icons grow without reducing tab targets: ' + JSON.stringify(measured));
}

// A desktop layout is not synonymous with a fine pointer. Start only the
// small menu scenario with each real Blink capability; the shared browser
// still runs the entire session suite once with its platform defaults.
async function checkDesktopMenuIconCapabilities() {
  const sharedUrl = debuggerUrl;
  for (const [pointer, code, hover] of [['none', 1, 1], ['fine', 4, 2]]) {
    const chrome = await launchChrome([
      `--blink-settings=primaryPointerType=${code},availablePointerTypes=${code},primaryHoverType=${hover},availableHoverTypes=${hover}`,
    ], { headed: false });
    debuggerUrl = `http://127.0.0.1:${chrome.port}`;
    try {
      await openTestTab();
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await connect();
      await openDesktopToolbar();
      await clickButton(select('toolbar-open-menu'));
      await until(select('session-menu'));
      for (const theme of ['dark', 'light']) {
        await setSystemTheme(theme);
        await assertDesktopMenuIcons(pointer);
      }
    } finally {
      try { await closeTestTab(); } finally {
        debuggerUrl = sharedUrl;
        await chrome.close();
      }
    }
  }
  console.log('Desktop menu: pointer:none and pointer:fine keep identical 18px icons and at least 38px tab targets in both themes.');
}


// Simulate a delayed stage ResizeObserver callback (as on a busy renderer),
// while the browser's actual viewport and CSS toolbar layout have changed.
// The old pixel-position implementation jumps by half the viewport delta.
async function checkDesktopToolbarResize() {
  await openTestTab();
  try {
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const NativeObserver = window.ResizeObserver;
      window.holdDesktopStageResize = false;
      window.ResizeObserver = class extends NativeObserver {
        constructor(callback) {
          super((entries, observer) => {
            if (window.holdDesktopStageResize && entries.some(entry => entry.target.dataset.testid === 'stage')) {
              window.releaseDesktopStageResize = () => {
                window.holdDesktopStageResize = false;
                window.releaseDesktopStageResize = null;
                callback(entries, observer);
              };
              return;
            }
            callback(entries, observer);
          });
        }
      };
      window.desktopToolbarClicks = [];
      for (const name of ['pointerdown', 'pointerup', 'click']) document.addEventListener(name, event => {
        window.desktopToolbarClicks.push({ name, target: event.target.closest?.('[data-testid]')?.dataset.testid, trusted: event.isTrusted });
      }, true);
    })()` });
    await cdp('Emulation.setDeviceMetricsOverride', { width: 700, height: 800, deviceScaleFactor: 1, mobile: false });
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    await connect('Windows');
    await openDesktopToolbar();
    const toolbar = select('desktop-toolbar');
    const menu = select('toolbar-open-menu');
    const audio = select('toolbar-audio');
    const host = 'REMOTE - Integration Test Workstation with a very long device name';
    const inputs = "window.sent.filter(e => ['mouse','key','text','audio'].includes(e.type))";
    await evaluate(`window.sessionSocket.onmessage({data:JSON.stringify({
      type:'peer', platform:'Windows', hostname:${JSON.stringify(host)}, privacyAllowed:true, fileTransferAllowed:true,
      currentDisplay:0, displays:[0,1,2].map(index => ({index,x:index*1280,y:0,width:1280,height:800,online:true}))
    })}); window.sessionSocket.onmessage({data:JSON.stringify({type:'rtt',ms:135})})`);
    await until(select('toolbar-display-2'));
    await cdp('Input.dispatchMouseEvent', { type:'mouseWheel', x:350, y:400, modifiers:1, deltaX:0, deltaY:-120 });
    await until(select('toolbar-zoom-reset'));
    await evaluate(select('live-connection-badge') + '.focus()');
    const checkNoInput = async (before, audioPressed) => {
      assert.deepEqual(await evaluate(inputs), before, 'Local toolbar click cannot toggle sound or send remote input');
      await evaluate(select('session-close') + '.click()');
      await until(select('session-menu') + ' === null');
      if (!await evaluate('Boolean(' + toolbar + ')')) await openDesktopToolbar();
      assert.equal(await evaluate(audio + '.getAttribute("aria-pressed")'), audioPressed);
    };
    const audioPressed = await evaluate(audio + '.getAttribute("aria-pressed")');
    const before = await evaluate(inputs);
    await evaluate('window.desktopToolbarClicks.length = 0; window.holdDesktopStageResize = true');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await until('typeof window.releaseDesktopStageResize === "function"');
    // CSS is already 1280px wide but the app still has the old stage measurement.
    const point = await settledDesktopTarget(menu, 1280);
    const center = await evaluate(`(() => { const r = ${toolbar}.getBoundingClientRect(); return r.left+r.width/2; })()`);
    assert.ok(Math.abs(center - 640) <= 1, 'The centered toolbar must not retain a stale 700px viewport position');
    await evaluate('window.releaseDesktopStageResize()');
    const after = await settledDesktopTarget(menu, 1280);
    assert.ok(Math.abs(point.x - after.x) < .5 && Math.abs(point.y - after.y) < .5,
      'Releasing the delayed stage measurement must not move an already-visible menu control');
    await click(point.x, point.y);
    await until(select('session-menu'));
    assert.deepEqual(await evaluate('window.desktopToolbarClicks.slice(-3)'),
      ['pointerdown','pointerup','click'].map(name => ({ name, target:'toolbar-open-menu', trusted:true })),
      'A real resize-boundary click must hit the menu from press through release');
    await checkNoInput(before, audioPressed);

    // Use the real collapsed handle's drag gesture, then test the equivalent
    // 12px desktop clamp at both extremes, including single-row narrow toolbars.
    for (const side of ['left','right']) {
      await clickButton(select('toolbar-collapse'));
      const handle = select('session-handle');
      await until(handle);
      let handlePoint = await settledDesktopTarget(handle, 1280);
      await cdp('Input.dispatchMouseEvent', { type:'mouseMoved', x:handlePoint.x, y:handlePoint.y });
      handlePoint = await settledDesktopTarget(handle, 1280);
      await cdp('Input.dispatchMouseEvent', { type:'mousePressed', x:handlePoint.x, y:handlePoint.y, button:'left', buttons:1, clickCount:1 });
      const edgeX = side === 'left' ? 2 : 1278;
      await cdp('Input.dispatchMouseEvent', { type:'mouseMoved', x:edgeX, y:handlePoint.y, button:'left', buttons:1 });
      await cdp('Input.dispatchMouseEvent', { type:'mouseReleased', x:edgeX, y:handlePoint.y, button:'left', buttons:0, clickCount:1 });
      const ratio = side === 'left' ? .12 : .88;
      await until(`(() => { const h = ${handle}?.getBoundingClientRect(); return h && Math.abs(h.x+h.width/2-${ratio*1280})<=1; })()`);
      await openDesktopToolbar();
      await evaluate(select('live-connection-badge') + '.focus()');
      for (const width of [1280,1200,1199,1024,940,939,780,779,740,739,640,639,600,599,560,559,390,320,1280]) {
        await cdp('Emulation.setDeviceMetricsOverride', { width, height:800, deviceScaleFactor:1, mobile:false });
        await settledDesktopTarget(menu, width);
        const geometry = await evaluate(`(() => {
          const bar = ${toolbar}, rect=bar.getBoundingClientRect(), stage=${select('stage')}.getBoundingClientRect();
          const half=bar.offsetWidth/2, min=Math.min(stage.width/2,half+12), max=Math.max(stage.width/2,stage.width-half-12);
          const expected=stage.x+Math.min(max,Math.max(min,stage.width*${ratio}));
          const buttons=[...bar.querySelectorAll('button')].filter(button=>button.getClientRects().length).map(button=>{
            const b=button.getBoundingClientRect();
            return b.width>=38 && b.height>=38 && Math.abs(b.y+b.height/2-rect.y-rect.height/2)<1 &&
              [[b.x+b.width/2,b.y+b.height/2],[b.x+2,b.y+b.height/2],[b.right-2,b.y+b.height/2]]
                .every(([x,y])=>button.contains(document.elementFromPoint(x,y)));
          });
          return {center:rect.x+rect.width/2,expected,left:rect.left,right:rect.right,stageWidth:stage.width,buttons,
            scroll:bar.scrollWidth,client:bar.clientWidth};
        })()`);
        assert.ok(Math.abs(geometry.center-geometry.expected)<=1 && geometry.left>=-1 && geometry.right<=width+1 &&
          geometry.scroll<=geometry.client && geometry.buttons.every(Boolean),
          'Dragged toolbar keeps one centered row of reachable targets: '+side+' '+JSON.stringify(geometry));
        assert.equal(await evaluate(audio + '.offsetWidth > 0'), width >= 560);
        assert.equal(await evaluate(select('toolbar-display-2') + '.offsetWidth > 0'), width >= 740);
        if (width===320 || width===1280) {
          const prior = await evaluate(inputs);
          const pressed = await evaluate(audio + '.getAttribute("aria-pressed")');
          await clickDesktopAfterResize(menu,width);
          await until(select('session-menu'));
          if (width === 320) {
            assert.equal(await evaluate(`${select('menu-diagnostics')}.querySelector('bdi').title`), host);
            await checkMenuRowSpacing();
            for (const id of ['toolbar-audio','toolbar-virtual-keyboard','toolbar-all-windows','toolbar-remote-ime','toolbar-clipboard','toolbar-files']) {
              await settledDesktopTarget(select(id), width);
              assert.ok(await evaluate(`${select(id)}.innerText.trim().length > 0`), id + ' has a visible label in the narrow menu');
            }
            await clickButton(select('menu-tab-display'));
            await settledDesktopTarget(select('menu-display-2'), width);
            await evaluate(`window.sessionSocket.onmessage({data:JSON.stringify({
              type:'peer', platform:'Windows', hostname:${JSON.stringify(host)}, privacyAllowed:true, fileTransferAllowed:true,
              currentDisplay:0, displays:[0,1,2].map(index => ({index,x:index*1280,y:0,width:1280,height:800,
                name:'RemoteDisplayWithAnUnbrokenIdentifier'.repeat(2)+index,online:index!==1}))
            })})`);
            await until(select('menu-display-1') + '?.disabled');
            await checkMenuRowSpacing();
          }
          await checkNoInput(prior,pressed);
          await evaluate(select('live-connection-badge') + '.focus()');
        }
      }
    }
  } finally {
    await closeTestTab();
  }
  console.log('Desktop toolbar resize: delayed stage measurement, real menu hit, audio/input isolation and both dragged edges at 320–1280px verified.');
}

async function checkMousePanelCursor(left) {
  const cursor = select('remote-cursor');
  const fallback = select('mouse-panel-pointer');
  const bitmap = cursor + '.querySelector("canvas")';
  const marker = `getComputedStyle(${cursor}, '::before').content !== 'none'`;
  const receive = message => evaluate(`window.sessionSocket.onmessage({ data: JSON.stringify(${JSON.stringify(message)}) })`);
  const moveTo = x => receive({ type: 'cursor', x, y: 360 });
  const width = await evaluate(select('canvas') + '.width');
  const height = await evaluate(select('canvas') + '.height');
  await moveTo(width - 1);
  await until(fallback + '?.getScreenCTM().a < 0');
  await receive({ type: 'cursorShape', shape: {
    width: 16, height: 16, hotX: 0, hotY: 0, rgba: Buffer.alloc(16 * 16 * 4, 255).toString('base64'),
  } });
  await until(marker);
  await moveTo(320);
  assert.equal(await evaluate(marker), false, 'Remove the marker when the bitmap fits');
  await receive({ type: 'cursorShape', shape: { width: 1, height: 1, hotX: 0, hotY: 0, rgba: 'AAAAAA==' } });
  await until(marker);
  assert.equal(await evaluate(fallback), null, 'Transparent cursors keep a precise target without a second arrow');
  await moveTo(width - 1);

  // A horizontal resize cursor has its hotspot in the middle, unlike the fallback arrow.
  const rows = ['..#...#..', '.#.....#.', '#########', '.#.....#.', '..#...#..'];
  const rgba = Buffer.from([...rows.join('')].flatMap(c => [255, 255, 255, c === '#' ? 255 : 0])).toString('base64');
  await receive({ type: 'cursorShape', id: 'resize', shape: { width: 9, height: 5, hotX: 4, hotY: 2, rgba } });
  await until(bitmap + '?.width === 9');
  assert.equal(await evaluate(`${bitmap}.checkVisibility() && !${fallback}`), true, 'Show the remote resize cursor over the mouse panel');
  assert.ok(await evaluate(`new DOMMatrix(getComputedStyle(${cursor}).transform).a > 0`), 'Only the fallback may flip at the edge');
  await receive({ type: 'cursorShape', shape: null });
  await until(fallback + '?.getScreenCTM().a < 0');
  assert.equal(await evaluate(marker), false);

  // A smaller desktop can arrive before its first cursor position.
  await receive({ type: 'cursor', x: width - 1, y: height - 1 });
  await receive({ type: 'display', display: 0, width: 800, height: 600 });
  await until('window.__rd.width === 800 && window.__rd.cursorX === 799 && window.__rd.cursorY === 599');
  const beforeResizeClick = (await sent()).length;
  await tapElement(select('mouse-left'));
  const down = (await sent()).slice(beforeResizeClick).find(e => e.action === 'down');
  assert.deepEqual([down.x, down.y], [799, 599], 'The visible pointer and next click agree after shrinking');
  await receive({ type: 'display', display: 0, width, height });
  await until('window.__rd.width === ' + width);
  await moveTo(320);
  await receive({ type: 'cursorId', id: 'resize' });
  await until(bitmap + '?.getContext("2d").getImageData(4, 2, 1, 1).data[3] === 255');
  assert.match(await css(bitmap, 'filter'), /drop-shadow/, 'A white resize pointer remains visible on white');
  assert.equal(await evaluate(marker), false);
  const hotspot = await evaluate(`(() => {
    const rect = ${bitmap}.getBoundingClientRect();
    const screen = ${select('canvas')};
    const bounds = screen.getBoundingClientRect();
    return [Math.floor((rect.left + 4 * rect.width / 9 - bounds.left) * screen.width / bounds.width),
      Math.floor((rect.top + 2 * rect.height / 5 - bounds.top) * screen.height / bounds.height)];
  })()`);
  assert.deepEqual(hotspot, [320, 360], 'The resize hotspot stays on the window border');

  let [edgeX, edgeY] = hotspot;
  for (const locked of [false, true]) {
    const before = (await sent()).length;
    const start = locked ? { id: 1, x: 160, y: 370 } : left;
    if (locked) {
      await tapElement(select('mouse-lock'));
      await receive({ type: 'peer', platform: 'Windows', hostname: 'Test host', currentDisplay: 0,
        displays: [{ index: 0, x: 0, y: 0, width, height, name: 'Demo display', online: true }], privacyAllowed: true });
      assert.deepEqual(await evaluate('[window.__rd.cursorX, window.__rd.cursorY]'), [edgeX, edgeY],
        'A display list refresh must not recenter a locked drag');
    }
    await touch('touchStart', [start]);
    await moveTo(120);
    await touch('touchMove', [{ ...start, x: start.x + (locked ? -1 : 4) }]);
    await touch('touchEnd');
    if (locked) await tapElement(select('mouse-lock'));
    const drag = (await sent()).slice(before).filter(e => e.type === 'mouse');
    assert.deepEqual(drag.map(e => e.action), ['move', 'down', 'move', 'up']);
    assert.deepEqual([drag[1].button, drag[1].x, drag[1].y], ['left', edgeX, edgeY]);
    assert.deepEqual([drag[3].button, drag[3].x, drag[3].y], ['left', drag[2].x, edgeY]);
    const distance = (drag[3].x - edgeX) * (locked ? -1 : 1);
    assert.ok(distance > 0 && distance <= 4, 'A fine drag moves about one screen pixel without jumping');
    edgeX = drag[3].x;
  }
  await receive({ type: 'cursorShape', shape: null });
  await until(fallback);
}

async function checkMobileDiagnostics() {
  await connect('Mac OS', false, true, true);
  await until(select('mobile-dock-expand'));
  const panel = select('diagnostic-overlay');
  const badge = select('mobile-link-badge');
  const signal = select('mobile-link-signal');
  const inputs = "window.sent.filter(e => ['mouse', 'key', 'text'].includes(e.type))";
  const before = await evaluate(inputs);
  assert.deepEqual(await evaluate(`(() => {
    const surface = getComputedStyle(${badge}, '::before');
    return [surface.width, surface.height, ${signal}.offsetWidth, ${signal}.offsetHeight];
  })()`), ['64px', '32px', 44, 44]);
  assert.ok(Number(await css(badge, 'opacity')) < 1);
  const start = await evaluate(signal + '.getBoundingClientRect().toJSON()');
  await touch('touchStart', [{ x: start.left + 30, y: start.top + 22 }]);
  await touch('touchMove', [{ x: 150, y: 160 }]);
  await touch('touchMove', [{ x: 220, y: 250 }]);
  await touch('touchEnd');
  await until(badge + '.offsetLeft > 100 && ' + badge + '.offsetTop > 100');
  // Chrome can still route a touch to the old position until it paints the moved badge.
  await waitForPaint();
  const position = await evaluate(`[${badge}.offsetLeft, ${badge}.offsetTop]`);
  assert.equal(await evaluate(panel), null, 'Dragging the signal must not open the panel');
  await tapElement(signal);
  await until(panel + ' && ' + badge + '.hidden');
  assert.ok(await evaluate(`Boolean(${select('mobile-capsule')})`), 'Signal opens details without expanding the dock');
  assert.ok(await evaluate(`(() => {
    const r = ${panel}.querySelector('.diag-metrics').getBoundingClientRect();
    return ${panel}.contains(document.elementFromPoint(r.left + 30, r.top + 10));
  })()`), 'Touching metrics must not target the remote canvas');
  await tapElement(select('diag-close'));
  await until('!' + badge + '.hidden');
  assert.deepEqual(await evaluate(`[${badge}.offsetLeft, ${badge}.offsetTop]`), position);
  await tapElement(select('capsule-keyboard'));
  await until(select('soft-hide'));
  await tapElement(select('soft-hide'));
  await until(select('mobile-dock-expand'));
  assert.deepEqual(await evaluate(`[${badge}.offsetLeft, ${badge}.offsetTop]`), position, 'Keyboard preserves the badge position');
  // A keyboard or switch device can activate either badge button. Both disappear
  // when activated, so their focus must move before the next key reaches the page.
  const activate = async target => {
    await evaluate(`${target}.focus()`);
    await press('Space', 32, 0, ' ');
  };
  await activate(signal);
  await until('document.activeElement === ' + select('diag-close'));
  await press('KeyX', 88, 0, 'x');
  await press('Escape', 27);
  await until(`!${panel} && document.activeElement === ${signal}`);
  await press('Tab', 9);
  assert.ok(await evaluate('document.activeElement === ' + select('mobile-link-more')));
  await press('Space', 32, 0, ' ');
  await until(`${select('session-menu')}?.contains(document.activeElement)`);
  await activate(select('menu-lock'));
  await checkRemoteActionConfirm();
  const permit = allowed => evaluate(`window.sessionSocket.onmessage({ data: JSON.stringify({
    type:'permissions', keyboardAllowed:${allowed}, clipboardAllowed:true, privacyAllowed:true,
  }) })`);
  await permit(false);
  await until(`!${select('confirm-action-dialog')} && !${select('menu-lock')} && document.activeElement === ${select('session-audio')}`);
  await press('Tab', 9);
  assert.ok(await evaluate('document.activeElement === ' + select('session-clipboard-sync')));
  await permit(true);
  await until(select('menu-lock'));
  await evaluate(select('disconnect') + '.focus()');
  await press('Tab', 9);
  assert.ok(await evaluate('document.activeElement === ' + select('dock-keyboard')), 'The last panel action returns to the mobile dock');
  await press('Tab', 9, 8);
  assert.ok(await evaluate('document.activeElement === ' + select('disconnect')), 'Reverse navigation returns to the panel');
  await activate(select('menu-diagnostics'));
  await until('document.activeElement === ' + select('diag-close'));
  await press('Escape', 27);
  await until(`!${panel} && document.activeElement === ${signal}`);
  await press('Tab', 9);
  await press('Tab', 9);
  assert.ok(await evaluate('document.activeElement === ' + select('dock-keyboard')), 'Tab from the badge returns to the open dock');
  await permit(false);
  await until(`!${select('dock-keyboard')} && document.activeElement === ${select('dock-display')}`);
  await press('Tab', 9);
  assert.ok(await evaluate(`${select('mobile-dock')}.contains(document.activeElement)`));
  await permit(true);
  await until(select('dock-keyboard'));
  await activate(select('dock-collapse'));
  await until('document.activeElement === ' + select('mobile-dock-expand'));
  await press('KeyX', 88, 0, 'x');
  await activate(select('mobile-dock-expand'));
  await until('document.activeElement === ' + select('dock-keyboard'));
  await activate(select('dock-display'));
  await until(`${select('session-menu')}?.contains(document.activeElement)`);
  await evaluate(select('fps-select') + '.focus()');
  await press('ArrowDown', 40);
  await until(list);
  await press('Escape', 27);
  await until(`!${list} && document.activeElement === ${select('fps-select')}`);
  await press('Escape', 27);
  await until(`!${select('session-menu')} && ${select('mobile-dock-expand')}`);
  assert.deepEqual(await evaluate(inputs), before, 'Navigating the signal, menus and confirmations stays on the phone');
  await waitForPaint();
  await tapElement(select('mobile-link-more'));
  await until(select('session-menu') + '?.dataset.panel === "actions"');
  assert.deepEqual(await evaluate(inputs), before, 'Badge taps and drags stay local');
  assert.equal(await evaluate(select('menu-files')), null);
  assert.equal(await evaluate(select('session-view-only-toggle')), null);
  await tapElement(select('menu-diagnostics'));
  await until(panel + ' && !' + select('session-menu'));
  assert.deepEqual(await evaluate(inputs), before, 'Opening connection details from the session menu stays local');
  const rotate = async (width, height, reversed = false) => {
    const insets = width > height
      ? { left: reversed ? 32 : 44, top: 0, right: reversed ? 44 : 32, bottom: 21 }
      : { left: 0, top: 59, right: 0, bottom: 34 };
    const screenOrientation = width <= height ? { type: 'portraitPrimary', angle: 0 }
      : reversed ? { type: 'landscapeSecondary', angle: 270 } : { type: 'landscapePrimary', angle: 90 };
    await cdp('Emulation.setSafeAreaInsetsOverride', { insets });
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, mobile: true, deviceScaleFactor: 1, screenOrientation });
    await until(`(() => {
      const { left, top, right, bottom } = ${JSON.stringify(insets)};
      const w = innerWidth - left - right, h = innerHeight - top - bottom;
      const canvas = ${select('canvas')}, view = canvas.getBoundingClientRect();
      const fit = Math.min(w / canvas.width, h / canvas.height);
      const r = ${panel}.getBoundingClientRect();
      const close = ${select('diag-close')};
      const c = close.getBoundingClientRect();
      return innerWidth === ${width} && innerHeight === ${height} && r.left >= left && r.top >= top
        && r.right <= innerWidth - right && r.bottom <= innerHeight - bottom && c.width >= 38
        && Math.abs(view.width - canvas.width * fit) < 1 && Math.abs(view.height - canvas.height * fit) < 1
        && Math.abs(view.left - left - (w - view.width) / 2) < 1 && Math.abs(view.top - top - (h - view.height) / 2) < 1
        && close.contains(document.elementFromPoint(c.x + c.width / 2, c.y + c.height / 2));
    })()`);
    // Hit testing can pass before Chrome presents the resized frame for touch input.
    await waitForPaint();
  };
  const drag = async (x, y, reached) => {
    const { left, top } = await evaluate(panel + '.getBoundingClientRect().toJSON()');
    const start = { x: left + 60, y: top + 20 };
    await touch('touchStart', [start]);
    for (const t of [0.25, 0.5, 0.75, 1]) {
      await touch('touchMove', [{ x: start.x + (x - start.x) * t, y: start.y + (y - start.y) * t }]);
    }
    // Pointer-up saves the rendered position. Finish the drag at rest before rotating.
    await until(panel + '.getBoundingClientRect().' + reached);
    await delay(120);
    await touch('touchEnd');
    assert.ok(await evaluate("JSON.parse(localStorage.getItem('rd_web_diag_pos'))?." + reached),
      'Drag must save the position before rotation: ' + reached);
  };
  const closePanel = async () => {
    await evaluate(`(() => {
      window.diagEvents = [];
      window.diagTrace = new AbortController();
      for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'click']) {
        document.addEventListener(type, e => {
          const target = e.target.closest('[data-testid]')?.dataset.testid ?? e.target.tagName;
          window.diagEvents.push([type, target, e.clientX, e.clientY]);
        }, { capture: true, signal: window.diagTrace.signal });
      }
    })()`);
    try {
      await tapElement(select('diag-close'));
      await until(panel + ' === null');
    } catch (cause) {
      const trace = await evaluate(`({ events: window.diagEvents, button: ${select('diag-close')}?.getBoundingClientRect().toJSON() })`);
      const message = 'Failed to close mobile diagnostics: ' + JSON.stringify(trace);
      if (process.env.GITHUB_ACTIONS) console.error('::error::' + message);
      throw new Error(message, { cause });
    } finally {
      await evaluate('window.diagTrace.abort()');
    }
  };
  await rotate(844, 390);
  await drag(720, 75, 'left > 500');
  assert.ok(await evaluate(panel + '.getBoundingClientRect().right <= innerWidth - 32'));
  await rotate(844, 390, true); // The cutout swaps sides without a size change.
  await rotate(390, 844);
  await drag(100, 690, 'top > 390');
  assert.ok(await evaluate(panel + '.getBoundingClientRect().bottom <= innerHeight - 34'));
  await rotate(568, 320);
  const timingsClearDock = `(() => {
    const menu = ${select('mobile-dock')}.getBoundingClientRect();
    const times = ${panel}.querySelector('.diag-startup').getBoundingClientRect();
    return times.bottom < menu.top && ${panel}.contains(document.elementFromPoint(times.right - 10, times.bottom - 10));
  })()`;
  assert.ok(await evaluate(timingsClearDock), 'Connection timings stay above the dock after rotating a dragged panel');
  await closePanel();
  assert.ok(await evaluate(`(() => {
    const r = ${badge}.getBoundingClientRect();
    return r.left >= 44 && r.right <= innerWidth - 32 && r.top >= 0 && r.bottom <= ${select('mobile-dock')}.getBoundingClientRect().top;
  })()`), 'The restored badge clears both the cutout and the landscape dock');
  await tapElement(signal);
  await until(panel);
  await rotate(568, 320); // The saved portrait position must also fit on mount.
  assert.ok(await evaluate(timingsClearDock), 'Restoring a saved position keeps connection timings visible');
  await closePanel();
  await evaluate(`window.sessionSocket.onmessage({ data: JSON.stringify({
    type: 'permissions', privacyAllowed: true, clipboardAllowed: false,
  }) })`);
  await tapElement(select('dock-menu'));
  await until(select('session-clipboard-sync'));
  assert.match(await evaluate(select('session-clipboard-sync') + '.closest("label").textContent'), /远端未允许/);
  const disconnect = select('session-menu') + '.querySelector("button.destructive")';
  assert.ok(await evaluate(`(() => {
    const lock = ${select('menu-lock')}.getBoundingClientRect(), exit = ${disconnect}.getBoundingClientRect();
    const pane = ${select('session-menu')}.getBoundingClientRect();
    return lock.height >= 44 && exit.height >= 44 && lock.top === exit.top && lock.right <= exit.left &&
      exit.bottom <= pane.bottom && lock.top >= pane.top && exit.bottom < ${select('mobile-dock')}.getBoundingClientRect().top;
  })()`), 'Both confirmed actions stay fully reachable above the landscape dock');
  const footerTop = await evaluate(disconnect + '.getBoundingClientRect().top');
  await swipePanelUp(`${select('session-menu')}.querySelector('.menu-action-scroll')`);
  await until(`(() => {
    const button = ${select('menu-diagnostics')}, rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  })()`);
  assert.equal(await evaluate(disconnect + '.getBoundingClientRect().top'), footerTop, 'The footer stays fixed while scrolling to details');
  assert.deepEqual(await evaluate(inputs), before, 'Scrolling the session settings never reaches the remote desktop');
  const beforeDisconnects = await evaluate("window.sent.filter(e => e.type === 'disconnect').length");
  await tapElement(disconnect);
  await checkRemoteActionConfirm();
  await evaluate(select('confirm-action-dialog') + '.querySelector("footer button").click()');
  await until(select('confirm-action-dialog') + ' === null');
  assert.equal(await evaluate("window.sent.filter(e => e.type === 'disconnect').length"), beforeDisconnects);
  await evaluate("localStorage.removeItem('rd_web_diag_pos')");
  await cdp('Emulation.setSafeAreaInsetsOverride', { insets: {} });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 740, deviceScaleFactor: 1, mobile: true });
}

function reportVideoRecovery(recovering) {
  return evaluate(`window.gatewayRecovering = ${recovering};
    window.sessionSocket.onmessage({ data: JSON.stringify({ type: 'videoStats',
      gatewayVideo: { queuedBytes: 131072, droppedFrames: 42, recovering: window.gatewayRecovering } }) })`);
}

async function checkConnectionHealth() {
  const badge = select('live-connection-badge');
  const report = ms => evaluate(`window.sessionSocket.onmessage({data:JSON.stringify({type:'rtt', ms:${ms}})})`);
  await reportVideoRecovery(false);
  await report(340);
  await evaluate(badge + '.click()');
  await until(select('diag-value-rtt') + '?.textContent.endsWith(" ms")');
  assert.equal(await evaluate(select('diag-picture-state') + '.dataset.state'), 'poor');
  assert.equal(await evaluate(badge + '.dataset.health'), 'poor');
  assert.match(await evaluate(badge + '.textContent'), /340ms/);
  await evaluate(select('diag-close') + '.click()');
  await until(select('diagnostic-overlay') + ' === null');
  await report(510);
  await until(badge + '.textContent.includes("510ms")');
  assert.equal(await evaluate(badge + '.dataset.health'), 'poor');
  await report(23);
  await until(badge + '.dataset.health === "good"');
  await report(0);
  await until(badge + '.dataset.health === "waiting"');
}

async function checkSessionFeedback() {
  const tip = select('session-tip');
  const card = select('stage-reconnect-banner') + '.querySelector(".stage-reconnect-card")';
  const status = select('auto-reconnect-status');
  const checkTip = async tone => {
    await until(`${tip}?.dataset.tone === "${tone}"`);
    assert.equal(await css(tip, 'borderRadius'), '10px');
    assert.equal(await css(tip, 'borderTopWidth'), '0px');
    assert.equal(await css(tip, 'boxShadow'), 'none');
    assert.equal(await css(tip, 'fontSize'), '12px');
    assert.ok(await evaluate(`(() => {
      const node = ${tip}, rect = node.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && node.scrollWidth <= node.clientWidth &&
        rect.top === 12 && Math.abs(rect.left + rect.width / 2 - innerWidth / 2) < 1 &&
        (node.dataset.tone === 'warning' ? node.querySelector('svg')?.getAttribute('aria-hidden') === 'true' : !node.querySelector('svg')) &&
        getComputedStyle(node.parentElement).pointerEvents === 'none' &&
        node.parentElement.getAttribute('aria-live') === 'polite';
    })()`), 'Feedback fits and does not block input');
  };
  const checkCard = async (tone, actionCount) => {
    await until(`${select('stage-reconnect-banner')} && ${card}.dataset.tone === "${tone}"`);
    assert.equal(await css(card, 'borderRadius'), '12px');
    const size = await evaluate(`(() => {
      const node = ${card}, rect = node.getBoundingClientRect();
      return { width: rect.width, fits: rect.left >= 0 && rect.right <= innerWidth &&
        node.scrollWidth <= node.clientWidth && ${status}.scrollWidth <= ${status}.clientWidth &&
        ${status}.role === 'status',
        actions: [...node.querySelectorAll('button')].map(button => {
          const r = button.getBoundingClientRect();
          return { w:r.width, h:r.height, hit:button.contains(document.elementFromPoint(r.left+r.width/2, r.top+r.height/2)) };
        }) };
    })()`);
    assert.ok(size.fits, 'Reconnect title and details must wrap inside the viewport');
    assert.equal(size.actions.length, actionCount);
    assert.ok(size.actions.every(({w,h,hit}) => w >= 44 && h >= 44 && hit),
      'Reconnect actions retain at least 44px touch targets');
    return size.width;
  };

  for (const [locale, theme, width] of [['zh','dark',390], ['en','light',320]]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 740, deviceScaleFactor: 1, mobile: true });
    await connect('Windows', false, true, false, false, locale);
    await setSystemTheme(theme);
    await tapElement(select('mobile-dock-expand'));
    const inputMode = select('dock-input-mode');
    const previousMode = await evaluate(inputMode + '.getAttribute("aria-pressed")');
    await tapElement(inputMode);
    assert.notEqual(await evaluate(inputMode + '.getAttribute("aria-pressed")'), previousMode);
    assert.equal(await evaluate(tip), null, 'The input button shows the current mode');

    await tapElement(select('dock-display'));
    await until(select('refresh-picture'));
    await tapElement(select('refresh-picture'));
    assert.equal(await evaluate(tip), null, 'A refresh request needs no toast');
    await checkTip('warning'); // The mock sends no frame in response to the manual refresh.
    assert.equal(await css(tip + '.querySelector("svg")', 'color'),
      theme === 'dark' ? 'rgb(255, 219, 154)' : 'rgb(255, 224, 165)');
    await until(tip + ' === null');

    await evaluate('window.holdFeedbackReconnect = true; window.sessionSocket.close()');
    await until(select('auto-reconnect-now'));
    const waitingWidth = await checkCard('warning', 2);
    assert.match(await evaluate(status + '.querySelector("strong").textContent'), /连接中断|Connection interrupted/);
    assert.match(await evaluate(status + '.textContent'), /2s|2 秒/);
    await tapElement(select('auto-reconnect-now'));
    await until('window.finishFeedbackReconnect');
    const dialingWidth = await checkCard('progress', 1);
    assert.equal(dialingWidth, waitingWidth, 'Reconnect state changes preserve the card width');
    assert.match(await evaluate(status + '.textContent'), /第 1 次尝试，共 5 次|Attempt 1 of 5/);
    await evaluate('window.finishFeedbackReconnect()');
    await until(select('stage-reconnect-banner') + ' === null && window.__rd?.state === "live"');
  }
  console.log('Session feedback: silent mode changes, refresh warning, reconnect countdown/progress and 44px touch actions in zh/en, dark/light, 390/320px.');
}

async function checkPrivacySessionLock() {
  await openTestTab();
  try {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await cdp('Page.addScriptToEvaluateOnNewDocument', {
      source: "localStorage.setItem('rd_web_display_prefs', JSON.stringify({ lockAfterSessionEnd: true, mobilePrivacyMode: true }));",
    });
    await connect();
    const requests = "window.sent.filter(event => event.type === 'connect')";
    assert.equal(await evaluate(requests + '.at(-1).lockAfterSessionEnd'), false);
    const privacyRequests = "window.sent.filter(event => event.type === 'privacy').map(event => event.enabled)";
    assert.deepEqual(await evaluate(privacyRequests), [], 'Mobile privacy preference does not affect desktop');
    await openDesktopToolbar();
    await evaluate(select('toolbar-privacy') + '.click()');
    await until("window.sent.some(event => event.type === 'privacy' && event.enabled)");
    await evaluate("window.sessionSocket.onmessage({data: JSON.stringify({type:'privacyResult',enabled:true,failed:false})})");
    await until(select('toolbar-privacy') + '.getAttribute("aria-pressed") === "true"');
    // Seed a legacy true above; the ordinary login ignored it. The menu is
    // gone, and the privacy latch never writes the retired preference.

    // An abrupt drop must keep the lock intent in the replacement login.
    await evaluate('window.sessionSocket.close()');
    await until(select('auto-reconnect-now'));
    await evaluate(select('auto-reconnect-now') + '.click()');
    await until("window.__rd?.state === 'live' && " + requests + '.length === 2');
    assert.equal(await evaluate(requests + '.at(-1).lockAfterSessionEnd'), true);

    // Explicit disconnect sends no synthetic final key / lock disable.
    if (!await evaluate('Boolean(' + select('toolbar-disconnect') + ')')) await openDesktopToolbar();
    await evaluate(select('toolbar-disconnect') + '.click()');
    await until(select('confirm-action-submit'));
    await evaluate(select('confirm-action-submit') + '.click()');
    await until("window.__rd?.state === 'idle'");
    assert.equal(await evaluate("window.sent.filter(event=>event.type==='lockAfterSessionEnd' && !event.enabled).length"), 0);
    assert.equal(await evaluate("window.sent.filter(event=>event.type==='key' && event.control==='LockScreen').length"), 0);
    await evaluate(select('mobile-open-settings') + '.click()');
    await until(select('settings-security'));
    await until(select('settings-opt-view-only'));
    assert.equal(await evaluate(select('settings-opt-lock-after-end')), null, 'Desktop settings retire the separate lock menu');
    await evaluate(select('mobile-settings-back') + '.click()');
    await until(select('peer-id'));
    await evaluate(`(() => { const input = ${select('peer-id')};
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'765432109');
      input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await evaluate(select('connect') + '.click()');
    await until(select('password-confirm-connect'));
    await evaluate(select('password-confirm-connect') + '.click()');
    await until("window.__rd?.state === 'live' && " + requests + '.length === 3');
    assert.equal(await evaluate(requests + '.at(-1).peerId'), '765432109');
    assert.equal(await evaluate(requests + '.at(-1).lockAfterSessionEnd'), false,
      'An unrelated manual connection resets the transient privacy lock');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 740, deviceScaleFactor: 1, mobile: true });
    await connect('Windows', false, true);
    await until(privacyRequests + '.length > 0');
    assert.deepEqual(await evaluate(privacyRequests), [true], 'Mobile opt-in requests privacy once on connection');
    console.log('Privacy session lock: mocked browser disconnect/reconnect preserves scoped lock intent and not preferences; new target resets.');
  } finally { await closeTestTab(); }
}

async function checkMobileArrowTouchWithoutCompatClick() {
  await openMobileTestTab();
  try {
    await connect('Windows', false, true);
    const expand = select('mobile-dock-expand');
    const collapse = select('dock-collapse');
    const remoteInputs = "window.sent.filter(event => ['mouse','key','text'].includes(event.type))";
    const before = await evaluate(remoteInputs);

    // Model a browser omitting a compatibility click after real touch events.
    // Never synthesize the arrow action or repeat the tap.
    await evaluate(`(() => {
      const probe = { starts: 0, ends: 0, mouseDowns: 0, keyboardClicks: 0, blocked: 0, suppress: true };
      window.__dockCompatClickProbe = probe;
      const arrow = event => event.target?.closest?.('.dock-arrow');
      for (const type of ['touchstart', 'touchend']) window.addEventListener(type, event => {
        if (event.isTrusted && arrow(event)) probe[type === 'touchstart' ? 'starts' : 'ends']++;
      }, { capture: true, passive: true });
      window.addEventListener('pointerdown', event => {
        if (event.isTrusted && event.pointerType === 'mouse' && arrow(event)) probe.mouseDowns++;
      }, { capture: true, passive: true });
      window.addEventListener('click', event => {
        if (event.isTrusted && event.detail === 0 && arrow(event)) probe.keyboardClicks++;
        if (probe.suppress && event.isTrusted && event.detail > 0 && arrow(event)) {
          probe.blocked++;
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      }, true);
    })()`);
    await tapElement(expand);
    await until(collapse);
    assert.equal(await evaluate(select('session-menu')), null, 'Expansion alone must not open a panel');
    await tapElement(collapse);
    await until(expand);
    assert.deepEqual(await evaluate('[window.__dockCompatClickProbe.starts, window.__dockCompatClickProbe.ends]'), [2, 2],
      'Exactly two trusted single-touch gestures open and close without a compatibility click');
    await evaluate('window.__dockCompatClickProbe.suppress = false');

    // Ordinary touch taps still perform exactly one action.
    await tapElement(expand);
    await until(collapse);
    assert.equal(await evaluate(select('session-menu')), null);
    await tapElement(collapse);
    await until(expand);
    const point = await evaluate(`(() => {const r=${expand}.getBoundingClientRect();
      return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await touch('touchStart', [point]);
    await touch('touchCancel');
    await delay(120);
    assert.equal(await evaluate('Boolean(' + expand + ')'), true, 'A cancelled touch does not expand');
    await touch('touchStart', [{ ...point, id: 1, x: point.x - 8 }, { ...point, id: 2, x: point.x + 8 }]);
    await touch('touchEnd');
    await delay(120);
    assert.equal(await evaluate('Boolean(' + expand + ')'), true, 'A multi-touch does not expand');

    // Physical mouse and focused keyboard remain on the regular click path.
    await clickButton(expand);
    await until(collapse);
    await clickButton(collapse);
    await until(expand);
    await evaluate(expand + '.focus()');
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await until(collapse);
    await evaluate(collapse + '.focus()');
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await until(expand);
    assert.deepEqual(await evaluate('[window.__dockCompatClickProbe.mouseDowns, window.__dockCompatClickProbe.keyboardClicks]'),
      [2, 2], 'Physical mouse and keyboard activation both still use genuine click handling');
    assert.deepEqual(await evaluate(remoteInputs), before, 'Local toolbar gestures never leak remote input');
    console.log('Mobile arrows: genuine touch without compatibility click, one action per ordinary tap, cancel/multi-touch, mouse and keyboard verified.');
  } finally { await closeTestTab(); }
}


async function checkForcedDarkTheme() {
  await openMobileTestTab();
  let previousTheme;
  try {
    const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `if (location.protocol === 'http:') {
      window.__forcedDarkPreviousTheme = localStorage.getItem('rd_web_theme');
      localStorage.setItem('rd_web_theme', 'light');
    }` });
    await cdp('Emulation.setAutoDarkModeOverride', { enabled: true });
    const url = new URL(appUrl);
    url.searchParams.set('mobileUx', '1');
    await cdp('Page.navigate', { url: url.href });
    await until('window.__forcedDarkPreviousTheme !== undefined');
    previousTheme = await evaluate('window.__forcedDarkPreviousTheme');
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    const root = 'document.documentElement';
    const scheme = 'document.querySelector(\'meta[name="color-scheme"]\').content';
    const assertTheme = async (theme) => {
      await until(root + '.dataset.theme === ' + JSON.stringify(theme));
      assert.equal(await css(root, 'colorScheme'), theme + ' only');
      assert.equal(await evaluate(scheme), theme === 'dark' ? 'dark' : 'only light');
    };
    await until(select('screen-lock-password'));
    await assertTheme('light');
    assert.equal(await evaluate('window.splashScheme'), 'light only');
    await unlockScreen(evaluate, until);
    await tapElement(select('mobile-open-settings'));
    const themePicker = select('settings-theme');
    await until(themePicker);
    const clip = async (x, y, width = 8, height = 8) => (await cdp('Page.captureScreenshot', {
      format: 'png', clip: { x, y, width, height, scale: 1 }, captureBeyondViewport: false,
    })).data;
    const sampleSettings = () => clip(10, 200);
    const samePaint = async (sample, message) => {
      await cdp('Emulation.setAutoDarkModeOverride', { enabled: false });
      await delay(180);
      const ordinary = await sample();
      await cdp('Emulation.setAutoDarkModeOverride', { enabled: true });
      await delay(180);
      assert.deepEqual(await sample(), ordinary, message);
    };
    // Computed CSS can lie here: Chromium changes the actual raster, not the CSS values.
    await samePaint(sampleSettings, 'Explicit light over a dark system must retain its painted colors');
    const chooseTheme = async (index) => {
      await tapElement(themePicker);
      await until(list);
      await tapElement(list + '.children[' + index + ']');
      await until(list + ' === null');
    };
    await chooseTheme(1);
    await assertTheme('dark');
    await samePaint(sampleSettings, 'Explicit dark must not be transformed again');
    await chooseTheme(2);
    await assertTheme('dark');
    await setSystemTheme('light');
    await assertTheme('light');
    await samePaint(sampleSettings, 'System-following light must retain its painted colors');
    await setSystemTheme('dark');
    await assertTheme('dark');
    await samePaint(sampleSettings, 'System-following dark must retain its painted colors');
    await chooseTheme(0);
    await assertTheme('light');
    await tapElement(select('mobile-settings-back'));
    await tapElement(select('connect'));
    await until(select('password-confirm-connect'));
    await tapElement(select('password-confirm-connect'));
    await until(select('stage') + '.dataset.remoteActive === "true"');
    await tapElement(select('mobile-dock-expand'));
    await until(select('mobile-dock'));
    const sampleSession = async () => {
      const [canvasPoint, dockPoint] = await evaluate(`(() => {
        const center = el => {const r=el.getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)];};
        return [center(${select('canvas')}),center(${select('mobile-dock')})];
      })()`);
      return [await clip(...canvasPoint), await clip(...dockPoint)];
    };
    await samePaint(sampleSession, 'Remote frame and floating mobile toolbar must not be darkened by the browser');
    assert.equal(await css(select('mobile-dock'), 'colorScheme'), 'light only');
    await cdp('Page.reload');
    await until(select('screen-lock-password'));
    await assertTheme('light');
    assert.equal(await evaluate('window.splashScheme'), 'light only', 'Reload must respect the saved explicit preference before app mount');
    assert.equal(await css(select('screen-lock-password'), 'colorScheme'), 'light only');
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
    assert.equal(await evaluate("matchMedia('(forced-colors: active)').matches"), true);
    assert.equal(await css(select('screen-lock-password'), 'forcedColorAdjust'), 'auto', 'Browser high-contrast mode remains enabled');
    console.log('Forced dark: actual Chromium raster, explicit and system themes, live canvas and toolbar, startup and reload protected.');
  } finally {
    // Tabs share origin preferences in the browser harness. Restore the original
    // selection so subsequent system-theme tests do not inherit explicit light.
    if (previousTheme !== undefined) {
      await evaluate(previousTheme === null ? "localStorage.removeItem('rd_web_theme')" :
        "localStorage.setItem('rd_web_theme'," + JSON.stringify(previousTheme) + ")");
    }
    await cdp('Emulation.setAutoDarkModeOverride', { enabled: false });
    await closeTestTab();
  }
}

async function checkMobileDockHighlight() {
  await openMobileTestTab();
  try {
    await connect('Windows', false, false, true);
    await until(select('mobile-dock-expand'));
    const orientation = select('capsule-orientation');
    assert.equal(await css(select('mobile-capsule'), 'width'), '148px');
    assert.equal(await css(orientation + '.querySelector("svg")', 'width'), '24px');
    const remoteInput = "window.sent.filter(event => ['mouse','key','text'].includes(event.type))";
    const before = await evaluate(remoteInput);
    await evaluate('window.delayOrientationLock = true');
    await tapElement(orientation);
    await until(orientation + '.disabled && window.finishOrientationLock');
    await evaluate('window.delayOrientationLock = false; window.finishOrientationLock()');
    await until(`/竖屏|Portrait/.test(${orientation}.getAttribute("aria-label"))`);
    await tapElement(orientation);
    await until(`/横屏|Landscape/.test(${orientation}.getAttribute("aria-label"))`);
    assert.deepEqual(await evaluate('window.orientationCalls'), ['portrait-primary', 'landscape-primary', 'portrait-primary']);
    assert.deepEqual(await evaluate(remoteInput), before, 'Rotation stays local and leaves the dock collapsed');
    await tapElement(select('mobile-dock-expand'));
    await until(select('mobile-dock'));
    for (const [width, height] of [[390, 740], [740, 390]]) {
      if (width > height) {
        await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true,
          screenOrientation: { type: 'landscapePrimary', angle: 90 } });
        await until('innerWidth === 740');
        await until(select('mobile-dock'));
        await delay(250);
      }
      for (const theme of ['dark', 'light']) {
        await setSystemTheme(theme);
        const neutral = await css(select('mobile-dock'), 'color');
        const accent = 'rgb(139, 202, 255)';
        for (const [button, panel] of [['dock-display', 'display'], ['dock-menu', 'actions']]) {
          const target = select(button);
          assert.equal(await css(target, 'color'), neutral);
          await tapElement(target);
          await until(`${target}.getAttribute('aria-expanded') === 'true'`);
          assert.equal(await css(target, 'color'), accent);
          assert.equal(await css(target, 'backgroundColor'), 'rgba(0, 0, 0, 0)');
          assert.equal(await evaluate(`${select('session-menu')}.dataset.panel === '${panel}'`), true);
          await tapElement(target);
          await until(`${target}.getAttribute('aria-expanded') === 'false'`);
          // Do not wait for :hover/:active to clear: a touch browser can keep
          // either pseudo-class after the panel closes, but the ink must reset.
          assert.equal(await css(target, 'color'), neutral, `${button} must unhighlight on the second touch`);
          assert.equal(await css(target + '.querySelector("svg")', 'opacity'), '1');
          assert.equal(await evaluate(`${select('session-menu')} === null && ${select('diagnostic-overlay')} === null`), true);
        }
      }
    }
    // Real keyboard navigation retains a focus indicator independently of selection.
    await evaluate(select('dock-display') + '.focus()');
    for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    const nextButton = select('dock-menu');
    await until(`document.activeElement === ${nextButton} && ${nextButton}.matches(':focus-visible')`);
    assert.notEqual(await css(nextButton, 'outlineStyle'), 'none');
    assert.equal(await css(nextButton, 'color'), await css(select('mobile-dock'), 'color'));
    assert.deepEqual(await evaluate(remoteInput), before, 'Local toolbar toggles and keyboard focus never send remote input');
    console.log('Mobile dock highlight: genuine double taps clear selected ink in both themes and orientations; keyboard focus is preserved.');
  } finally { await closeTestTab(); }
}

try {
  await checkForcedDarkTheme();
  await checkMobileDockHighlight();
  await checkPrivacySessionLock();
  await checkMobileArrowTouchWithoutCompatClick();
  await checkDesktopMenuIconCapabilities();
  await checkDesktopToolbarResize();
  await openMobileTestTab();
  await checkMobileAllWindowsExcluded();
  await closeTestTab();
  await openMobileTestTab();
  await checkMobileSecureAttention();
  await closeTestTab();
  await checkCustomShortcuts();
  await openMobileTestTab();
  await checkSessionFeedback();
  await closeTestTab();
  await openMobileTestTab();
  await checkMobileDiagnostics();
  async function assertDockTargets(id, minWidth, minHeight) {
    const targets = await evaluate(`Array.from(${select(id)}.querySelectorAll('button'), button => {
      const r = button.getBoundingClientRect();
      const edges = [r.left + 2, r.right - 2].every(x =>
        button.contains(document.elementFromPoint(x, r.top + r.height / 2)));
      return { id: button.dataset.testid, width: r.width, height: r.height, edges };
    })`);
    assert.ok(targets.length > 0);
    for (const target of targets) {
      assert.ok(target.width >= minWidth && target.height >= minHeight && target.edges,
        `Expected a full-width touch target for ${JSON.stringify(target)}`);
    }
  }
  async function expandCenteredDock(expectedHeight, expectedInset) {
    const appearance = id => evaluate(`(() => {
      const dock = ${select(id)}, rect = dock.getBoundingClientRect(), style = getComputedStyle(dock);
      return { bottom: rect.bottom, height: rect.height, width: rect.width,
        inset: style.right, radius: style.borderRadius, surface: style.backgroundColor,
        edge: style.borderTopColor, ink: style.color, shadow: style.boxShadow, blur: style.backdropFilter };
    })()`);
    const collapsed = await appearance('mobile-capsule');
    assert.equal(collapsed.height, 42);
    assert.equal(collapsed.surface, 'rgba(34, 36, 41, 0.84)');
    assert.equal(collapsed.radius, '24px');
    if (expectedInset !== undefined) assert.equal(collapsed.inset, expectedInset + 'px');
    assert.equal(collapsed.width, 98);
    await assertDockTargets('mobile-capsule', 44, 44);
    assert.deepEqual(await evaluate(`Array.from(${select('mobile-capsule')}.children, button => button.dataset.testid)`),
      ['mobile-dock-expand', 'capsule-keyboard']);
    assert.ok(await evaluate(`[...${select('mobile-capsule')}.children].every((button, i) =>
      !button.textContent.trim() && button.getAttribute('aria-label') &&
      (!i || getComputedStyle(button, '::before').width === '1px'))`));
    // A rotating SVG's bounding box grows mid-transition. Check its layout size.
    for (const [id, size] of [['mobile-dock-expand', 25], ['capsule-keyboard', 24]]) {
      assert.deepEqual(await evaluate(`(() => {
        const { clientWidth: width, clientHeight: height } = ${select(id)}.querySelector('svg');
        return [width, height];
      })()`), [size, size]);
    }
    const arrowAppearance = id => evaluate(`(() => {
      const button = ${select(id)}, svg = button.querySelector('svg');
      const rect = button.getBoundingClientRect(), icon = svg.getBoundingClientRect();
      return { size: [icon.width, icon.height], stroke: svg.getAttribute('stroke-width'),
        color: getComputedStyle(button).color, hasLabel: Boolean(button.textContent.trim()),
        centered: Math.abs(icon.x + icon.width / 2 - rect.x - rect.width / 2) < .5 &&
          Math.abs(icon.y + icon.height / 2 - rect.y - rect.height / 2) < .5 };
    })()`);
    const keyboardAppearance = id => evaluate(`(() => {
      const button = ${select(id)}, label = button.querySelector('span'), svg = button.querySelector('svg');
      const rect = button.getBoundingClientRect(), text = label.getBoundingClientRect(), icon = svg.getBoundingClientRect();
      const style = getComputedStyle(button);
      return { label: label.textContent, size: [icon.width, icon.height], font: style.fontSize,
        weight: style.fontWeight, gap: style.gap, color: style.color,
        fits: label.scrollWidth <= label.clientWidth && icon.top >= rect.top && text.bottom <= rect.bottom && text.top >= icon.bottom };
    })()`);
    const expandArrow = await arrowAppearance('mobile-dock-expand');
    assert.deepEqual(expandArrow.size, [25, 25]);
    assert.equal(expandArrow.centered, true);
    assert.equal(expandArrow.hasLabel, false);
    const keyboardLabel = await evaluate(select('capsule-keyboard') + '.getAttribute("aria-label")');
    await tapElement(select('mobile-dock-expand'));
    await until(select('mobile-dock'));
    assert.deepEqual(await arrowAppearance('dock-collapse'), expandArrow,
      'The expand/collapse arrows stay centered, icon-only and equal in size, stroke and color');
    const keyboard = await keyboardAppearance('dock-keyboard');
    assert.equal(keyboard.label, keyboardLabel);
    assert.equal(keyboard.fits, true);
    assert.equal(keyboard.gap, '2px');
    const expanded = await appearance('mobile-dock');
    assert.equal(expanded.height, expectedHeight);
    assert.equal(expanded.radius, '14px');
    assert.ok(expanded.width <= 382);
    for (const key of ['bottom', 'edge', 'ink', 'shadow', 'blur']) assert.equal(expanded[key], collapsed[key]);
    assert.ok(await evaluate(`(() => {
      const dock = ${select('mobile-dock')}, rect = dock.getBoundingClientRect(), style = getComputedStyle(dock);
      return Math.abs(rect.left - parseFloat(style.left) - (innerWidth - rect.right - parseFloat(style.right))) < 1;
    })()`), 'Expanded toolbar is centered within the safe area');
    assert.deepEqual(await evaluate(`Array.from(${select('mobile-dock')}.children, button => button.dataset.testid)`),
      ['dock-keyboard', 'dock-input-mode', 'dock-display', 'dock-files', 'dock-menu', 'dock-collapse']);
    await assertDockTargets('mobile-dock', 44, expectedHeight - 2);
    assert.ok(await evaluate(`[...${select('mobile-dock')}.querySelectorAll('button')].every(button => {
      const icon = button.querySelector('svg').getBoundingClientRect();
      const arrow = button.dataset.testid === 'dock-collapse';
      const size = arrow ? 25 : 24;
      return icon.width === size && icon.height === size && Boolean(button.textContent.trim()) === !arrow;
    })`), 'Mobile icon dimensions stay unchanged when the dock expands');
  }
  const dockLayouts = [
    { width: 390, height: 740, expectedHeight: 52, inset: 14 },
    { width: 320, height: 740, expectedHeight: 52, inset: 14 },
    { width: 740, height: 390, expectedHeight: 48, inset: 14 },
    { width: 740, height: 390, expectedHeight: 48, inset: 32, insets: { top: 0, right: 32, bottom: 21, left: 44 } },
  ];
  for (const locale of ['en', 'zh']) {
    await cdp('Emulation.setSafeAreaInsetsOverride', { insets: {} });
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 740, deviceScaleFactor: 1, mobile: true });
    await connect('Windows', false, true, false, false, locale);
    await until(select('mobile-dock-expand'));
    assert.equal(await evaluate(select('capsule-keyboard') + '.getAttribute("aria-label")'), locale === 'zh' ? '键盘' : 'Keyboard');
    assert.equal(await evaluate(select('capsule-orientation')), null, 'Browser tabs follow system rotation');
    await tapElement(select('capsule-keyboard'));
    await until(select('soft-hide'));
    await tapElement(select('soft-hide'));
    await until(select('mobile-dock-expand'));
    for (const { width, height, expectedHeight, inset, insets = {} } of dockLayouts) {
      await cdp('Emulation.setSafeAreaInsetsOverride', { insets });
      await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
      await until(`innerWidth === ${width} && innerHeight === ${height} && ` +
        select('mobile-capsule') + `.getBoundingClientRect().right === ${width - inset}`);
      await waitForPaint();
      for (const theme of ['light', 'dark']) {
        await setSystemTheme(theme);
        await expandCenteredDock(expectedHeight, inset);
        await tapElement(select('dock-collapse'));
        await until(select('mobile-dock-expand'));
      }
    }
  }
  await cdp('Emulation.setSafeAreaInsetsOverride', { insets: {} });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 740, deviceScaleFactor: 1, mobile: true });
  await connect('Windows', false, true);
  await until(select('mobile-dock-expand'));
  console.log('Mobile dock: compact icon-only capsule and centered labeled toolbar in both themes and orientations.');
  const viewInputs = "window.sent.filter(e => ['mouse', 'key', 'text'].includes(e.type))";
  const stage = select('stage');
  const canvas = select('canvas');
  const matchesFit = `(() => {
    const stageRect = ${stage}.getBoundingClientRect();
    const screen = ${canvas};
    if (!screen.width || !screen.height) return false;
    const rect = screen.getBoundingClientRect();
    const scale = Math.min(stageRect.width / screen.width, stageRect.height / screen.height);
    return Math.abs(rect.width - screen.width * scale) < 1 &&
      Math.abs(rect.height - screen.height * scale) < 1 &&
      Math.abs(rect.left - stageRect.left - (stageRect.width - rect.width) / 2) < 1 &&
      Math.abs(rect.top - stageRect.top - (stageRect.height - rect.height) / 2) < 1;
  })()`;
  await until(matchesFit);
  const swipeArrow = async (button, dx) => {
    const p = await evaluate(`(() => {
      const el = ${button}, r = el.getBoundingClientRect();
      const x = Math.min(r.left + r.width / 2, innerWidth - ${dx} - 1), y = r.top + r.height / 2;
      return {x, y, hit: el.contains(document.elementFromPoint(x, y))};
    })()`);
    assert.ok(p.hit, `Swipe must start on ${button} at (${p.x}, ${p.y})`);
    await touch('touchStart', [{ x: p.x, y: p.y }]);
    await touch('touchMove', [{ x: p.x + dx / 2, y: p.y }]);
    await touch('touchMove', [{ x: p.x + dx, y: p.y }]);
    await touch('touchEnd');
  };
  const beforeArrows = await evaluate(viewInputs);
  await swipeArrow(select('mobile-dock-expand'), 48);
  assert.equal(await evaluate(select('dock-collapse') + ' === null && ' + select('softbar') + ' === null'), true);
  await swipeArrow(select('mobile-dock-expand'), -48);
  await until(select('dock-collapse'));
  await swipeArrow(select('dock-collapse'), -48);
  assert.equal(await evaluate(select('mobile-dock-expand') + ' === null'), true);
  const mouseMode = select('dock-input-mode');
  if (await evaluate(mouseMode + '.getAttribute("aria-pressed") === "true"')) await tapElement(mouseMode);
  const dock = select('mobile-dock');
  assert.equal(await css(dock, 'height'), '52px');
  await assertDockTargets('mobile-dock', 44, 50);
  assert.equal(await css(dock, 'bottom'), '15px');
  assert.equal(await evaluate(`Array.from(${dock}.querySelectorAll('button')).every(button => {
    const icon = button.querySelector('svg').getBoundingClientRect();
    const size = button.dataset.testid === 'dock-collapse' ? 25 : 24;
    return icon.width === size && icon.height === size && getComputedStyle(button).fontSize === '12px';
  })`), true);
  const mouseSwitch = select('menu-virtual-mouse');
  for (const item of [select('dock-pan'), select('dock-mouse-buttons'), mouseSwitch]) {
    assert.equal(await evaluate(item), null, `${item} must stay off the main toolbar`);
  }
  async function openMousePanel(press = tapElement) {
    // The compatibility click and React toolbar mount can follow touchend later.
    await until(select('dock-menu'));
    await press(select('dock-menu'));
    await until(mouseSwitch);
    assert.equal(await evaluate(`${mouseSwitch}.matches('[role=switch]:not(:checked)')`), true);
    await press(mouseSwitch);
    await until(select('mouse-panel'));
    assert.equal(await evaluate(select('session-menu')), null);
  }
  const assertMouseHidden = async () => {
    assert.equal(await evaluate('window.__rd.touchMode'), false);
    assert.equal(await evaluate(select('mouse-panel') + ' === null && ' + select('mouse-panel-pointer') + ' === null'), true);
    assert.equal(await evaluate(select('remote-cursor') + '.hidden'), false, 'The regular pointer stays visible');
  };
  await assertMouseHidden();
  await swipeArrow(select('dock-collapse'), 48);
  await until(select('mobile-dock-expand'));
  assert.deepEqual(await evaluate(viewInputs), beforeArrows, 'Swiping the menu arrows never sends remote input');

  const fingersAt = (y, spread = 25) => [{ id: 1, x: 195 - spread, y }, { id: 2, x: 195 + spread, y }];
  async function twoFingers(start, ...moves) {
    const before = (await sent()).length;
    await touch('touchStart', start);
    for (const move of moves) await touch('touchMove', move);
    await touch('touchEnd');
    // A remote click releases after 40 ms and a pending view update paints on the next frame.
    await delay(65);
    return (await sent()).slice(before).filter(event => event.type === 'mouse');
  }
  const wheelDirections = [];
  for (const direction of [-1, 1]) {
    const events = await twoFingers(fingersAt(370), ...[24, 48, 72].map(dy => fingersAt(370 + dy * direction)));
    const wheels = events.filter(event => event.action === 'wheel');
    const cursorPositions = events.filter(event => event.action === 'move').map(event => [event.x, event.y].join(','));
    assert.ok(wheels.length && wheels.every(event => event.x === 0 && event.y !== 0));
    assert.ok(wheels.length + cursorPositions.length === events.length && new Set(cursorPositions).size <= 1,
      'Scrolling the fitted desktop must not click or move its pointer');
    const wheelDirection = Math.sign(wheels[0].y);
    assert.ok(wheels.every(event => Math.sign(event.y) === wheelDirection));
    wheelDirections.push(wheelDirection);
    assert.ok(await evaluate(matchesFit), 'Scrolling the remote desktop preserves the fitted view');
  }
  assert.equal(wheelDirections[0], -wheelDirections[1]);
  const buttonEvents = "window.sent.filter(e => e.type === 'mouse' && (e.action === 'down' || e.action === 'up'))";
  const rightButtonPair = [['down', 'right'], ['up', 'right']];
  const panelPoint = name => evaluate(`(() => {
    const rect = ${select(name)}.getBoundingClientRect();
    return {id: 1, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
  })()`);
  const mouseActions = async from => (await sent()).slice(from).filter(e => e.type === 'mouse');
  const buttonsSince = async from => (await mouseActions(from)).filter(e => e.button).map(e => [e.action, e.button]);
  const leftButtonPair = [['down', 'left'], ['up', 'left']];
  await tapElement(select('mobile-dock-expand'));
  await assertMouseHidden();
  await openMousePanel();
  async function openToolbarFromMouse() {
    await tapElement(select('mobile-dock-expand'));
    await until(select('mobile-dock'));
  }
  await checkMousePanelCursor(await panelPoint('mouse-left'));
  {
    const before = (await sent()).length;
    await tapElement(select('mouse-lock'));
    await openToolbarFromMouse();
    assert.deepEqual(await buttonsSince(before), leftButtonPair, 'Opening the toolbar sends no extra mouse events');
    await tapElement(select('dock-keyboard'));
    await until(select('soft-hide'));
    assert.ok(await evaluate(select('mouse-panel') + ' === null'));
    await tapElement(select('soft-hide'));
    await until(select('mouse-panel'));
    assert.equal(await evaluate(select('mouse-lock') + '.getAttribute("aria-pressed")'), 'false');
    assert.deepEqual(await buttonsSince(before), leftButtonPair, 'Restoring the mouse cannot resume a locked drag');
    await openToolbarFromMouse();
    await tapElement(select('dock-menu'));
    await until(mouseSwitch);
    assert.equal(await evaluate(mouseSwitch + '.checked'), true);
    await tapElement(mouseSwitch);
    await assertMouseHidden();
    assert.deepEqual(await buttonsSince(before), leftButtonPair, 'Turning off the mouse must not release twice');
    await tapElement(select('mobile-dock-expand'));
    await openMousePanel();
  }
  for (const [key, button] of [['left', 'left'], ['right', 'right'], ['wheel', 'middle']]) {
    const before = (await sent()).length;
    await tapElement(select('mouse-' + key));
    assert.deepEqual(await buttonsSince(before), [['down', button], ['up', button]]);
    assert.equal(await evaluate(select('touch-feedback') + '?.dataset.button'), button);
  }
  {
    const beforeMove = await evaluate(viewInputs);
    const grip = () => panelPoint('mouse-panel-handle');
    const original = await grip();
    const stageFinger = { id: 2, x: 125, y: 340 };
    const moved = { ...original, x: original.x - 38, y: original.y - 45 };
    const saved = () => evaluate('JSON.parse(localStorage.rd_web_display_prefs).mousePanel');
    const panel = select('mouse-panel');
    const face = panel + '.querySelector(".mouse-panel-face")';
    const checkTargets = async () => {
      const buttons = await evaluate(`Array.from(${face}.querySelectorAll('button'), b => {
        const {width, height} = b.getBoundingClientRect();
        return { id: b.dataset.testid, width, height };
      })`);
      assert.deepEqual(buttons.map(b => b.id), ['mouse-left', 'mouse-wheel', 'mouse-right',
        'mouse-panel-handle', 'mouse-lock', 'mouse-panel-settings']);
      for (const button of buttons) assert.ok(button.width >= 44 && button.height >= 44, JSON.stringify(button));
    };
    await checkTargets();
    assert.equal(await evaluate(face + '.textContent.trim()'), '', 'Only a locked button needs a visible label');
    assert.match(await evaluate(select('mouse-left') + '.getAttribute("aria-label")'), /左键|Left/);
    assert.match(await evaluate(select('mouse-right') + '.getAttribute("aria-label")'), /右键|Right/);
    assert.match(await evaluate(select('mouse-panel-settings') + '.getAttribute("aria-label")'), /设置|settings/i);
    assert.ok(await evaluate(`Array.from(${face}.querySelectorAll('button')).every(button => {
      const rect = (button.querySelector('svg') ?? button).getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    })`), 'The palm must not intercept the lock or settings icon');
    const tip = () => evaluate(`(() => {
      const { e: x, f: y } = ${select('mouse-panel-pointer')}.getScreenCTM();
      const rect = ${canvas}.getBoundingClientRect();
      return { x, y, remoteX: Math.floor((x - rect.left) * ${canvas}.width / rect.width),
        remoteY: Math.floor((y - rect.top) * ${canvas}.height / rect.height) };
    })()`);
    const height = () => evaluate(select('mouse-left') + '.offsetHeight');
    const initialTip = await tip();
    const medium = await height();
    const openSettings = () => tapElement(select('mouse-panel-settings'));
    const handle = await evaluate(`(() => {
      const r = ${select('mouse-panel-handle')}.querySelector('svg').getBoundingClientRect();
      return { id: 1, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await touch('touchStart', [handle]);
    await touch('touchMove', [{ ...handle, y: handle.y - 30 }]);
    assert.ok(Math.abs((await grip()).y - original.y + 30) < 1, 'The curved handle follows the finger');
    await touch('touchCancel');
    assert.deepEqual(await grip(), original);
    for (const gripFirst of [true, false]) {
      const from = await tip();
      await touch('touchStart', [gripFirst ? original : stageFinger]);
      await touch('touchStart', [original, stageFinger]);
      await touch('touchMove', [moved, { ...stageFinger, x: 180 }]);
      assert.deepEqual(await tip(), from, 'Repositioning the panel preserves the pointer');
      const preview = await grip();
      assert.ok(Math.abs(preview.x - moved.x) < 1 && Math.abs(preview.y - moved.y) < 1);
      await touch(gripFirst ? 'touchCancel' : 'touchEnd');
      const point = await grip();
      const expected = gripFirst ? original : moved;
      assert.ok(Math.abs(point.x - expected.x) < 1 && Math.abs(point.y - expected.y) < 1);
    }
    const lastSaved = await saved();
    await touch('touchStart', [moved]);
    await touch('touchMove', [{ id: 1, x: 1, y: 1 }]);
    await until(panel + '.getBoundingClientRect().top < 10');
    assert.ok(await evaluate(panel + '.getBoundingClientRect().left >= 7'));
    await evaluate("window.dispatchEvent(new Event('blur'))");
    await touch('touchEnd');
    assert.deepEqual(await saved(), lastSaved, 'Interrupted moves must not save a preview');
    assert.deepEqual(await tip(), initialTip);
    await evaluate(select('mouse-panel-handle') + '.focus()');
    for (const type of ['keyDown', 'keyUp']) {
      await cdp('Input.dispatchKeyEvent', { type, key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    }
    assert.ok(Math.abs((await grip()).x - (moved.x - 16)) < 1, 'Arrow keys reposition only the panel');
    await touch('touchStart', [await grip()]);
    await touch('touchMove', [{ ...moved, x: moved.x + 160, y: moved.y + 50 }]);
    await touch('touchEnd');
    await delay(65);
    assert.deepEqual(await evaluate(viewInputs), beforeMove, 'Panel adjustments send no remote input');
    assert.deepEqual(await tip(), initialTip);
    const { remoteX, remoteY } = initialTip;
    for (const key of ['mouse-left', 'mouse-right', 'mouse-wheel']) {
      const from = (await sent()).length;
      await tapElement(select(key));
      const positions = (await mouseActions(from)).filter(e => e.action !== 'wheel');
      assert.ok(positions.length && positions.every(e => e.x === remoteX && e.y === remoteY),
        key + ' acts at the rendered arrow tip');
    }
    const before = await evaluate(viewInputs);
    const position = await saved();
    await openSettings();
    await tapElement(select('mouse-panel-apply'));
    assert.deepEqual(await saved(), position, 'The opening touch cannot activate Reset');
    await openSettings();
    await tapElement(select('mouse-size-small'));
    assert.ok(await height() < medium);
    await checkTargets();
    await tapElement(select('mouse-panel-cancel'));
    assert.equal(await height(), medium);
    await openSettings();
    await tapElement(select('mouse-panel-opacity'));
    await tapElement(select('mouse-size-large'));
    assert.ok(await height() > medium);
    assert.equal(await css(face, 'opacity'), '0.7');
    assert.deepEqual(await saved(), position, 'Preview does not overwrite saved preferences');
    for (const id of ['mouse-left', 'mouse-right', 'mouse-wheel']) {
      const p = await panelPoint(id);
      await tap(p.x, p.y);
    }
    await twoFingers(fingersAt(200), fingersAt(255, 65));
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 200, y: 300, deltaX: 0, deltaY: 100 });
    await tapElement(select('mouse-panel-apply'));
    assert.deepEqual(await saved(), { ...position, size: 'large', opacity: 70 });
    await openSettings();
    await tapElement(select('mouse-close'));
    await assertMouseHidden();
    await tapElement(select('mobile-dock-expand'));
    await assertMouseHidden();
    await openMousePanel();
    assert.equal(await css(face, 'opacity'), '0.7');
    assert.ok(await height() > medium);
    for (const [width, height] of [[740, 320], [320, 480], [390, 740]]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
      await until('innerWidth === ' + width + ' && ' + matchesFit);
      await checkTargets();
      const rect = await evaluate(panel + '.getBoundingClientRect().toJSON()');
      assert.ok(rect.bottom < await evaluate(select('mobile-capsule') + '.getBoundingClientRect().top'),
        'Even the large mouse leaves the toolbar accessible');
      assert.ok(rect.left >= 7 && rect.top >= 7 && rect.right <= width - 7 && rect.bottom <= height - 5);
    }
    await openSettings();
    await tapElement(select('mouse-panel-reset'));
    await tapElement(select('mouse-panel-apply'));
    assert.deepEqual(await grip(), original);
    assert.equal(await height(), medium);
    assert.equal(await css(face, 'opacity'), '1');
    assert.deepEqual(await evaluate(viewInputs), before, 'Settings never send remote input');
  }
  const wheel = await panelPoint('mouse-wheel');
  const beforeWheelSwipe = (await sent()).length;
  await touch('touchStart', [wheel]);
  await touch('touchMove', [{ ...wheel, y: wheel.y - 56 }]);
  await touch('touchEnd');
  assert.ok((await mouseActions(beforeWheelSwipe)).some(e => e.action === 'wheel' && e.y < 0));
  assert.deepEqual(await buttonsSince(beforeWheelSwipe), [], 'Scrolling cannot middle-click');
  const left = await panelPoint('mouse-left');
  const beforeCancel = (await sent()).length;
  await touch('touchStart', [left]);
  await touch('touchCancel');
  assert.deepEqual(await buttonsSince(beforeCancel), leftButtonPair, 'A cancelled press releases the left button exactly once');
  const beforeHeldDrag = (await sent()).length;
  await touch('touchStart', [left]);
  await touch('touchStart', [left, { id: 2, x: 120, y: 370 }]);
  await touch('touchMove', [left, { id: 2, x: 190, y: 370 }]);
  await touch('touchEnd');
  assert.deepEqual(await buttonsSince(beforeHeldDrag), leftButtonPair);
  const held = await mouseActions(beforeHeldDrag);
  assert.ok(held.some((e, i) => i > 1 && e.action === 'move' && e.x !== held[0].x));
  assert.ok(await evaluate(matchesFit), 'Holding the panel left button never pinches');
  // Keep the contact IDs stable when reversing which finger lands first.
  const track = { id: 2, x: 195, y: 370 };
  const right = await panelPoint('mouse-right');
  const trace = async (perform, expected) => {
    const before = (await sent()).length;
    await perform();
    await delay(65); // delayed button release and the last animation frame
    const events = await mouseActions(before);
    assert.deepEqual(events.filter(e => e.action !== 'move').map(e =>
      e.action === 'wheel' ? ['wheel', Math.sign(e.y)] : [e.action, e.button]), expected);
    return events;
  };
  const tapStage = async () => {
    await touch('touchStart', [track]);
    await touch('touchEnd');
  };
  for (const dy of [-48, 48, -16, 16]) {
    const start = wheel;
    const events = await trace(async () => {
      await touch('touchStart', [start]);
      await touch('touchMove', [{ ...start, y: start.y + dy }]);
      await touch('touchEnd');
    }, [['wheel', Math.sign(dy)]]);
    assert.equal(events.find(e => e.action === 'wheel').y, Math.sign(dy) * (Math.abs(dy) === 48 ? 2 : 1));
  }
  const isLocked = select('mouse-lock') + '.getAttribute("aria-pressed") === "true"';
  for (const finish of ['left', 'lock', 'cancel', 'keyboard']) {
    const before = (await sent()).length;
    await touch('touchStart', [left]);
    await delay(160);
    assert.equal(await evaluate(isLocked), false, 'A short press cannot lock');
    await until(isLocked, 30);
    assert.match(await evaluate(select('mouse-left') + '.textContent'), /已锁定|Locked/);
    if (finish === 'cancel') {
      await touch('touchCancel');
    } else {
      await touch('touchEnd');
      assert.equal(await evaluate(isLocked), true);
      assert.deepEqual(await buttonsSince(before), [['down', 'left']], 'Lifting after a hold keeps the original down');
      if (finish === 'keyboard') {
        await tapElement(select('capsule-keyboard'));
        await until(select('soft-hide'));
        await tapElement(select('soft-hide'));
        await until(select('mouse-panel'));
      } else {
        await touch('touchStart', [track]);
        await touch('touchMove', [{ ...track, x: track.x + 24 }]);
        await touch('touchEnd');
        assert.ok((await mouseActions(before)).some((e, i) => i > 1 && e.action === 'move'));
        await tapElement(select('mouse-' + finish));
      }
    }
    assert.equal(await evaluate(isLocked), false);
    assert.deepEqual(await buttonsSince(before), leftButtonPair, finish + ' releases exactly once');
  }
  await trace(async () => {
    await touch('touchStart', [left]);
    await touch('touchMove', [{ ...left, x: left.x - 14 }]);
    await delay(600);
    assert.equal(await evaluate(isLocked), false, 'Dragging before the threshold cannot turn into a lock');
    await touch('touchEnd');
  }, leftButtonPair);
  console.log('Virtual mouse: local positioning, six touch targets, scrolling, long-press lock and release verified.');
  const positioned = { ...track, x: 180 };
  const grip = await panelPoint('mouse-panel-handle');
  const steadyTap = await trace(async () => {
    await touch('touchStart', [left]);
    await touch('touchMove', [{ ...left, x: left.x + 3 }]);
    await touch('touchEnd');
  }, leftButtonPair);
  assert.deepEqual(steadyTap.map(e => e.action), ['move', 'down', 'up'], 'Tap jitter must not start a drag');
  const oneFingerDrag = await trace(async () => {
    await touch('touchStart', [left]);
    await touch('touchMove', [{ ...left, x: left.x - 32 }]);
    await touch('touchMove', [{ ...left, x: left.x - 48, y: left.y + 16 }]);
    await touch('touchEnd');
  }, leftButtonPair);
  const drop = oneFingerDrag.at(-1);
  const lastMove = oneFingerDrag.at(-2);
  assert.equal(lastMove.action, 'move');
  assert.ok(drop.x < oneFingerDrag[0].x && drop.y > oneFingerDrag[0].y, 'Dragging continues outside the left button');
  assert.deepEqual([drop.x, drop.y], [lastMove.x, lastMove.y], 'The last move precedes the release at the drop point');
  assert.deepEqual(await panelPoint('mouse-panel-handle'), grip, 'Dragging with the left button leaves the panel in place');
  const movedGrip = { ...grip, y: grip.y - 90 };
  const continued = await trace(async () => {
    await touch('touchStart', [track]);
    await touch('touchMove', [positioned]);
    await evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(true)))');
    await touch('touchStart', [positioned, grip]);
    await touch('touchMove', [{ ...track, x: 130 }, movedGrip]);
    await touch('touchEnd');
  }, []);
  assert.ok(continued.length && continued.at(-1).x < continued[0].x, 'A grip touch cannot interrupt cursor motion');
  assert.deepEqual(await panelPoint('mouse-panel-handle'), grip);
  for (const [key, expected] of [[left, leftButtonPair], [right, rightButtonPair], [wheel, [['wheel', -1]]]]) {
    const handle = { ...grip, id: 2 };
    await trace(async () => {
      await touch('touchStart', [key]);
      await touch('touchStart', [key, handle]);
      await touch('touchMove', [key === wheel ? { ...key, y: key.y - 36 } : key, { ...movedGrip, id: 2 }]);
      await touch('touchEnd');
    }, expected);
    assert.deepEqual(await panelPoint('mouse-panel-handle'), grip, 'The active button owns the gesture');
    const blocked = await trace(async () => {
      await touch('touchStart', [handle]);
      await touch('touchStart', [key, handle]);
      await touch('touchEnd');
    }, []);
    assert.deepEqual(blocked, [], 'A grip touch blocks virtual buttons');
  }
  const reverseDrag = await trace(async () => {
    await touch('touchStart', [track]);
    await touch('touchMove', [positioned]);
    await touch('touchStart', [positioned, left]);
    await touch('touchMove', [{ ...track, x: 120 }, { ...left, y: left.y + 16 }]);
    await touch('touchEnd');
  }, leftButtonPair);
  const dragStart = reverseDrag.findIndex(e => e.action === 'down');
  assert.ok(reverseDrag.slice(dragStart + 1, -1).some(e => e.action === 'move' && e.x < reverseDrag[dragStart].x),
    'A finger already positioning the cursor must keep moving it after the left button goes down');
  assert.equal(reverseDrag.at(-1).y, reverseDrag[dragStart].y, 'Only the desktop finger steers a two-finger drag');
  for (const panelFirst of [true, false]) {
    await trace(async () => {
      await touch('touchStart', [panelFirst ? right : track]);
      await touch('touchStart', [right, track]);
      await touch('touchEnd');
    }, rightButtonPair);
    const mixedWheel = await trace(async () => {
      await touch('touchStart', [panelFirst ? wheel : track]);
      await touch('touchStart', [wheel, track]);
      await touch('touchMove', [{ ...wheel, y: wheel.y - 36 }, track]);
      if (panelFirst) await delay(530);
      await touch('touchEnd');
    }, [['wheel', -1]]);
    assert.equal(mixedWheel.filter(e => e.action === 'move').length, 1, 'Only the wheel target is positioned');
  }
  for (const key of [right, wheel]) {
    await trace(async () => {
      await touch('touchStart', [key]);
      await touch('touchCancel');
    }, []);
  }
  // No synthetic tap delay: the panel action and following swipe must fit
  // inside the first tap's double-click window.
  for (const [key, actions] of [[right, rightButtonPair], [wheel, [['down', 'middle'], ['up', 'middle']]]]) {
    const sequence = await trace(async () => {
      await tapStage();
      await touch('touchStart', [key]);
      await touch('touchEnd');
      await touch('touchStart', [track]);
      await touch('touchMove', [{ ...track, x: 215 }]);
      await touch('touchEnd');
    }, [...leftButtonPair, ...actions]);
    assert.equal(sequence.at(-1).action, 'move');
  }
  await trace(async () => {
    await tapStage();
    await touch('touchStart', fingersAt(370));
    await touch('touchEnd');
  }, [...leftButtonPair, ...rightButtonPair]);
  await trace(async () => {
    await tapStage();
    await touch('touchStart', fingersAt(370));
    await touch('touchMove', fingersAt(406));
    await touch('touchEnd');
  }, [...leftButtonPair, ['wheel', 1]]);
  // Send the first contact's motion and the second contact in one CDP batch
  // so a slow test runner cannot consume the join window between events.
  await trace(async () => {
    await tapStage();
    await touch('touchStart', [fingersAt(370)[0]]);
    await Promise.all([
      touch('touchMove', [fingersAt(378)[0]]),
      touch('touchStart', fingersAt(378)),
    ]);
    await touch('touchMove', fingersAt(414));
    await touch('touchEnd');
  }, [...leftButtonPair, ['wheel', 1]]);
  await trace(async () => {
    await tapStage();
    await tapStage();
  }, [...leftButtonPair, ...leftButtonPair]);
  const confirmedDrag = await trace(async () => {
    await tapStage();
    await touch('touchStart', [track]);
    await touch('touchMove', [{ ...track, x: 165 }]);
    await delay(80);
    await touch('touchEnd');
  }, [...leftButtonPair, ...leftButtonPair]);
  assert.equal(confirmedDrag.at(-2).action, 'move');
  assert.notEqual(confirmedDrag.at(-1).x, confirmedDrag[0].x);
  await trace(async () => {
    await tapStage();
    await touch('touchStart', [track]);
    await delay(550);
    await touch('touchEnd');
  }, leftButtonPair);
  const delayedSecondDrag = await trace(async () => {
    await tapStage();
    await touch('touchStart', [track]);
    await delay(550);
    await touch('touchMove', [{ ...track, x: 165 }]);
    await touch('touchEnd');
  }, [...leftButtonPair, ...leftButtonPair]);
  assert.notEqual(delayedSecondDrag.at(-1).x, delayedSecondDrag[0].x);
  const handoff = await trace(async () => {
    await tapStage();
    await click(215, 300);
    await tapElement(select('mouse-right'));
  }, [...leftButtonPair, ...leftButtonPair, ...rightButtonPair]);
  const downs = handoff.filter(e => e.action === 'down');
  assert.deepEqual([downs[2].x, downs[2].y], [downs[1].x, downs[1].y],
    'A real mouse can take over immediately after touch and update the virtual cursor');
  const wheelHandoff = await trace(async () => {
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 280, y: 400, deltaX: 0, deltaY: 100 });
    await delay(65);
    await tapElement(select('mouse-right'));
  }, [['wheel', -1], ...rightButtonPair]);
  assert.deepEqual([wheelHandoff.at(-1).x, wheelHandoff.at(-1).y], [wheelHandoff[0].x, wheelHandoff[0].y]);
  for (const end of ['unlock', 'blur', 'close']) {
    const before = (await sent()).length;
    await tapElement(select('mouse-lock'));
    assert.ok(await evaluate(select('mouse-panel-handle') + '.disabled && ' + select('mouse-panel-settings') + '.disabled'));
    if (end === 'unlock') {
      const physical = await trace(async () => {
        await click(180, 350);
        await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 200, y: 350, deltaX: 0, deltaY: 100 });
      }, []);
      assert.deepEqual(physical, [], 'A real mouse must not move or release the locked virtual button');
    }
    for (const dx of [-30, 30]) {
      await touch('touchStart', [{ x: 160, y: 370 }]);
      await touch('touchMove', [{ x: 160 + dx, y: 370 }]);
      await touch('touchEnd');
    }
    assert.deepEqual(await buttonsSince(before), [['down', 'left']]);
    if (end === 'blur') await evaluate("window.dispatchEvent(new Event('blur'))");
    else if (end === 'unlock') await tapElement(select('mouse-lock'));
    else {
      await openToolbarFromMouse();
      await tapElement(select('dock-menu'));
      await until(mouseSwitch);
      await tapElement(mouseSwitch);
    }
    assert.deepEqual(await buttonsSince(before), leftButtonPair);
    if (end === 'unlock') {
      // A physical drag in progress also takes priority over panel and stage taps.
      const physicalButton = type => cdp('Input.dispatchMouseEvent', {
        type, x: 175, y: 360, button: 'left', clickCount: 1,
      });
      await trace(async () => {
        await physicalButton('mousePressed');
        await touch('touchStart', [right]);
        await touch('touchEnd');
        await tapStage();
        await physicalButton('mouseReleased');
      }, leftButtonPair);
    }
  }
  await assertMouseHidden();
  // Use a physical click so the stage fingers stay down during the panel change.
  await tapElement(select('mobile-dock-expand'));
  await trace(async () => {
    await touch('touchStart', fingersAt(320));
    await touch('touchMove', fingersAt(357));
    await openMousePanel(clickButton);
    await touch('touchMove', fingersAt(396));
    await touch('touchEnd');
  }, [['wheel', 1], ['wheel', 1]]);
  const throughClose = await trace(async () => {
    await touch('touchStart', [track]);
    await touch('touchMove', [{ ...track, x: 170 }]);
    await evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(true)))');
    await clickButton(select('mobile-dock-expand'));
    await until(select('dock-menu'));
    await clickButton(select('dock-menu'));
    await until(mouseSwitch);
    await clickButton(mouseSwitch);
    await until(select('mobile-dock-expand'));
    await touch('touchMove', [{ ...track, x: 140 }]);
    await touch('touchEnd');
  }, []);
  assert.ok(throughClose.length >= 2 && throughClose.at(-1).x < throughClose[0].x,
    'Closing the virtual mouse does not cancel an active swipe');
  await assertMouseHidden();
  await trace(tapStage, leftButtonPair);
  await tapElement(select('mobile-dock-expand'));
  await tapElement(mouseMode);
  await tapElement(select('dock-menu'));
  await until(select('session-menu'));
  assert.equal(await evaluate(mouseSwitch), null, 'Touch mode has no virtual mouse control');
  await tapElement(select('dock-collapse'));
  assert.equal(await evaluate(select('mouse-panel-pointer')), null);
  {
    const direct = { id: 1, x: 120, y: 335 };
    const held = await trace(async () => {
      await touch('touchStart', [direct]);
      await delay(550);
      await touch('touchEnd');
    }, rightButtonPair);
    assert.deepEqual([held.at(-1).x, held.at(-1).y], [393, 285], 'Direct touch targets the finger');
    await trace(async () => {
      await touch('touchStart', [direct]);
      await touch('touchMove', [{ ...direct, y: 380 }]);
      await touch('touchEnd');
    }, leftButtonPair);
    const outside = await trace(async () => {
      await touch('touchStart', [{ ...direct, y: 150 }]);
      await touch('touchMove', [direct]);
      await touch('touchEnd');
    }, []);
    assert.deepEqual(outside, [], 'A drag starting on the letterbox bar never grabs an edge pixel');
    await trace(async () => {
      await touch('touchStart', [fingersAt(350)[0]]);
      await Promise.all([
        touch('touchMove', [fingersAt(366)[0]]),
        touch('touchStart', fingersAt(366)),
      ]);
      await touch('touchMove', fingersAt(414));
      await touch('touchEnd');
    }, [['wheel', 1]]);
    for (const count of [2, 3]) {
      const contacts = y => [100, 165, 230].slice(0, count).map((x, i) => ({ id: i + 1, x, y }));
      const interrupted = await trace(async () => {
        await touch('touchStart', contacts(330));
        await evaluate("window.dispatchEvent(new Event('blur'))");
        await touch('touchMove', contacts(360));
        await touch('touchMove', contacts(410));
        await touch('touchEnd');
      }, []);
      assert.deepEqual(interrupted, [], 'Old contacts cannot restart gestures after blur');
      await trace(async () => {
        await touch('touchStart', contacts(330));
        await touch('touchMove', contacts(378));
        await touch('touchEnd');
      }, [['wheel', 1]]);
    }
    const touchTwoTap = await trace(async () => { await twoFingers(fingersAt(370)); }, []);
    assert.deepEqual(touchTwoTap, [], 'Touch mode uses single-finger long-press for right-click instead of two-finger tap');
    assert.deepEqual(await evaluate('[window.__rd.gesturePhase, window.__rd.activePointers]'), ['idle', 0]);
  }
  const touchScroll = await twoFingers(fingersAt(370), fingersAt(418), fingersAt(442));
  assert.ok(touchScroll.some(e => e.action === 'wheel'));
  const targets = touchScroll.filter(e => e.action === 'move');
  assert.ok(targets.length && targets.every(e => Math.abs(e.x - 640) <= 1 && Math.abs(e.y - 400) <= 1));
  assert.ok(await evaluate(matchesFit));
  await tapElement(select('mobile-dock-expand'));
  await tapElement(mouseMode);
  await assertMouseHidden();
  await tapElement(select('dock-collapse'));
  for (const nativeFallback of [false, true]) {
    if (nativeFallback) {
      await evaluate(`window.omitSecondaryPointer = e => {
        if (e.pointerType === 'touch' && !e.isPrimary) e.stopImmediatePropagation();
      }; document.addEventListener('pointerdown', window.omitSecondaryPointer, true)`);
    }
    const pair = fingersAt(370);
    const heldMouse = await trace(async () => {
      await touch('touchStart', [pair[0]]);
      await delay(550);
      await touch('touchEnd');
    }, []);
    assert.deepEqual(heldMouse, [], 'Mouse mode disables single-finger long-press right-click and ignores slow hold release');
    assert.deepEqual(await evaluate('[window.__rd.gesturePhase, window.__rd.activePointers]'), ['idle', 0]);
    const nextTap = await twoFingers(pair, pair.map(point => ({ ...point, y: point.y + 11 })));
    assert.deepEqual(nextTap.filter(e => e.action !== 'move').map(e => [e.action, e.button]), rightButtonPair,
      'A fresh two-finger tap in mouse mode right-clicks and tolerates small vertical jitter');
    assert.ok(await evaluate(matchesFit), 'A two-finger tap leaves the viewport in place');
    if (nativeFallback) await evaluate("document.removeEventListener('pointerdown', window.omitSecondaryPointer, true)");
  }
  // Simulate coalesced movement: only the lift events reach the app with the latest positions.
  // Chrome lifts the first (stationary) finger before reporting the moving finger's pointerup.
  await evaluate(`window.omitPairMoves = e => e.stopImmediatePropagation();
    for (const type of ['pointermove', 'touchmove']) document.addEventListener(type, window.omitPairMoves, true)`);
  const [anchor, moving] = fingersAt(370);
  const localPinch = await twoFingers([anchor, moving], [anchor, { ...moving, x: moving.x + 160 }]);
  await evaluate(`for (const type of ['pointermove', 'touchmove'])
    document.removeEventListener(type, window.omitPairMoves, true)`);
  assert.deepEqual(localPinch, [], 'Lifting the stationary finger first must not trigger a remote right click');
  const zoomed = await evaluate(canvas + '.getBoundingClientRect().toJSON()');
  assert.ok(zoomed.height > 740, 'Pinching apart zooms the viewed desktop beyond the phone height');
  assert.ok(Math.abs(zoomed.width - 390 * 4) < 1, 'Pinching past the limit stops at four times the fitted width');
  const localPan = await twoFingers(fingersAt(370), ...[24, 48, 72].map(dy => fingersAt(370 + dy)));
  assert.deepEqual(localPan, [], 'Panning the zoomed desktop never scrolls the remote host');
  await trace(async () => {
    const threeZoomed = y => [100, 165, 230].map((x, i) => ({ id: i + 1, x, y }));
    await touch('touchStart', threeZoomed(370));
    await touch('touchMove', threeZoomed(418));
    await touch('touchEnd');
  }, [['wheel', 1]]);
  const panned = await evaluate(canvas + '.getBoundingClientRect().toJSON()');
  assert.ok(panned.top > zoomed.top + 30 && Math.abs(panned.height - zoomed.height) < 1);
  const nearBottom = await twoFingers(fingersAt(370), fingersAt(510), fingersAt(680));
  assert.deepEqual(nearBottom, [], 'Dragging beyond the viewport margin only moves the local desktop');
  const dragged = await evaluate(canvas + '.getBoundingClientRect().toJSON()');
  assert.ok(dragged.top > 220 && Math.abs(dragged.height - zoomed.height) < 1,
    'The zoomed desktop can move well past the top edge padding without changing scale');

  const cornerDx = 195 - dragged.right;
  const cornerDy = 370 - dragged.bottom;
  const swipes = Math.ceil(Math.max(Math.abs(cornerDx) / 140, Math.abs(cornerDy) / 300));
  for (let swipe = 0; swipe < swipes; swipe++) {
    const dx = Math.round(cornerDx * (swipe + 1) / swipes) - Math.round(cornerDx * swipe / swipes);
    const dy = Math.round(cornerDy * (swipe + 1) / swipes) - Math.round(cornerDy * swipe / swipes);
    const translated = fraction => fingersAt(370 + dy * fraction).map(finger => ({ ...finger, x: finger.x + dx * fraction }));
    assert.deepEqual(await twoFingers(fingersAt(370), translated(0.5), translated(1)), [],
      'Continuing a local pan must not send remote input');
  }
  const centeredCorner = await evaluate(canvas + '.getBoundingClientRect().toJSON()');
  assert.ok(Math.abs(centeredCorner.right - 195) < 2 && Math.abs(centeredCorner.bottom - 370) < 2,
    'The enlarged remote bottom-right corner can be dragged to the center of the phone viewport');
  assert.ok(Math.abs(centeredCorner.width - zoomed.width) < 1 && Math.abs(centeredCorner.height - zoomed.height) < 1,
    'Repositioning the corner preserves the zoom level');
  const beforeFit = await evaluate(viewInputs);
  await tapElement(select('mobile-dock-expand'));
  await tapElement(select('dock-display'));
  await tapElement(select('mobile-fit-screen'));
  await until(matchesFit);
  await until(select('mobile-dock-expand'));
  assert.deepEqual(await evaluate(viewInputs), beforeFit, 'Fitting the desktop only changes the local view');
  assert.deepEqual(browserErrors, []);

  // CDP touch emulation keeps gesture state across document navigations in the same tab.
  await closeTestTab();
  await openMobileTestTab();
  const ux = new URL(appUrl);
  ux.searchParams.set('mobileUx', '1');
  ux.searchParams.set('checkLocale', '1');
  ux.searchParams.set('platform', 'Mac OS');
  await cdp('Page.navigate', { url: ux.href });
  await unlockScreen(evaluate, until);
  const savedList = select('device-list');
  await until(savedList);
  await evaluate(select('mobile-open-settings') + '.click()');
  const languageSelect = select('settings-language-select');
  await until(languageSelect);
  await until(select('settings-opt-view-only'));
  assert.equal(await evaluate(select('settings-opt-lock-after-end')), null, 'Mobile settings retire the separate lock menu');
  for (const [language, option, title, manifest] of [
    ['en', 'English', 'RustDesk Web Client', '/manifest.webmanifest'],
    ['zh-CN', '简体中文', 'RustDesk 网页客户端', '/manifest.zh-CN.webmanifest'],
  ]) {
    await evaluate(languageSelect + '.click()');
    await until(list);
    await evaluate(`Array.from(${list}.querySelectorAll('[role="option"]'))
      .find(item => item.textContent.trim() === ${JSON.stringify(option)}).click()`);
    await until(`document.documentElement.lang === ${JSON.stringify(language)} && document.title === ${JSON.stringify(title)}`);
    assert.equal(await evaluate("document.querySelector('link[rel=manifest]').getAttribute('href')"), manifest);
    assert.deepEqual(await evaluate(`fetch(${JSON.stringify(manifest)}).then(response => response.json())
      .then(data => [data.lang, data.name, data.id])`), [language, title, '/']);
  }
  await evaluate(select('mobile-settings-back') + '.click()');
  await until(savedList);
  await until("document.documentElement.dataset.theme === 'dark'");
  const chromeTint = "document.querySelector('meta[name=theme-color]').content";
  const documentSurfaces = ['document.documentElement', 'document.body', 'document.getElementById("root")'];
  assert.equal(await evaluate(chromeTint), '#121519');
  assert.deepEqual(await evaluate('window.splashBorder'),
    ['rgb(29, 142, 245)', ...Array(3).fill('rgba(0, 0, 0, 0)')],
    'the dark startup indicator must show only a blue arc');
  for (const surface of documentSurfaces) {
    assert.equal(await css(surface, 'backgroundColor'), 'rgb(18, 21, 25)');
    assert.equal(await css(surface, 'colorScheme'), 'dark only');
  }
  assert.equal(await css('document.documentElement', 'position'), 'static');
  assert.equal(await evaluate(`(() => {
    const edge = document.elementFromPoint(innerWidth / 2, innerHeight - 1);
    return document.getElementById('root').contains(edge);
  })()`), true);
  assert.equal(await evaluate(select('peer-id') + '.value'), '');
  assert.match(await evaluate(savedList + '.textContent'), /工作 Mac/);
  assert.equal(await evaluate("document.querySelectorAll('[data-testid=\"device-list\"]').length"), 1);
  assert.equal(await evaluate(select('recent-id-toggle')), null);
  const screenshotDir = process.env.RUSTDESK_UX_SCREENSHOT_DIR;
  const saveScreenshot = async (name) => {
    if (!screenshotDir) return;
    await mkdir(screenshotDir, { recursive: true });
    const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(screenshotDir, name), Buffer.from(data, 'base64'));
  };
  if (screenshotDir) await until(`!document.getElementById('app-splash') ||
    getComputedStyle(document.getElementById('app-splash')).opacity === '0'`);
  await saveScreenshot('01-recent-devices.png');
  const macRow = savedList + '.querySelector("li:first-child button")';
  await tapElement(macRow);
  assert.equal(await evaluate(select('peer-id') + '.value'), '987 654 321');
  assert.deepEqual(await evaluate('window.openedConnections'), []);
  await until(select('password-confirm-connect'));
  assert.match(await evaluate(select('password-modal') + '.textContent'), /请输入「987 654 321」的访问密码。/);
  await tapElement(select('password-confirm-connect'));
  await until('window.finishLocalizedConnect');
  assert.equal(await evaluate(select('detail') + '.textContent'), '正在连接远程设备…');
  await evaluate('window.finishLocalizedConnect()');
  await until(select('mobile-dock-expand'));
  assert.equal(await evaluate("window.sent.find(e => e.type === 'connect').peerId"), '987654321');

  const sessionTip = select('session-tip');
  const tipMatches = pattern => until(`${pattern}.test(${sessionTip}?.textContent ?? '')`);
  await tapElement(select('mobile-dock-expand'));
  const compactToolbarIme = select('dock-remote-ime');
  assert.equal(await evaluate(compactToolbarIme), null);
  await tapElement(select('dock-menu'));
  const mobileIme = select('session-remote-ime');
  const mobileImeLabel = mobileIme + '.closest("label")';
  await until(mobileIme);
  assert.equal(await evaluate(mobileImeLabel + '.textContent'), '远端输入法');
  assert.equal(await evaluate(select('menu-switch-ime')), null);
  for (const enabled of [true, false]) {
    const row = await evaluate(mobileImeLabel + '.getBoundingClientRect().toJSON()');
    await tap(enabled ? row.left + 3 : row.right - 3, row.top + row.height / 2);
    assert.equal(await evaluate(mobileIme + '.checked'), enabled);
    assert.equal(await evaluate(sessionTip), null, 'The mobile IME switch shows its state');
    assert.equal(await evaluate("JSON.parse(localStorage.getItem('rd_web_display_prefs')).useRemoteIme"), enabled);
  }
  assert.equal(await evaluate(select('session-view-only-toggle')), null);
  assert.equal(await evaluate(select('menu-files')), null);
  assert.equal(await evaluate(select('dock-files') + '.textContent'), '传输');
  for (const id of ['session-privacy-toggle', 'session-clipboard-sync']) {
    assert.equal(await evaluate(select(id) + '.closest("label").querySelector(".rd-settings-help-button")'), null);
  }
  await checkMenuRowSpacing();
  await evaluate(`window.sessionSocket.onmessage({ data: JSON.stringify({ type: 'restartPermission', allowed: true }) })`);
  const restartVisible = `${select('session-menu')}.textContent.includes('重启设备')`;
  await until(select('session-menu'));
  assert.equal(await evaluate(restartVisible), false, 'Restart stays hidden even when allowed');
  const clipboardSent = "window.sent.filter(e => e.type === 'clipboard').map(e => e.text)";
  const clipboardTip = select('clipboard-tip');
  await evaluate(`(() => {
    window.localClip = 'first';
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      readText: async () => window.localClip,
      writeText: async () => { throw new DOMException('Denied', 'NotAllowedError'); },
    } });
    navigator.permissions.query = async () => ({ state: 'granted' });
  })()`);
  await tapElement(select('session-clipboard-sync') + '.closest("label")');
  await until(clipboardSent + '.length === 1');
  await evaluate(`window.sessionSocket.onmessage({ data: JSON.stringify({ type: 'clipboard', text: 'old remote copy' }) })`);
  await until(clipboardTip);
  for (const width of [320, 390]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 740, deviceScaleFactor: 1, mobile: true });
    await until(`innerWidth === ${width}`);
    const geometry = await evaluate(`(() => {
      const tip = ${clipboardTip};
      const rect = tip.getBoundingClientRect();
      return {
        fits: rect.left >= 0 && rect.right <= innerWidth && tip.scrollWidth <= tip.clientWidth,
        actions: [...tip.querySelectorAll('button')].map(button => {
          const box = button.getBoundingClientRect();
          return { width: box.width, height: box.height };
        }),
      };
    })()`);
    assert.ok(geometry.fits, 'Clipboard prompt stays inside the phone viewport');
    assert.ok(geometry.actions.every(({ width, height }) => width >= 44 && height >= 44),
      'Both clipboard actions keep 44px touch targets');
  }
  await tapElement(clipboardTip + '.lastElementChild');
  const returnWithCopy = text => evaluate(`window.localClip = ${JSON.stringify(text)}; window.dispatchEvent(new Event('focus'))`);
  await returnWithCopy('new local copy');
  await until(clipboardSent + '.length === 2');
  assert.equal(await evaluate(clipboardTip), null, 'A dismissed clipboard prompt stays dismissed on return');
  const beforeActionsDismiss = await evaluate(viewInputs);
  await tap(60, 80);
  assert.deepEqual(await evaluate(viewInputs), beforeActionsDismiss, 'Dismissing Actions does not click at the remote cursor');
  await tap(120, 360);
  assert.ok((await evaluate(viewInputs)).length > beforeActionsDismiss.length, 'next tap should control the remote again');

  await tapElement(select('capsule-keyboard'));
  await until(select('soft-input'));
  const pasteMessages = await evaluate(`(() => {
    const input = ${select('soft-input')};
    const paste = text => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', text);
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    };
    const start = window.sent.length;
    const socket = window.sessionSocket;
    const send = socket.send;
    socket.send = function(data) {
      if (JSON.parse(data).type === 'clipboard') throw new Error('Clipboard send failed');
      return send.call(this, data);
    };
    try { paste('unsent text'); } finally { socket.send = send; }
    paste('字'.repeat(90000));
    paste('有效🙂');
    return window.sent.slice(start).filter(e => ['clipboard', 'key', 'text'].includes(e.type));
  })()`);
  assert.deepEqual(pasteMessages, [
    { type: 'clipboard', text: '有效🙂' }, { type: 'text', text: '有效🙂' },
  ], 'Only a successfully synchronized soft-keyboard paste may forward text');
  await tapElement(select('soft-hide'));
  await tapElement(select('mobile-dock-expand'));
  await tapElement(select('dock-menu'));
  await tapElement(select('session-clipboard-sync') + '.closest("label")');
  await tap(60, 80);
  // A user can arrive with a saved view-only preference even without a mobile toggle.
  await evaluate("localStorage.setItem('rd_web_display_prefs', JSON.stringify({...JSON.parse(localStorage.rd_web_display_prefs), viewOnly:true}))");
  await connect('Windows');
  await until(select('mobile-capsule') + '.querySelector("[data-testid=resume-control]")');
  assert.equal(await evaluate(select('capsule-keyboard')), null);
  const beforeWatching = await evaluate(viewInputs);
  await tap(120, 360);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
  assert.deepEqual(await evaluate(viewInputs), beforeWatching);
  await tapElement(select('mobile-dock-expand'));
  assert.match(await evaluate(select('resume-control') + '.getAttribute("aria-label")'), /仅查看模式.*恢复控制/);
  assert.equal(await evaluate(select('resume-control') + '.textContent'), '恢复控制');
  await tapElement(select('dock-collapse'));
  await saveScreenshot('02-view-only.png');
  await tapElement(select('resume-control'));
  await until(select('resume-control') + ' === null');
  assert.equal(await evaluate(sessionTip), null, 'Resuming control updates the mobile dock silently');
  assert.equal(await evaluate(select('capsule-keyboard') + '.disabled'), false);
  assert.deepEqual(await evaluate(viewInputs), beforeWatching);
  assert.equal(await evaluate("JSON.parse(localStorage.getItem('rd_web_display_prefs')).viewOnly"), false);
  await evaluate("localStorage.removeItem('rd_web_locale')");
  console.log('Mobile UX: one recent list stays visible with a blank ID; view-only blocks touch and keyboard until restored from the dock.');

  await connect('Windows');
  await until(select('mobile-dock-expand'));
  await tapElement(select('mobile-dock-expand'));
  await tapElement(select('dock-menu'));
  await tapElement(mobileImeLabel);
  await tapElement(select('dock-keyboard'));
  await until(select('virtual-keyboard') + ' && !' + select('virtual-keyboard') + '.inert');
  const sentImeKeys = "window.sent.filter(e => e.type === 'key' || e.type === 'text')";
  const keyboardSwitch = select('soft-keyboard-switch');
  async function assertKeyboardSelection(mode) {
    const label = await evaluate(keyboardSwitch + '.textContent.trim()');
    assert.match(label, mode === 'system' ? /^(切换到虚拟键盘|Switch to virtual keyboard)$/ : /^(切换到系统键盘|Switch to system keyboard)$/);
    assert.equal(await css(keyboardSwitch, 'fontSize'), '13px');
    for (const action of [keyboardSwitch, select('soft-hide')]) {
      assert.equal(await css(action, 'height'), '36px');
      assert.equal(await css(action, 'borderTopWidth'), '0px');
      assert.equal(await css(action, 'backgroundColor'), 'rgba(0, 0, 0, 0)');
    }
    assert.equal(await evaluate(keyboardSwitch + '.nextElementSibling === ' + select('soft-hide')), true);
    assert.ok(await evaluate(keyboardSwitch + '.querySelector("svg") !== null'));
  }
  await assertKeyboardSelection('virtual');
  const imeStart = await evaluate(sentImeKeys + '.length');
  const virtualKeyboard = select('virtual-keyboard');
  const keyboardGrip = select('keyboard-drag-handle');
  assert.equal(await evaluate(keyboardGrip), null, 'Touch keyboards stay docked without a drag handle');
  const pageSwitch = select('virtual-keyboard-page');
  const virtualChar = character => `${virtualKeyboard}.querySelector('[aria-label="${character}"]')`;
  await tapElement(virtualChar('q'));
  await tapElement(virtualKeyboard + '.querySelector("[data-key=Space]")');
  await tapElement(virtualChar('2'));
  await tapElement(pageSwitch);
  await tapElement(virtualChar(','));
  await tapElement(pageSwitch);
  await tapElement(select('soft-shortcut-toggle'));
  const languagePanel = select('soft-shortcut-settings');
  const convertOption = languagePanel + '.querySelector(\'[data-shortcut-option=":Convert"]\')';
  const languageGroup = convertOption + '.closest("fieldset")';
  assert.match(await evaluate(languageGroup + '.querySelector("legend").textContent'), /^(语言键|Language keys)$/);
  assert.equal(await evaluate(languageGroup + '.querySelector(\'[data-shortcut-option=":Lang1"]\').textContent'), '한/영');
  assert.equal(await evaluate(languageGroup + '.querySelector(\'[data-shortcut-option=":Tab"]\')'), null);
  await tapElement(convertOption);
  assert.equal(await evaluate(convertOption + '.getAttribute("aria-pressed")'), 'true');
  await tapElement(select('soft-shortcut-toggle'));
  const convertKey = select('soft-key-strip') + '.querySelector("[data-function-key=Convert]")';
  await evaluate(convertKey + '.scrollIntoView({ block:"nearest", inline:"nearest" })');
  await tapElement(convertKey);
  assert.deepEqual((await evaluate(sentImeKeys)).slice(imeStart).map(e => [e.action, e.mode, e.rawCode]), [
    ['down', 'map', 0x10], ['up', 'map', 0x10], ['down', 'map', 0x39], ['up', 'map', 0x39],
    ['down', 'map', 0x03], ['up', 'map', 0x03], ['down', 'map', 0x33], ['up', 'map', 0x33],
    ['down', 'map', 0x79], ['up', 'map', 0x79],
  ]);
  await tapElement(keyboardSwitch);
  await until('document.activeElement === ' + select('soft-input'));
  await assertKeyboardSelection('system');
  assert.equal(await evaluate(convertKey), null);
  await tapElement(select('soft-hide'));
  await tapElement(select('capsule-keyboard'));
  await until('document.activeElement === ' + select('soft-input'));
  await assertKeyboardSelection('system');
  await tapElement(select('soft-shortcut-toggle'));
  assert.equal(await evaluate(convertOption), null);
  assert.equal(await evaluate(languagePanel + '.querySelectorAll("legend").length'), 0);
  await tapElement(select('soft-shortcut-toggle'));
  await tapElement(keyboardSwitch);
  await until(convertKey);
  await assertKeyboardSelection('virtual');
  await tapElement(select('soft-hide'));
  await tapElement(select('mobile-dock-expand'));
  await tapElement(select('dock-menu'));
  await tapElement(mobileImeLabel);
  await tapElement(select('dock-keyboard'));
  await until('document.activeElement === ' + select('soft-input'));
  await tapElement(keyboardSwitch);
  await until(select('virtual-keyboard'));
  await tapElement(select('soft-hide'));
  await tapElement(select('capsule-keyboard'));
  await until(select('virtual-keyboard'));

  // A transport retry stays in this session; an explicit new connection starts from the IME preference.
  await evaluate('window.sessionSocket.close()');
  await until(select('auto-reconnect-status'));
  await evaluate("window.dispatchEvent(new Event('online'))");
  await until(select('capsule-keyboard'));
  await tapElement(select('capsule-keyboard'));
  await until(select('virtual-keyboard'));
  await tapElement(select('soft-hide'));
  await tapElement(select('mobile-dock-expand'));
  await tapElement(select('dock-menu'));
  await tapElement(select('session-menu') + '.querySelector("button.destructive")');
  await tapElement(select('confirm-action-submit'));
  await until(select('connect'));
  await tapElement(select('connect'));
  await until(select('password-confirm-connect'));
  await tapElement(select('password-confirm-connect'));
  await until(select('capsule-keyboard'));
  await tapElement(select('capsule-keyboard'));
  await until('document.activeElement === ' + select('soft-input'));

  await connect();
  await until(select('mobile-dock-expand'));
  assert.equal(await evaluate(select('session-tip')), null);
  await until("document.documentElement.dataset.theme === 'dark'");
  await tapElement(select('mobile-dock-expand'));
  await tap(100, 360);
  assert.deepEqual((await sent()).filter(e => e.type === 'mouse').map(e => e.action), ['move', 'down', 'up']);
  await until(select('mobile-dock-expand'));
  console.log('Expanded toolbar: an outside tap collapses the toolbar and reaches the gateway.');
  await tapElement(select('mobile-dock-expand'));
  await tapElement(select('dock-menu'));
  assert.equal(await evaluate(hasPrivacySwitch), true);
  assert.equal(await evaluate(sessionTip), null, 'Mobile menu selection needs no toast');
  const connectionDetails = select('screen-connection-details');
  assert.equal(await evaluate(connectionDetails + ' === null'), true);
  assert.equal(await evaluate(select('dock-more') + ' === null'), true);
  assert.equal(await evaluate(select('action-gestures') + ' === null'), true);
  assert.equal(await evaluate(select('gesture-guide') + ' === null'), true);
  assert.equal(await evaluate(select('mobile-quick-keys') + ' === null'), true);
  assert.equal(await evaluate(select('session-reverse-scroll') + ' === null'), true);
  await tapElement(select('dock-display'));
  assert.equal(await evaluate(sessionTip), null, 'Mobile menu selection needs no toast');
  assert.equal(await evaluate(connectionDetails + ' === null'), true);
  assert.equal(await evaluate(select('mobile-connection-info') + ' === null'), true);
  assert.equal(await evaluate(select('live-connection-badge') + ' === null'), true);
  assert.equal(await evaluate(select('dock-monitor')), null);
  assert.equal(await evaluate(select('dock-files')), null, 'Transfer requires host permission');
  assert.equal(await evaluate(select('dock-display') + '.classList.contains("selected")'), true);
  assert.equal(await css(select('mobile-dock'), 'backgroundColor'), 'rgba(34, 36, 41, 0.92)');
  assert.equal(await css(select('mobile-dock'), 'borderTopColor'), 'rgba(255, 255, 255, 0.1)');
  assert.equal(await css(select('dock-keyboard'), 'color'), 'rgb(244, 246, 248)');
  assert.equal(await css(select('dock-collapse'), 'color'), 'rgb(244, 246, 248)');
  assert.equal(await css(select('dock-display'), 'color'), 'rgb(139, 202, 255)');
  assert.equal(await css(select('dock-display'), 'backgroundColor'), 'rgba(0, 0, 0, 0)',
    'The selected mobile control must not paint a rectangular background');
  {
    const luminance = channels => channels.map(c => c / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    const contrast = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const channels = value => value.match(/[\d.]+/g).map(Number);
    const surface = channels(await css(select('mobile-dock'), 'backgroundColor'));
    await cdp('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-contrast', value: 'more' },
    ] });
    const edge = channels(await css(select('mobile-dock'), 'borderTopColor'));
    await setSystemTheme('dark');
    for (const backdrop of [0, 255]) {
      const effective = surface.slice(0, 3).map(c => c * surface[3] + backdrop * (1 - surface[3]));
      const border = edge.slice(0, 3).map((c, i) => c * edge[3] + effective[i] * (1 - edge[3]));
      for (const button of ['dock-keyboard', 'dock-collapse', 'dock-display']) {
        assert.ok(contrast(channels(await css(select(button), 'color')), effective) >= 4.5,
          'Dark mobile dock ink remains readable against either black or white desktops');
      }
      if (backdrop === 0) assert.ok(contrast(border, [0, 0, 0]) >= 3, 'High-contrast mobile dock edge is visible against black');
    }
  }
  await tapElement(select('dock-display'));
  await tapElement(select('mobile-link-signal'));
  await until(select('diagnostic-overlay'));
  await tapElement(select('diag-close'));
  await until(select('diagnostic-overlay') + ' === null');
  console.log('Tools: signal opens the diagnostic overlay independently of the dock.');
  await tapElement(select('dock-menu'));
  await until(hasPrivacySwitch);
  const privacyOff = select('session-menu') + '.querySelector(\'[data-testid="session-privacy-toggle"]:not(:checked)\')';
  assert.equal(await css(privacyOff, 'backgroundColor'), 'rgb(108, 119, 132)', 'Dark privacy off switch remains recognisable');
  await tapElement(select('dock-display'));
  assert.equal(await evaluate(hasPrivacySwitch), false);
  const fps = select('fps-select');
  assert.equal(await css(fps, 'color'), 'rgb(184, 196, 210)', 'The closed selector value is secondary to its title');
  await tapElement(fps);
  await until(list);
  assert.equal(await evaluate(fps + '.getAttribute("aria-expanded")'), 'true');
  const screenPanel = select('session-menu');
  const selectedOption = `${list}.querySelector('[aria-selected="true"]')`;
  assert.equal(await css(screenPanel, 'backgroundColor'), 'rgb(38, 42, 49)');
  assert.equal(await css(screenPanel, 'borderTopColor'), 'rgb(100, 106, 114)');
  assert.equal(await css(list, 'backgroundColor'), 'rgb(51, 56, 63)', 'The nested dropdown uses a raised surface in dark mobile mode');
  assert.equal(await css(list, 'borderTopColor'), 'rgb(100, 106, 114)');
  assert.equal(await css(fps + '.closest("label")', 'borderTopColor'), 'rgb(67, 75, 85)', 'Dark menu rows have a separate divider tone');
  await setSystemTheme('light');
  assert.equal(await evaluate(chromeTint), '#101418');
  for (const surface of documentSurfaces) {
    assert.equal(await css(surface, 'backgroundColor'), 'rgb(16, 20, 24)');
    assert.equal(await css(surface, 'colorScheme'), 'light only');
  }
  assert.equal(await css(select('mobile-dock'), 'backgroundColor'), 'rgba(34, 36, 41, 0.92)');
  assert.equal(await css(select('dock-display'), 'color'), 'rgb(139, 202, 255)');
  assert.equal(await css(select('dock-display'), 'backgroundColor'), 'rgba(0, 0, 0, 0)',
    'Light mode selection also retains the shared toolbar surface');
  assert.equal(await css(screenPanel, 'backgroundColor'), 'rgb(252, 253, 255)');
  assert.equal(await css(list, 'backgroundColor'), 'rgb(252, 253, 255)');
  assert.equal(await css(list, 'colorScheme'), 'light only');
  assert.equal(await css(selectedOption, 'color'), 'rgb(24, 95, 168)');
  assert.equal(await css(selectedOption, 'backgroundColor'), 'rgb(229, 240, 255)');
  await tapElement(fps);
  assert.equal(await evaluate(fps + '.getAttribute("aria-expanded")'), 'false');
  await tapElement(fps);
  await tapElement(list + '.lastElementChild');
  assert.equal(await evaluate(fps + '.getAttribute("aria-expanded")'), 'false');
  assert.match(await evaluate(fps + '.textContent'), /60 FPS/);
  assert.equal((await sent()).filter(e => e.type === 'mouse').length, 3);
  console.log('Display dropdown: second tap closes, option selection works, no remote mouse events.');
  const abovePanel = await evaluate(`Math.floor(${screenPanel}.getBoundingClientRect().top) - 20`);
  await tapElement(fps);
  const before = (await sent()).length;
  await tap(75, abovePanel);
  await until(select('mobile-dock-expand'));
  assert.equal(await evaluate(list + ' === null'), true);
  assert.equal(await evaluate(select('session-menu') + ' === null'), true);
  assert.deepEqual(await mouseActions(before), [], 'The outside tap only dismisses the display panel and dropdown');
  await tapElement(select('mobile-dock-expand'));
  await tapElement(select('dock-display'));
  const beforeDrag = (await sent()).length;
  await touch('touchStart', [{ x: 80, y: abovePanel }]);
  await delay(440);
  await touch('touchMove', [{ x: 130, y: abovePanel + 25 }]);
  await touch('touchMove', [{ x: 165, y: abovePanel + 40 }]);
  await touch('touchEnd');
  await delay(120);
  const dragActions = (await mouseActions(beforeDrag)).map(e => e.action);
  assert.deepEqual(dragActions.slice(0, 2), ['move', 'down']);
  assert.ok(dragActions.slice(2, -1).includes('move'));
  assert.equal(dragActions.at(-1), 'up');

  const fingers = [75, 115, 155].map((x, id) => ({ x, y: abovePanel, id }));
  const threeFingerScroll = async () => {
    const beforeScroll = (await sent()).length;
    await touch('touchStart', fingers);
    await touch('touchMove', fingers.map(point => ({ ...point, y: point.y + 60 })));
    await touch('touchEnd');
    return (await sent()).slice(beforeScroll).find(e => e.action === 'wheel');
  };
  const originalScroll = await threeFingerScroll();
  assert.ok(originalScroll?.y);
  assert.equal(await evaluate('Boolean(' + select('session-menu') + ')'), true);
  console.log('Display panel: outside taps dismiss it, while drags and three-finger scrolling leave it open.');
  await tapElement(select('dock-display'));
  assert.equal(await evaluate(select('session-menu') + ' === null'), true);
  await tapElement(select('dock-collapse'));
  await until(select('mobile-dock-expand'));
  await tap(180, 355);
  assert.deepEqual((await mouseActions(0)).slice(-3).map(e => e.action), ['move', 'down', 'up']);
  console.log('Collapsed toolbar: remote tap still works.');

  const softbar = select('softbar');
  const toolbarTop = `${softbar}.getBoundingClientRect().top`;
  await evaluate(`(() => {
    const viewport = window.visualViewport;
    let height = viewport.height;
    Object.defineProperty(viewport, 'height', { get: () => height });
    window.setTestViewportHeight = next => {
      height = next;
      viewport.dispatchEvent(new Event('resize'));
    };
  })()`);
  const fullHeight = await evaluate('window.visualViewport.height');
  await evaluate(`(() => {
    localStorage.removeItem('rd_web_soft_function_keys');
    localStorage.setItem('rd_web_soft_shortcuts', JSON.stringify([
      { key: 'Escape', modifiers: [] },
      { key: 'a', modifiers: ['Control'] },
    ]));
  })()`);
  await tapElement(select('mobile-dock-expand'));
  await tapElement(select('dock-keyboard'));
  await until(`${softbar}?.dataset.keyboardMode === 'system'`);
  assert.equal(await evaluate('document.activeElement === ' + select('soft-input')), true);
  await evaluate(`window.setTestViewportHeight(${fullHeight - 260})`);
  await until(`${select('stage')}.dataset.keyboardAvoiding === 'true'`);
  await setSystemTheme('dark');
  await delay(200);
  const systemKeyboardTop = await evaluate(toolbarTop);
  const functionRow = select('soft-function-row');
  const operationRow = select('soft-operation-row');
  async function assertPortraitKeyGap() {
    assert.deepEqual(await evaluate(`[${select('soft-shortcut-toggle')}, ${select('soft-mod-ctrl')}].map(key =>
      ${operationRow}.getBoundingClientRect().top - key.getBoundingClientRect().bottom)`), [4, 4]);
  }
  await assertPortraitKeyGap();
  assert.equal(await css(functionRow, 'backgroundColor'), 'rgba(0, 0, 0, 0)');
  assert.equal(await css(functionRow, 'columnGap'), '4px');
  assert.equal(await css(select('soft-key-strip'), 'columnGap'), '3px');
  await until(`getComputedStyle(${select('soft-mod-ctrl')}).borderColor === 'rgb(64, 69, 76)'`);
  await until(`getComputedStyle(${select('soft-mod-ctrl')}).backgroundColor === 'rgb(48, 53, 60)'`);
  assert.equal(await css(select('soft-shortcut-toggle'), 'backgroundColor'), 'rgb(48, 53, 60)');
  assert.ok(await evaluate(`Math.abs(${operationRow}.getBoundingClientRect().bottom - window.visualViewport.height) < 1`));
  await assertKeyboardSelection('system');
  assert.ok(await evaluate(`${operationRow}.firstElementChild === ${keyboardSwitch} &&
    ${operationRow}.lastElementChild === ${select('soft-hide')}`));
  assert.ok(await evaluate(`(() => {
    const button = ${keyboardSwitch}, rect = button.getBoundingClientRect();
    return [rect.top - 1, rect.bottom + 1].every(y =>
      button.contains(document.elementFromPoint(rect.left + rect.width / 2, y)));
  })()`), 'The keyboard switch retains its original touch area');
  const gap = await evaluate(`(() => {
    const left = ${keyboardSwitch}.getBoundingClientRect(), right = ${select('soft-hide')}.getBoundingClientRect();
    return { x: (left.right + right.left) / 2, y: left.top + left.height / 2 };
  })()`);
  await tap(gap.x, gap.y);
  assert.ok(await evaluate('document.activeElement === ' + select('soft-input')), 'A tap between buttons keeps the native input focused');

  async function checkSwitchInsets(insets) {
    for (const inset of insets) {
      await evaluate(`window.setTestViewportHeight(${fullHeight - inset})`);
      await delay(35);
      assert.equal(await evaluate(toolbarTop), Math.min(systemKeyboardTop, fullHeight - inset - 84),
        'The toolbar stays in place unless the native keyboard would cover it');
      assert.ok(await evaluate(`[${operationRow}, ${functionRow}].every(row =>
        row.getBoundingClientRect().bottom <= visualViewport.height + 1)`));
    }
  }

  await tapElement(keyboardSwitch);
  assert.equal(await evaluate(softbar + '.dataset.keyboardMode'), 'virtual');
  await assertKeyboardSelection('virtual');
  assert.equal(await evaluate(select('soft-input') + ' === null'), true);
  assert.equal(await evaluate(toolbarTop), systemKeyboardTop);
  await checkSwitchInsets([310, 180, 90, 0]);
  assert.equal(await evaluate(virtualKeyboard + '.getBoundingClientRect().height'), 260);
  await tapElement(keyboardSwitch);
  await evaluate(`window.setTestViewportHeight(${fullHeight - 90})`);
  await evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(true)))');
  await tapElement(keyboardSwitch);
  await evaluate(`window.setTestViewportHeight(${fullHeight})`);
  await until(`${virtualKeyboard}?.offsetHeight === 260 && !${virtualKeyboard}.inert`);
  assert.equal(await evaluate(toolbarTop), systemKeyboardTop, 'A partial opening cannot replace the last stable keyboard height');
  const keyboardInChinese = (await evaluate('document.documentElement.lang')) === 'zh-CN';
  assert.doesNotMatch(await evaluate(select('session-tip') + '?.textContent ?? ""'), /键盘|keyboard/i,
    'Mode selection needs no extra toast');
  assert.equal(await evaluate(`${virtualKeyboard}.querySelector('[data-key="Space"]').textContent`), keyboardInChinese ? '空格' : 'Space');
  assert.equal(await evaluate(`${virtualKeyboard}.querySelector('[data-key="Backspace"]').getAttribute('aria-label')`),
    keyboardInChinese ? '退格' : 'Backspace');

  const topRowLabels = () => evaluate(`Array.from(${virtualKeyboard}.firstElementChild.children,
    button => button.getAttribute('aria-label')).join('')`);
  async function assertVirtualKeyboardFits() {
    assert.ok(await evaluate(`[...${softbar}.querySelectorAll('button, span')].every(el =>
      parseFloat(getComputedStyle(el).fontSize) >= 12)`), 'Keyboard text and alternate symbols must stay at least 12px');
    assert.ok(await evaluate(`(() => {
      const board = ${virtualKeyboard};
      const bounds = board.getBoundingClientRect();
      return [...board.querySelectorAll('button')].every(key => {
        const r = key.getBoundingClientRect();
        return r.width > 0 && r.height > 0 &&
          r.left >= Math.max(0, bounds.left) && r.right <= Math.min(innerWidth, bounds.right) + 1 &&
          r.top >= Math.max(0, bounds.top) && r.bottom <= Math.min(innerHeight, bounds.bottom) + 1;
      });
    })()`), 'Every virtual key must fit inside the visible keyboard');
  }
  assert.equal(await topRowLabels(), '1234567890');
  assert.deepEqual(await evaluate(`Array.from(${virtualKeyboard}.children, row => row.children.length)`), [10, 10, 9, 9, 3]);
  assert.deepEqual(await evaluate(`Array.from(${virtualKeyboard}.children, row =>
    Array.from(row.querySelectorAll('[data-key-feedback^="letter-"]'), key => key.getAttribute('aria-label')).join(''))`),
    ['', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm', '']);
  await assertVirtualKeyboardFits();

  const keyEvents = "window.sent.filter(event => event.type === 'key')";
  const firstVirtualEvent = await evaluate(keyEvents + '.length');
  const letterA = `${virtualKeyboard}.querySelector('[data-key-feedback="letter-a"]')`;
  const ctrl = select('soft-mod-ctrl');
  async function assertPortraitVirtualBar() {
    assert.equal(await css(softbar, 'height'), '84px');
    await assertPortraitKeyGap();
    assert.equal(await evaluate(`${operationRow}.getBoundingClientRect().bottom - ${virtualKeyboard}.getBoundingClientRect().top`), 0,
      'Keyboard controls sit directly above the number row');
    assert.equal(await css(functionRow, 'backgroundColor'), 'rgba(0, 0, 0, 0)');
    assert.equal(await css(softbar, 'backgroundColor'), 'rgba(0, 0, 0, 0)');
    assert.equal(await css(operationRow, 'backgroundColor'), await css(virtualKeyboard, 'backgroundColor'));
  }
  async function assertFunctionKeyStyle() {
    for (const property of ['backgroundColor', 'borderColor', 'borderRadius', 'color']) {
      assert.equal(await css(select('soft-shortcut-toggle'), property), await css(ctrl, property));
    }
    const key = name => `${virtualKeyboard}.querySelector('[data-key="${name}"]')`;
    const letter = await css(letterA, 'backgroundColor');
    const action = await css(key('Enter'), 'backgroundColor');
    assert.notEqual(action, letter);
    assert.equal(await css(key('Space'), 'backgroundColor'), letter);
    assert.equal(await css(key('Backspace'), 'backgroundColor'), action);
    assert.equal(await css(key('Shift'), 'backgroundColor'), action);
    assert.equal(await css(pageSwitch, 'backgroundColor'), action);
    assert.equal(await css(letterA, 'borderColor'), 'rgba(0, 0, 0, 0)');
  }
  await assertPortraitVirtualBar();
  await assertFunctionKeyStyle();
  await setSystemTheme('light');
  await assertPortraitVirtualBar();
  await until(`getComputedStyle(${ctrl}).backgroundColor === 'rgb(255, 255, 255)'`);
  await assertFunctionKeyStyle();
  assert.equal(await css(softbar, 'colorScheme'), 'light only');
  assert.equal(await css(operationRow, 'backgroundColor'), 'rgb(216, 216, 219)');
  assert.equal(await css(ctrl, 'color'), 'rgb(25, 25, 27)');
  assert.equal(await css(ctrl, 'borderColor'), 'rgb(216, 216, 219)');
  assert.equal(await css(letterA, 'backgroundColor'), 'rgb(255, 255, 255)');
  assert.equal(await css(letterA, 'color'), await css(ctrl, 'color'));
  assert.equal(await css(pageSwitch, 'backgroundColor'), 'rgb(181, 181, 186)');
  const letterPoint = await evaluate(`(() => {
    const rect = ${letterA}.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await touch('touchStart', [letterPoint]);
  assert.equal(await evaluate(letterA + '.dataset.keyPressed'), 'true');
  assert.equal(await css(letterA, 'backgroundColor'), 'rgb(167, 167, 171)');
  await touch('touchEnd');
  assert.equal(await evaluate(letterA + '.dataset.keyPressed'), 'true');
  await until(letterA + '.dataset.keyPressed === undefined');
  await tapElement(select('soft-mod-ctrl'));
  await until(`getComputedStyle(${ctrl}).backgroundColor === 'rgb(225, 225, 227)'`);
  await setSystemTheme('dark');
  await until(`getComputedStyle(${ctrl}).borderColor === 'rgb(64, 69, 76)'`);
  await until(`getComputedStyle(${ctrl}).backgroundColor === 'rgb(66, 68, 72)'`);
  await tapElement(select('soft-mod-shift'));
  await tapElement(`${virtualKeyboard}.querySelector('[data-key="Enter"]')`);
  await tapElement(`${virtualKeyboard}.querySelector('[data-key="Shift"]')`);
  assert.equal(await evaluate(letterA + '.getAttribute("aria-label")'), 'A');
  await tapElement(letterA);
  await tapElement(virtualChar('1'));
  assert.equal(await evaluate(pageSwitch + '.textContent'), '?!#');
  assert.equal(await evaluate(pageSwitch + '.getAttribute("aria-label")'), keyboardInChinese ? '标点符号' : 'Punctuation and symbols');
  await tapElement(pageSwitch);
  assert.equal(await evaluate(virtualKeyboard + '.dataset.keyboardPage'), 'symbols');
  assert.equal(await evaluate(pageSwitch + '.textContent'), 'ABC');
  assert.equal(await evaluate(virtualKeyboard + '.children.length'), 5);
  assert.equal(await topRowLabels(), '1234567890');
  await assertVirtualKeyboardFits();
  await tapElement(virtualChar('0'));
  await tapElement(virtualChar(','));
  await tapElement(`${virtualKeyboard}.querySelector('[data-key="Shift"]')`);
  assert.equal(await topRowLabels(), '!@#$%^&*()');
  await tapElement(virtualKeyboard + '.firstElementChild.firstElementChild');
  await tapElement(pageSwitch);
  assert.equal(await evaluate(virtualKeyboard + '.dataset.keyboardPage'), 'letters');
  await tapElement(`${virtualKeyboard}.querySelector('[data-key="Backspace"]')`);
  const virtualEvents = (await evaluate(keyEvents)).slice(firstVirtualEvent);
  assert.deepEqual(virtualEvents.map(event => [event.action, event.control ?? event.chr]), [
    ['down', 'a'], ['up', 'a'],
    ['down', 'Control'], ['down', 'Shift'], ['down', 'Enter'],
    ['up', 'Enter'], ['up', 'Shift'], ['up', 'Control'],
    ['down', 'A'], ['up', 'A'],
    ['down', '1'], ['up', '1'],
    ['down', '0'], ['up', '0'],
    ['down', ','], ['up', ','],
    ['down', '!'], ['up', '!'],
    ['down', 'Backspace'], ['up', 'Backspace'],
  ]);
  assert.equal(await evaluate(select('soft-input') + ' === null'), true);

  const shiftKey = virtualKeyboard + '.querySelector("[data-key=Shift]")';
  const beforeCaps = await evaluate(keyEvents + '.length');
  await tapElement(shiftKey);
  await tapElement(shiftKey);
  await tapElement(letterA);
  await tapElement(letterA);
  await tapElement(virtualChar('1'));
  await tapElement(shiftKey);
  await tapElement(letterA);
  assert.deepEqual((await evaluate(keyEvents)).slice(beforeCaps).filter(e => e.action === 'down').map(e => e.chr),
    ['A', 'A', '1', 'a'], 'Double Shift affects letters only and does not change the remote Caps Lock');

  const startKeyRepeat = async key => {
    const spot = await evaluate(`(() => { const r = ${key}.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    const offset = await evaluate(keyEvents + '.length');
    await touch('touchStart', [spot]);
    await until(keyEvents + '.length >= ' + (offset + 4));
    return offset;
  };
  const assertKeyRepeats = async (key, control, end) => {
    const offset = await startKeyRepeat(key);
    await touch(end);
    await delay(60);
    const events = (await evaluate(keyEvents)).slice(offset);
    assert.ok(events.length >= 4 && events.length % 2 === 0);
    assert.ok(events.every((e, i) => e.control === control && e.action === (i % 2 ? 'up' : 'down')));
    await delay(160);
    assert.equal(await evaluate(keyEvents + '.length'), offset + events.length, 'Repeat stops on release or cancel');
    await tapElement(key);
    assert.equal(await evaluate(keyEvents + '.length'), offset + events.length + 2, 'Next short tap still works');
  };
  const virtualBackspace = virtualKeyboard + '.querySelector("[data-key=Backspace]")';
  await assertKeyRepeats(virtualBackspace, 'Backspace', 'touchEnd');

  const settingsButton = select('soft-shortcut-toggle');
  const shortcutSettings = select('soft-shortcut-settings');
  const shortcutButton = select('soft-shortcut');
  const functionStrip = select('soft-key-strip');
  const functionKey = key => `${functionStrip}.querySelector('[data-function-key="${key}"]')`;
  const shortcutOption = id => `${shortcutSettings}.querySelector('[data-shortcut-option="${id}"]')`;
  const removeOption = id => `${shortcutSettings}.querySelector('[data-remove-key="${id}"]')`;
  const tabOption = shortcutOption(':Tab');
  const escapeOption = shortcutOption(':Escape');
  const savedCombo = shortcutOption('Control:a');
  assert.ok(await evaluate(`${functionRow}.firstElementChild.contains(${settingsButton})`));
  assert.deepEqual(await evaluate(`Array.from(${functionStrip}.querySelectorAll('[data-function-key]'), key => key.dataset.functionKey)`),
    ['Control', 'Alt', 'Shift', 'Meta', 'Escape']);
  assert.equal(await evaluate(`getComputedStyle(${functionStrip}).scrollbarWidth`), 'none');
  assert.equal(await evaluate(shortcutButton + '.textContent'), 'Ctrl+A');
  await tapElement(settingsButton);
  await until(shortcutSettings);
  assert.equal(await evaluate(`${shortcutOption(':ArrowLeft')}.getAttribute('aria-label')`), keyboardInChinese ? '左方向键' : 'Left arrow');
  await setSystemTheme('light');
  assert.equal(await css(shortcutSettings, 'backgroundColor'), 'rgb(255, 255, 255)');
  assert.equal(await css(shortcutSettings, 'color'), 'rgb(25, 25, 27)');
  await until(`getComputedStyle(${settingsButton}).backgroundColor === 'rgb(225, 225, 227)'`);
  assert.equal(await evaluate(tabOption + '.getAttribute("aria-pressed")'), 'false');
  assert.equal(await css(tabOption, 'backgroundColor'), 'rgb(245, 245, 246)');
  assert.equal(await css(tabOption, 'borderColor'), 'rgb(216, 216, 219)');
  assert.equal(await css(escapeOption, 'backgroundColor'), await css(tabOption, 'backgroundColor'));
  assert.equal(await css(escapeOption, 'color'), await css(shortcutSettings, 'color'));
  assert.equal(await css(escapeOption, 'borderColor'), await css(tabOption, 'borderColor'));
  assert.ok(await evaluate(removeOption(':Escape') + '.querySelector("svg") !== null'));
  await setSystemTheme('dark');
  assert.equal(await css(shortcutSettings, 'backgroundColor'), 'rgb(34, 37, 43)');
  assert.equal(await css(escapeOption, 'backgroundColor'), await css(tabOption, 'backgroundColor'));
  assert.equal(await css(escapeOption, 'borderColor'), await css(tabOption, 'borderColor'));
  const panelFits = width => `(() => {
    const panel = ${shortcutSettings}.getBoundingClientRect();
    return Math.abs(panel.left - 8) < 1 && Math.abs(panel.right - (${width} - 8)) < 1 &&
      panel.top >= window.visualViewport.offsetTop && panel.bottom <= ${toolbarTop};
  })()`;
  async function assertFunctionKeySizes() {
    const row = `[${settingsButton}, ...${functionStrip}.querySelectorAll('button')]`;
    const options = `[...${shortcutSettings}.querySelectorAll('.soft-shortcut-chip')]`;
    assert.ok(await evaluate(`${row}.every(button => button.getBoundingClientRect().height === 28)`));
    assert.ok(await evaluate(`${options}.every(button => button.getBoundingClientRect().height === 24)`));
    assert.ok(await evaluate(`[${settingsButton}, ${ctrl}, ${tabOption}].every(key => {
      const rect = key.getBoundingClientRect();
      return [rect.top - 1, rect.bottom + 1].every(y =>
        key.contains(document.elementFromPoint(rect.left + rect.width / 2, y)));
    })`), 'Compact function keys and options retain their vertical touch areas');
  }
  assert.ok(await evaluate(panelFits(390)));
  await assertFunctionKeySizes();
  await cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 740, deviceScaleFactor: 1, mobile: true });
  await until(panelFits(320));
  await assertFunctionKeySizes();
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 740, deviceScaleFactor: 1, mobile: true });
  await until(panelFits(390));
  assert.equal(await evaluate(shortcutOption(':a') + ' === null'), true);
  assert.equal(await evaluate(shortcutOption(':1') + ' === null'), true);
  assert.equal(await evaluate(savedCombo + '.getAttribute("aria-pressed")'), 'true');
  assert.equal(await evaluate(`getComputedStyle(${tabOption}.parentElement).flexWrap`), 'wrap');
  assert.ok(await evaluate(`${shortcutOption(':PageDown')}.getBoundingClientRect().width >
    ${tabOption}.getBoundingClientRect().width`));
  const picked = select('soft-picked');
  const pickedOrder = () => evaluate(`Array.from(${picked}.children, item => item.dataset.pickedKey)`);
  const originalKeys = await pickedOrder();
  const beforeEditing = await evaluate(viewInputs + '.length');
  const movePicked = async (from, to, hold, cancel = false) => {
    const point = id => evaluate(`(() => {
      const r = ${shortcutOption(id)}.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    const a = await point(from), b = await point(to);
    await touch('touchStart', [a]);
    if (hold) await delay(360);
    await touch('touchMove', [b]);
    await delay(50);
    await touch(cancel ? 'touchCancel' : 'touchEnd');
    await delay(80);
  };
  await movePicked(':Control', ':Shift', true, true);
  assert.deepEqual(await pickedOrder(), originalKeys);
  await movePicked(':Control', ':Shift', true);
  assert.deepEqual((await pickedOrder()).slice(0, 3), [':Alt', ':Shift', ':Control']);
  assert.equal(await evaluate(functionStrip + '.firstElementChild.dataset.functionKey'), 'Alt');
  assert.equal(await evaluate("JSON.parse(localStorage.rd_web_soft_function_keys)[0].key"), 'Alt');
  await movePicked(':Control', ':Alt', true);
  assert.deepEqual(await pickedOrder(), originalKeys);
  for (const key of [':Home', ':End', ':PageUp', ':PageDown']) await tapElement(shortcutOption(key));
  assert.ok(await evaluate(`${picked}.scrollLeft > 0 && new Set(Array.from(${picked}.children, el => el.offsetTop)).size === 1`));
  const expandedKeys = await pickedOrder();
  await movePicked(':Escape', ':End', false);
  assert.deepEqual(await pickedOrder(), expandedKeys);
  assert.equal(await evaluate(picked + '.scrollLeft'), 0);
  const edge = await evaluate(`(() => {
    const r = ${picked}.getBoundingClientRect(), key = ${shortcutOption(':Alt')}.getBoundingClientRect();
    return { x: key.left + key.width / 2, y: key.top + key.height / 2, end: r.right };
  })()`);
  await touch('touchStart', [{ x: edge.x, y: edge.y }]);
  await delay(360);
  await touch('touchMove', [{ x: edge.end + 10, y: edge.y }]);
  await until(picked + '.scrollLeft > 0');
  await touch('touchCancel');
  assert.deepEqual(await pickedOrder(), expandedKeys);
  for (const key of [':PageDown', ':PageUp', ':End', ':Home']) {
    await evaluate(removeOption(key) + '.scrollIntoView({ block:"nearest", inline:"nearest" })');
    await tapElement(removeOption(key));
  }
  assert.deepEqual(await pickedOrder(), originalKeys);
  assert.equal(await evaluate(viewInputs + '.length'), beforeEditing);
  await tapElement(escapeOption);
  assert.equal(await evaluate(escapeOption + '.getAttribute("aria-pressed")'), 'true');
  await tapElement(removeOption(':Escape'));
  assert.equal(await evaluate(escapeOption + '.getAttribute("aria-pressed")'), 'false');
  assert.equal(await evaluate(functionKey('Escape') + ' === null'), true);
  await tapElement(tabOption);
  assert.equal(await evaluate(tabOption + '.getAttribute("aria-pressed")'), 'true');
  assert.ok(await evaluate('Boolean(' + functionKey('Tab') + ')'));
  await tapElement(settingsButton);
  const beforeShortcut = await evaluate(keyEvents + '.length');
  await tapElement(shortcutButton);
  assert.deepEqual((await evaluate(keyEvents)).slice(beforeShortcut).map(event => [event.action, event.control ?? event.chr]), [
    ['down', 'Control'], ['down', 'a'], ['up', 'a'], ['up', 'Control'],
  ]);

  await tapElement(settingsButton);
  const copyOption = shortcutOption('Control:c');
  await tapElement(copyOption);
  assert.equal(await evaluate(copyOption + '.getAttribute("aria-pressed")'), 'true');
  const beforeDismiss = await evaluate(viewInputs + '.length');
  await tap(4, 152);
  assert.ok(await evaluate(shortcutSettings + ' === null'));
  assert.equal(await evaluate(viewInputs + '.length'), beforeDismiss, 'Dismissing the key picker cannot click the host');
  const copyButton = functionStrip + `.querySelector('[data-key-feedback="shortcut-Control:c"]')`;
  await evaluate(copyButton + '.scrollIntoView({ block:"nearest", inline:"nearest" })');
  await tapElement(copyButton);
  assert.deepEqual((await evaluate(viewInputs)).slice(beforeDismiss).map(e => [e.action, e.control ?? e.chr]),
    [['down', 'Control'], ['down', 'c'], ['up', 'c'], ['up', 'Control']]);
  await tapElement(settingsButton);
  await tapElement(removeOption('Control:c'));
  const leftOption = shortcutOption(':ArrowLeft');
  await evaluate(leftOption + '.scrollIntoView({ block:"center" })');
  await tapElement(leftOption);
  await tapElement(settingsButton);
  await evaluate(functionKey('ArrowLeft') + '.scrollIntoView({ block:"nearest", inline:"nearest" })');
  await assertKeyRepeats(functionKey('ArrowLeft'), 'ArrowLeft', 'touchCancel');
  const arrowRect = await evaluate(functionKey('ArrowLeft') + '.getBoundingClientRect().toJSON()');
  const beforeEdgeTap = await evaluate(keyEvents + '.length');
  await tap(arrowRect.left + arrowRect.width / 2, arrowRect.top - 1);
  assert.deepEqual((await evaluate(keyEvents)).slice(beforeEdgeTap).map(e => [e.action, e.control]),
    [['down', 'ArrowLeft'], ['up', 'ArrowLeft']], 'Tapping the expanded edge sends the arrow key once');
  await tapElement(settingsButton);
  await evaluate(leftOption + '.scrollIntoView({ block:"center" })');
  await tapElement(removeOption(':ArrowLeft'));
  await tapElement(settingsButton);
  await evaluate(ctrl + '.scrollIntoView({ block:"nearest", inline:"nearest" })');
  await tapElement(ctrl);
  await evaluate("window.dispatchEvent(new Event('blur'))");
  await until(ctrl + '.getAttribute("aria-pressed") === "false"');
  await tapElement(ctrl);
  await tapElement(keyboardSwitch);
  assert.equal(await evaluate(softbar + '.dataset.keyboardMode'), 'system');
  assert.equal(await evaluate(ctrl + '.getAttribute("aria-pressed")'), 'false');
  await assertKeyboardSelection('system');
  assert.equal(await evaluate('document.activeElement === ' + select('soft-input')), true);
  assert.equal(await evaluate(toolbarTop), systemKeyboardTop);
  await checkSwitchInsets([90, 260, 0, 310, 140, 260]);
  await delay(200);
  await evaluate(`window.setTestViewportHeight(${fullHeight})`);
  await delay(70);
  assert.equal(await evaluate(toolbarTop), systemKeyboardTop);
  await evaluate(`window.setTestViewportHeight(${fullHeight - 260})`);
  await delay(200);
  assert.equal(await evaluate(toolbarTop), systemKeyboardTop);

  const beforeDeletion = await evaluate(keyEvents + '.length');
  await cdp('Input.insertText', { text: 'x' });
  const backspace = { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 };
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...backspace });
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...backspace, autoRepeat: true });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...backspace });
  assert.deepEqual((await evaluate(keyEvents)).slice(beforeDeletion).map(e => [e.action, e.control ?? e.chr]), [
    ['down', 'x'], ['up', 'x'], ['down', 'Backspace'], ['up', 'Backspace'], ['down', 'Backspace'], ['up', 'Backspace'],
  ], 'Holding Backspace continues deleting remote text once the local input is empty');

  const beforeComposing = await evaluate(sentImeKeys + '.length');
  await evaluate(`(() => {
    const input = ${select('soft-input')};
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    input.value = 'unfinished';
    input.blur();
    input.focus();
  })()`);
  assert.equal(await evaluate(select('soft-input') + '.value'), '', 'Drop an interrupted IME draft on blur');
  await cdp('Input.insertText', { text: 'a' });
  await tapElement(ctrl);
  for (const [type, autoRepeat] of [['keyDown', false], ['keyDown', true], ['keyUp', false]]) {
    await cdp('Input.dispatchKeyEvent', { type, autoRepeat, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  }
  await tapElement(ctrl);
  await cdp('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 });
  const beforeImeTap = (await sent()).length;
  await tap(195, 160);
  assert.deepEqual(await mouseActions(beforeImeTap), [], 'An unfinished word cannot be redirected by tapping the desktop');
  await tipMatches(/选词|current word/i);
  await tapElement(keyboardSwitch);
  await tapElement(select('soft-hide'));
  assert.ok(await evaluate('document.activeElement === ' + select('soft-input')), 'Preserve uncommitted composition');
  await cdp('Input.insertText', { text: '你好' });
  assert.deepEqual((await evaluate(sentImeKeys)).slice(beforeComposing).map(e => [e.action ?? e.type, e.control ?? e.chr ?? e.text]), [
    ['down', 'a'], ['up', 'a'], ['down', 'Control'], ['down', 'Enter'], ['up', 'Enter'], ['up', 'Control'],
    ['text', '你好'],
  ], 'Switching clears modifiers, chords release once, and IME text remains intact');

  // The closing animation can land exactly on the hidden threshold for one frame.
  await evaluate(`window.setTestViewportHeight(${fullHeight - 24})`);
  await evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(true)))');
  await evaluate(`window.setTestViewportHeight(${fullHeight})`);
  await delay(65);
  assert.equal(await evaluate(toolbarTop), systemKeyboardTop);
  await until(`${softbar} === null && ${stage}.dataset.keyboardAvoiding !== 'true'`);
  await until(select('mobile-dock-expand'));
  console.log('Keyboard: 26 letters, stable height through viewport jitter and native dismissal verified.');

  // Touch emulation can retain gesture state across navigations. Only the
  // keyboard inset is mocked here, rotation resizes a fresh mobile tab.
  await closeTestTab();
  await openMobileTestTab();
  const rotate = (width, height, type, angle) => cdp('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: true, screenOrientation: { type, angle },
  });
  await rotate(740, 390, 'landscapePrimary', 90);
  await connect('Windows', false, true);
  await until(select('mobile-dock-expand'));
  await until(matchesFit);
  const canvasRect = () => evaluate(canvas + '.getBoundingClientRect().toJSON()');
  const landscapeFit = await canvasRect();
  async function assertLandscapeBar() {
    assert.equal(await css(softbar, 'height'), '44px');
    assert.ok(await evaluate(`(() => {
      const keys = ${functionRow}.getBoundingClientRect(), actions = ${operationRow}.getBoundingClientRect();
      return keys.top === actions.top && keys.right <= actions.left &&
        [${settingsButton}, ${ctrl}, ${keyboardSwitch}, ${select('soft-hide')}].every(button => {
          const r = button.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= visualViewport.height &&
            button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        });
    })()`), 'The landscape keys and keyboard controls share one row and remain tappable');
  }
  async function checkKeyboardHandoff(mode) {
    // Only 40px of the 180px keyboard area is visible while the native IME moves.
    await evaluate('window.setTestKeyboardInset(140)');
    await until(`${stage}.offsetHeight === 250 && ${softbar}.getBoundingClientRect().bottom === 210`);
    assert.equal(await evaluate(softbar + '.dataset.keyboardMode'), mode);
    const before = await evaluate(viewInputs + '.length');
    await tap(370, 230);
    assert.equal(await evaluate(viewInputs + '.length'), before, `Switching to ${mode} must shield the desktop`);
    if (mode === 'system') {
      assert.ok(await evaluate('document.activeElement === ' + select('soft-input')));
    } else {
      await evaluate('window.setTestKeyboardInset(90)');
      await until(`${virtualKeyboard}.offsetHeight === 90`);
      await tap(370, 225);
      assert.equal(await evaluate(viewInputs + '.length'), before, 'Half-open keys must not type');
    }
  }
  async function tapDesktopInput(y) {
    const before = await canvasRect();
    const start = await evaluate(viewInputs + '.length');
    await tap(240, y);
    const down = (await evaluate(viewInputs)).slice(start).find(e => e.action === 'down' && e.button === 'left');
    assert.ok(down, 'The remote desktop received the tap before opening the keyboard');
    const projectedY = before.top + (down.y + 0.5) * before.height / await evaluate(canvas + '.height');
    assert.ok(Math.abs(projectedY - y) < 2, 'The tap reached the intended input point');
  }
  async function assertLandscapeAnchor(before, inputY) {
    const after = await canvasRect();
    const barTop = await evaluate(toolbarTop);
    assert.ok(Math.abs(after.width - before.width) < 1 && Math.abs(after.left - before.left) < 1,
      'The keyboard keeps landscape magnification and horizontal position');
    if (inputY < barTop) {
      assert.ok(Math.abs(after.top - before.top) < 1, 'An unobscured input point leaves the desktop in place');
    } else {
      const visibleY = inputY + after.top - before.top;
      assert.ok(visibleY >= 0 && visibleY < barTop, 'A covered input point moves above the keyboard toolbar');
    }
  }
  const pointerY = landscapeFit.top + landscapeFit.height * await evaluate(`window.__rd.cursorY / ${canvas}.height`);
  // The first IME resize can arrive together with rotation, before any native inset was recorded.
  await tapElement(select('capsule-keyboard'));
  await until(`${softbar}?.dataset.keyboardMode === 'system'`);
  await rotate(390, 340, 'portraitPrimary', 0);
  await until(`${stage}.offsetHeight === 340 && ${softbar}?.offsetHeight === 84`);
  await rotate(390, 740, 'portraitPrimary', 0);
  await until(`${softbar} === null && ${stage}.offsetWidth === 390 && ${matchesFit}`);
  const portraitCanvasWidth = await evaluate(canvas + '.getBoundingClientRect().width');
  await evaluate(`(() => {
    const viewport = window.visualViewport;
    const height = Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height').get;
    let inset = 0;
    Object.defineProperty(viewport, 'height', { get: () => height.call(viewport) - inset });
    window.setTestKeyboardInset = (next, notify = true) => {
      inset = next;
      if (notify) viewport.dispatchEvent(new Event('resize'));
    };
  })()`);
  await tapElement(select('mobile-dock-expand'));
  await tapElement(select('dock-keyboard'));
  await until(`${softbar}?.dataset.keyboardMode === 'system'`);
  await evaluate('window.setTestKeyboardInset(260)');
  await until(`${stage}.dataset.keyboardAvoiding === 'true'`);
  assert.equal(await css(softbar, 'height'), '84px');
  await evaluate('window.setTestKeyboardInset(400)');
  await until(`${stage}.getBoundingClientRect().height === 340`);
  assert.equal(await css(softbar, 'height'), '84px', 'The keyboard alone cannot turn a portrait phone into landscape');
  await evaluate('window.setTestKeyboardInset(260)');
  await until(`${stage}.offsetHeight === 480`);
  await delay(200);
  await evaluate('window.setTestKeyboardInset(180, false)');
  await rotate(740, 390, 'landscapePrimary', 90);
  await until(`${stage}.dataset.keyboardAvoiding === 'true' && ${stage}.offsetWidth === 740 && ${stage}.offsetHeight === 210`);
  await until(`${softbar}?.dataset.keyboardMode === 'system'`);
  await assertLandscapeBar();
  await delay(200);
  await assertLandscapeAnchor(landscapeFit, pointerY);
  await tapElement(ctrl);
  assert.equal(await evaluate(ctrl + '.getAttribute("aria-pressed")'), 'true');
  await tapElement(keyboardSwitch);
  await checkKeyboardHandoff('virtual');
  await evaluate('window.setTestKeyboardInset(0)');
  await until(`${virtualKeyboard}?.offsetHeight === 180`);
  await assertLandscapeBar();
  assert.equal(await evaluate(ctrl + '.getAttribute("aria-pressed")'), 'false');
  await assertLandscapeAnchor(landscapeFit, pointerY);
  await rotate(390, 740, 'portraitPrimary', 0);
  await until(`${virtualKeyboard}?.offsetHeight === 260`);
  await assertPortraitVirtualBar();
  await startKeyRepeat(virtualBackspace);
  await rotate(740, 390, 'landscapePrimary', 90);
  await until(`${virtualKeyboard}?.offsetHeight === 180`);
  const keysAfterRotation = await evaluate(keyEvents + '.length');
  await delay(200);
  await touch('touchEnd');
  await delay(60);
  assert.equal(await evaluate(keyEvents + '.length'), keysAfterRotation,
    'Rotation stops Backspace before release, even without a touch cancellation');
  await assertLandscapeAnchor(landscapeFit, pointerY);

  // A shorter window in the same orientation must not consume the virtual key rows.
  await rotate(740, 290, 'landscapePrimary', 90);
  await until(`${stage}.offsetHeight === 290 && !${virtualKeyboard}.inert && ${letterA}.offsetHeight >= 20`);
  await assertLandscapeBar();
  await assertVirtualKeyboardFits();
  const beforeResizeTap = await evaluate(viewInputs + '.length');
  await tapElement(letterA);
  assert.deepEqual((await evaluate(viewInputs)).slice(beforeResizeTap).map(e => [e.action, e.chr]),
    [['down', 'a'], ['up', 'a']], 'A shorter landscape window still sends exactly one key');
  await rotate(740, 390, 'landscapePrimary', 90);
  await until(`${stage}.offsetHeight === 390`);
  await tapElement(keyboardSwitch);
  await checkKeyboardHandoff('system');
  await evaluate('window.setTestKeyboardInset(180)');
  await until(`${stage}.offsetHeight === 210`);
  await tapElement(select('soft-hide'));
  await evaluate('window.setTestKeyboardInset(0)');
  await until(`${softbar} === null && ${stage}.dataset.keyboardAvoiding !== 'true' &&
    ${stage}.getBoundingClientRect().width === 740 && ${stage}.getBoundingClientRect().height === 390 && ${matchesFit}`);
  assert.ok(await evaluate(`${canvas}.getBoundingClientRect().width > ${portraitCanvasWidth}`),
    'closing the keyboard must fit the remote canvas to landscape, not restore portrait');
  await tapDesktopInput(270);
  await tapElement(select('capsule-keyboard'));
  await evaluate('window.setTestKeyboardInset(180)');
  await until(`${stage}.offsetHeight === 210`);
  await delay(200);
  await assertLandscapeAnchor(landscapeFit, 270);
  await tapElement(keyboardSwitch);
  await evaluate('window.setTestKeyboardInset(0)');
  await until(virtualKeyboard + ' && !' + virtualKeyboard + '.inert');
  assert.equal(await evaluate(keyboardGrip), null, 'Rotating a phone keeps the keyboard docked');
  await assertLandscapeBar();
  await assertLandscapeAnchor(landscapeFit, 270);
  await assertVirtualKeyboardFits();
  await tapElement(select('soft-hide'));
  await until(matchesFit);

  await tapDesktopInput(48);
  await tapElement(select('capsule-keyboard'));
  await until(virtualKeyboard + ' && !' + virtualKeyboard + '.inert');
  await assertLandscapeAnchor(landscapeFit, 48);
  await tapElement(keyboardSwitch);
  await evaluate('window.setTestKeyboardInset(220)');
  await until(`${stage}.offsetHeight === 170`);
  await delay(200);
  await assertLandscapeAnchor(landscapeFit, 48);
  // The OS can dismiss its keyboard in the same frame as the rotation.
  await evaluate('window.setTestKeyboardInset(0, false)');
  await rotate(390, 740, 'portraitPrimary', 0);
  await until(`${softbar} === null && ${stage}.dataset.keyboardAvoiding !== 'true' && ${matchesFit}`);

  // A previous tap that was panned out of view must not pull the desktop back when typing.
  async function assertSameCanvas(before, message) {
    const after = await canvasRect();
    for (const key of ['width', 'height', 'left', 'top']) {
      assert.ok(Math.abs(after[key] - before[key]) < 1, `${message}: ${key} changed from ${before[key]} to ${after[key]}`);
    }
  }
  async function openPortraitKeyboard() {
    await tapElement(select('capsule-keyboard'));
    await evaluate('window.setTestKeyboardInset(260)');
    await until(`${stage}.dataset.keyboardAvoiding === 'true' && ${stage}.offsetHeight === 480`);
  }
  async function closePortraitKeyboard() {
    await tapElement(select('soft-hide'));
    await evaluate('window.setTestKeyboardInset(0)');
    await until(`${softbar} === null && ${stage}.dataset.keyboardAvoiding !== 'true' && ${stage}.offsetHeight === 740`);
  }
  await twoFingers(fingersAt(370, 40), fingersAt(370, 80), fingersAt(370, 120));
  await until(`${canvas}.getBoundingClientRect().width > ${portraitCanvasWidth} + 100`);
  const beforePan = await canvasRect();
  await tapDesktopInput(550);
  await openPortraitKeyboard();
  const liftedInputY = 550 + (await canvasRect()).top - beforePan.top;
  assert.ok(liftedInputY >= 48 && liftedInputY <= await evaluate(toolbarTop) - 48,
    'A visible portrait input moves clear of the keyboard');
  await closePortraitKeyboard();
  await assertSameCanvas(beforePan, 'Closing the keyboard restores the view after lifting the input');

  await tapDesktopInput(110);
  for (let i = 0; i < 2; i++) await twoFingers(fingersAt(120), fingersAt(310), fingersAt(500));
  const pannedDown = await canvasRect();
  assert.ok(110 + pannedDown.top - beforePan.top > 740, 'The previous input moved below the phone screen');
  await openPortraitKeyboard();
  // Keep just the required 64px of canvas above the bar without revealing the old tap.
  await assertSameCanvas({ ...pannedDown, top: await evaluate(toolbarTop) - 64 },
    'The keyboard only moves the canvas enough to keep it reachable');
  await closePortraitKeyboard();
  await assertSameCanvas(pannedDown, 'Closing the keyboard restores the pan from before the toolbar appeared');

  for (let i = 0; i < 3; i++) await twoFingers(fingersAt(520), fingersAt(370), fingersAt(220));
  const pannedUp = await canvasRect();
  assert.ok(110 + pannedUp.top - beforePan.top < 0, 'The previous input moved above the phone screen');
  await openPortraitKeyboard();
  await assertSameCanvas(pannedUp, 'The keyboard ignores a tap above the original viewport');
  await closePortraitKeyboard();
  await assertSameCanvas(pannedUp, 'Closing the keyboard preserves the vertical pan');

  await tapDesktopInput(240);
  const portraitPair = cx => [{ id: 1, x: cx - 25, y: 370 }, { id: 2, x: cx + 25, y: 370 }];
  for (let i = 0; i < 3; i++) {
    await twoFingers(portraitPair(50), portraitPair(350));
  }
  await until(`${canvas}.getBoundingClientRect().left > 200`);
  const beforePortraitRight = await canvasRect();
  await openPortraitKeyboard();
  await assertSameCanvas(beforePortraitRight, 'Opening the system keyboard preserves the horizontal pan');
  await tapElement(keyboardSwitch);
  await evaluate('window.setTestKeyboardInset(0)');
  await until(virtualKeyboard + ' && !' + virtualKeyboard + '.inert');
  await assertSameCanvas(beforePortraitRight, 'Switching to the virtual keyboard preserves the horizontal pan');
  await tapElement(keyboardSwitch);
  await evaluate('window.setTestKeyboardInset(260)');
  await until(`${stage}.offsetHeight === 480`);
  await assertSameCanvas(beforePortraitRight, 'Switching back to the system keyboard preserves the horizontal pan');
  await closePortraitKeyboard();
  await assertSameCanvas(beforePortraitRight, 'Closing the keyboard preserves the horizontal pan');
  await tapElement(select('mobile-dock-expand'));
  await tapElement(select('dock-display'));
  await tapElement(select('mobile-fit-screen'));
  await until(matchesFit);

  // Android WebViews can resize both viewports and change system bar height on rotation.
  await tapElement(select('capsule-keyboard'));
  await rotate(390, 480, 'portraitPrimary', 0);
  await until(`${stage}.dataset.keyboardAvoiding === 'true' && ${stage}.offsetHeight === 480`);
  await delay(200);
  await rotate(740, 180, 'landscapePrimary', 90);
  await until(`${stage}.offsetHeight === 180 && ${softbar}?.offsetHeight === 44`);
  await assertLandscapeBar();
  // A second system-bar adjustment is still part of the same rotation.
  await rotate(739, 180, 'landscapePrimary', 90);
  await until(`${stage}.offsetWidth === 739`);
  await delay(200);
  assert.equal(await evaluate(softbar + '?.dataset.keyboardMode'), 'system');
  await rotate(739, 360, 'landscapePrimary', 90);
  await until(`${softbar} === null && ${stage}.dataset.keyboardAvoiding !== 'true' &&
    ${stage}.offsetHeight === 360 && ${matchesFit}`);
  await rotate(740, 390, 'landscapePrimary', 90);
  await until(`${stage}.offsetWidth === 740 && ${stage}.offsetHeight === 390 && ${matchesFit}`);
  await until(select('mobile-dock-expand'));

  const touchPair = (spread, y = 195) => [{ id: 1, x: 370 - spread, y }, { id: 2, x: 370 + spread, y }];
  await touch('touchStart', touchPair(60));
  await touch('touchMove', touchPair(90));
  await touch('touchMove', touchPair(120));
  await touch('touchEnd');
  await until(`${canvas}.getBoundingClientRect().width > ${landscapeFit.width} + 10`);
  const beforeKeyboard = await canvasRect();
  await tapDesktopInput(270);
  await tapElement(select('capsule-keyboard'));
  await evaluate('window.setTestKeyboardInset(180)');
  await until(`${stage}.offsetHeight === 210`);
  await assertLandscapeAnchor(beforeKeyboard, 270);
  await tapElement(select('soft-hide'));
  await evaluate('window.setTestKeyboardInset(0)');
  await until(`${stage}.dataset.keyboardAvoiding !== 'true' && ${stage}.offsetHeight === 390`);
  const restored = await canvasRect();
  assert.ok(['width', 'left', 'top'].every(key => Math.abs(restored[key] - beforeKeyboard[key]) < 1),
    'Hiding the keyboard restores the zoomed landscape desktop');

  // A small width correction during native input must preserve an existing zoom.
  await tapElement(select('capsule-keyboard'));
  await rotate(740, 210, 'landscapePrimary', 90);
  await until(`${stage}.dataset.keyboardAvoiding === 'true' && ${stage}.offsetHeight === 210`);
  await rotate(739, 210, 'landscapePrimary', 90);
  await until(`${stage}.offsetWidth === 739`);
  await rotate(739, 390, 'landscapePrimary', 90);
  await until(`${softbar} === null && ${stage}.dataset.keyboardAvoiding !== 'true'`);
  const afterCorrection = await canvasRect();
  assert.ok(['width', 'left', 'top'].every(key => Math.abs(afterCorrection[key] - beforeKeyboard[key]) < 1),
    'A width correction in the same orientation preserves zoom and position');
  await rotate(740, 390, 'landscapePrimary', 90);
  await until(`${stage}.offsetWidth === 740`);
  await twoFingers(touchPair(60, 80), touchPair(60, 160), touchPair(60, 240));
  const landscapePan = await canvasRect();
  assert.ok(270 + landscapePan.top - beforeKeyboard.top > 390, 'The previous input moved below the landscape screen');
  await tapElement(select('capsule-keyboard'));
  await evaluate('window.setTestKeyboardInset(180)');
  await until(`${stage}.dataset.keyboardAvoiding === 'true' && ${stage}.offsetHeight === 210`);
  await assertSameCanvas(landscapePan, 'The landscape keyboard ignores an input below the original viewport');
  await tapElement(select('soft-hide'));
  await evaluate('window.setTestKeyboardInset(0)');
  await until(`${softbar} === null && ${stage}.dataset.keyboardAvoiding !== 'true' && ${stage}.offsetHeight === 390`);
  await assertSameCanvas(landscapePan, 'Closing the keyboard preserves the landscape pan');
  await expandCenteredDock(48);
  await tapElement(select('dock-menu'));
  await until(select('session-menu'));
  assert.equal(await evaluate(compactToolbarIme), null);
  await assertDockTargets('mobile-dock', 44, 46);
  assert.equal(await css(select('mobile-dock'), 'height'), '48px');
  assert.equal(await evaluate(select('mobile-dock') + '.getBoundingClientRect().top - ' + select('session-menu') + '.getBoundingClientRect().bottom'), 9);
  await until(mobileIme);
  console.log('Keyboard rotation: landscape fit and touch toolbar continue working after dismissal.');
  await rotate(320, 740, 'portraitPrimary', 0);
  await until(`${stage}.offsetWidth === 320`);
  if (!await evaluate(`Boolean(${select('mobile-dock')})`)) await tapElement(select('mobile-dock-expand'));
  const narrowTargets = await evaluate(`Array.from(${select('mobile-dock')}.querySelectorAll('button'), button => {
    button.scrollIntoView({block: 'nearest', inline: 'nearest'});
    const r = button.getBoundingClientRect();
    return {width:r.width,height:r.height,hit:button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
  })`);
  assert.ok(narrowTargets.every(target => target.width >= 44 && target.height >= 50 && target.hit), JSON.stringify(narrowTargets));
  assert.equal(await css(select('mobile-dock'), 'height'), '52px');
  assert.ok(await evaluate(`[...${select('mobile-dock')}.querySelectorAll('button > span')].every(label => label.scrollWidth <= label.clientWidth)`),
    'Narrow portrait toolbar labels fit without truncation');
  assert.equal(await evaluate(select('mobile-dock') + '.getBoundingClientRect().top - ' + select('session-menu') + '.getBoundingClientRect().bottom'), 13);
  // Very narrow safe areas can overflow even after compact sizing. Exercise
  // real touch panning (rather than only programmatic scrollIntoView).
  const priorInsets = await evaluate(`[...['--view-left','--view-right'].map(key => ${stage}.style.getPropertyValue(key))]`);
  const beforeDockPan = await evaluate(viewInputs);
  await evaluate(`${stage}.style.setProperty('--view-left','56px'); ${stage}.style.setProperty('--view-right','56px'); ${select('mobile-dock')}.scrollLeft=0`);
  await delay(120);
  const strip = await evaluate(`(() => {
    const el = ${select('mobile-dock')}, r = el.getBoundingClientRect();
    return { right:r.right, y:r.y+r.height/2, max:el.scrollWidth-el.clientWidth };
  })()`);
  assert.ok(strip.max > 0, 'The constrained safe area must overflow');
  await touch('touchStart', [{x:strip.right-15,y:strip.y}]);
  await touch('touchMove', [{x:strip.right-65,y:strip.y}]);
  await touch('touchMove', [{x:strip.right-120,y:strip.y}]);
  await touch('touchEnd');
  assert.ok(await evaluate(`${select('mobile-dock')}.scrollLeft > 0`), 'A real touch swipe can reveal clipped tools');
  assert.deepEqual(await evaluate(viewInputs), beforeDockPan, 'Dock scrolling must not send remote input');
  await evaluate(`['--view-left','--view-right'].forEach((key,index) => {
    const value = ${JSON.stringify(priorInsets)}[index];
    if (value) ${stage}.style.setProperty(key,value);
    else ${stage}.style.removeProperty(key);
  }); ${select('mobile-dock')}.scrollLeft=0`);

  await rotate(740, 390, 'landscapePrimary', 90);
  await until(`${stage}.offsetWidth === 740`);
  if (!await evaluate(`Boolean(${select('mobile-dock')})`)) await tapElement(select('mobile-dock-expand'));
  await evaluate(`${select('mobile-dock')}.scrollLeft = 0`);

  const reportMultipleDisplays = (currentDisplay = 0, hostname = 'Test host') => evaluate(`window.sessionSocket.onmessage({ data: JSON.stringify({
    type: 'peer', platform: 'Windows', hostname: ${JSON.stringify(hostname)}, currentDisplay: ${currentDisplay}, displays: [0, 1, 2].map(index =>
      ({ index, x: index * 1280, y: 0, width: 1280, height: 800, online: index !== 2 })),
  }) })`);
  async function checkMobileScreenMenu() {
    await tapElement(select('dock-display'));
    await until(select('fps-select'));
    assert.equal(await evaluate(hasPrivacySwitch), false);
    assert.equal(await css(select('fps-select') + '.closest("label")', 'borderTopWidth'), '1px');
    assert.equal(await evaluate(select('menu-pan')), null);
    // While mobile remoteInput remains active, local menu wheel and Text-node selection must stay unblocked.
    assert.equal(await evaluate(select('stage') + '.dataset.remoteActive'), 'true');
    const localMenuIsolation = await evaluate(`(() => {
      const menu = ${select('session-menu')};
      const walker = document.createTreeWalker(menu, NodeFilter.SHOW_TEXT);
      let textNode = null;
      while ((textNode = walker.nextNode())) {
        if (textNode.textContent?.trim()) break;
      }
      const menuWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 24 });
      menu.dispatchEvent(menuWheel);
      const canvasWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 24 });
      ${select('canvas')}.dispatchEvent(canvasWheel);
      const textSelect = new Event('selectstart', { bubbles: true, cancelable: true });
      (textNode ?? menu).dispatchEvent(textSelect);
      const canvasSelect = new Event('selectstart', { bubbles: true, cancelable: true });
      ${select('canvas')}.dispatchEvent(canvasSelect);
      return {
        hasTextNode: Boolean(textNode),
        menuWheelPrevented: menuWheel.defaultPrevented,
        canvasWheelPrevented: canvasWheel.defaultPrevented,
        textSelectPrevented: textSelect.defaultPrevented,
        canvasSelectPrevented: canvasSelect.defaultPrevented,
      };
    })()`);
    assert.deepEqual(localMenuIsolation, {
      hasTextNode: true,
      menuWheelPrevented: false,
      canvasWheelPrevented: true,
      textSelectPrevented: false,
      canvasSelectPrevented: true,
    });
  }
  await checkMobileScreenMenu();
  const orientationSelect = select('pwa-orientation');
  assert.equal(await evaluate(orientationSelect), null, 'Browser tabs leave rotation to the system');

  await rotate(390, 740, 'portraitPrimary', 0);
  await connect('Windows', false, false, true);
  await until(select('mobile-dock-expand'));
  await tapElement(select('mobile-dock-expand'));
  await checkMobileScreenMenu();
  await reportMultipleDisplays();
  await until(select('menu-display-1'));
  await checkMenuRowSpacing();
  const savedOrientation = "JSON.parse(localStorage.getItem('rd_web_prefs'))?.pwaOrientation";
  const orientationRow = orientationSelect + '.closest("label").innerText';
  async function checkOrientation(mode) {
    await until(`!${orientationSelect}.disabled && ${mode}.test(${orientationSelect}.textContent)`);
    // A previous failure may still be visible while the user retries.
    assert.doesNotMatch(await evaluate(sessionTip + '?.textContent ?? ""'), /已切换到|Switched to/);
  }
  async function chooseOrientation(index) {
    // Global settings places local display options below picture quality.
    // On a short landscape viewport, scroll naturally before tapping the selector.
    const scroll = await evaluate(`(() => {
      const element = ${orientationSelect};
      const pane = element?.closest('.rd-settings-main');
      if (!pane) return null;
      const row = element.getBoundingClientRect(), rect = pane.getBoundingClientRect();
      if (row.top + row.height / 2 <= rect.bottom) return null;
      return { x: rect.right - 16, from: rect.bottom - 20, to: rect.top + 20, previous: pane.scrollTop };
    })()`);
    if (scroll) {
      await touch('touchStart', [{ x: scroll.x, y: scroll.from }]);
      for (let step = 1; step <= 6; step++) {
        await touch('touchMove', [{ x: scroll.x, y: scroll.from + (scroll.to - scroll.from) * step / 6 }]);
        await delay(35);
      }
      await touch('touchEnd');
      await until(`(() => {
        const el = ${orientationSelect}, rect = el.getBoundingClientRect();
        return el.closest('.rd-settings-main').scrollTop > ${scroll.previous} &&
          el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })()`);
    }
    await tapElement(orientationSelect);
    await until(list);
    assert.equal(await evaluate(list + '.children.length'), 2, 'Only fixed landscape and portrait are offered');
    const option = list + '.children[' + index + ']';
    await evaluate(option + '.scrollIntoView({ block: "nearest" })');
    await tapElement(option);
  }
  assert.deepEqual(await evaluate('window.orientationCalls'), ['portrait-primary']);
  assert.match(await evaluate(orientationSelect + '.textContent'), /竖屏|Portrait/);
  await evaluate('window.rejectOrientationLock = true');
  await chooseOrientation(0);
  assert.match(await evaluate(orientationSelect + '.textContent'), /竖屏|Portrait/);
  await tipMatches(/无法切换|Could not change/);
  assert.doesNotMatch(await evaluate(orientationRow), /无法切换|Could not change/);
  assert.equal(await evaluate(savedOrientation), undefined);

  await evaluate('window.rejectOrientationLock = false; window.delayOrientationLock = true');
  await chooseOrientation(0);
  await until(orientationSelect + '.disabled');
  assert.ok(await evaluate(orientationSelect + '.querySelector("svg[class*=animate-spin]") !== null'));
  assert.doesNotMatch(await evaluate(sessionTip + '?.textContent ?? ""'), /已切换到横屏|Switched to Landscape/);
  assert.equal(await evaluate(savedOrientation), undefined);
  await evaluate('window.finishOrientationLock()');
  await checkOrientation(/横屏|Landscape/);
  assert.equal(await evaluate(savedOrientation), undefined, 'Landscape only applies to the current document');
  await rotate(740, 390, 'landscapePrimary', 90);
  await tapElement(select('dock-display'));
  await tapElement(select('dock-display'));
  assert.match(await evaluate(orientationSelect + '.textContent'), /横屏|Landscape/);
  await tapElement(select('dock-menu'));
  await tapElement(select('session-menu') + '.querySelector("button.destructive")');
  await tapElement(select('confirm-action-submit'));
  await until(select('mobile-open-settings'));
  assert.deepEqual(await evaluate('window.orientationCalls'), ['portrait-primary', 'landscape-primary', 'landscape-primary'],
    'Rotation, reopening the menu and disconnecting do not change the lock');

  await rotate(390, 740, 'portraitPrimary', 0);
  const pwaUrl = new URL(await evaluate('location.href'));
  pwaUrl.searchParams.set('preservePrefs', '1');
  async function reopenOrientationSettings(denyFullscreen = false) {
    await cdp('Page.navigate', { url: pwaUrl.href });
    if (pwaUrl.searchParams.has('afterPwaUpdate')) {
      await until(select('screen-lock-password'));
      await tapElement(select('screen-lock-password'));
      assert.deepEqual(await evaluate('window.orientationCalls'), ['portrait-primary'], 'Typing must not trigger fullscreen');
    }
    await unlockScreen(evaluate, until);
    assert.deepEqual(await evaluate('window.orientationCalls.filter(call => call !== "portrait-primary")'), [],
      'Startup and synthetic clicks never request fullscreen or landscape');
    if (denyFullscreen) await evaluate('window.denyFullscreen = true');
    await tapElement(select('mobile-open-settings'));
    await tapElement(select('settings-tab-display'));
    await until(orientationSelect);
    assert.equal(await evaluate(sessionTip), null, 'Restoring the orientation never shows a manual switch tip');
    assert.doesNotMatch(await evaluate(orientationRow), /全屏|fullscreen|无法切换|Could not change|不支持|does not support/i);
  }
  for (const legacy of ['landscape', 'system']) {
    await evaluate(`localStorage.setItem('rd_web_prefs', JSON.stringify({
      ...JSON.parse(localStorage.getItem('rd_web_prefs')), pwaOrientation: '${legacy}'
    }))`);
    await reopenOrientationSettings();
    assert.match(await evaluate(orientationSelect + '.textContent'), /竖屏|Portrait/);
    assert.deepEqual(await evaluate('window.orientationCalls'), ['portrait-primary'], 'Ignore saved ' + legacy);
  }
  await chooseOrientation(0);
  await checkOrientation(/横屏|Landscape/);
  await chooseOrientation(1);
  await checkOrientation(/竖屏|Portrait/);
  assert.equal(await evaluate(sessionTip), null, 'Rotation is visible without a toast');
  assert.deepEqual(await evaluate('window.orientationCalls'), ['portrait-primary', 'landscape-primary', 'portrait-primary']);
  await reopenOrientationSettings();
  await chooseOrientation(0);
  await checkOrientation(/横屏|Landscape/);
  await evaluate('window.orientationUnavailable = true');
  await chooseOrientation(1);
  await tipMatches(/不支持|does not support/);
  assert.deepEqual(await evaluate('window.orientationCalls'), ['portrait-primary', 'landscape-primary', 'portrait-primary', 'unlock']);
  assert.equal(await evaluate(orientationSelect + '.hasAttribute("aria-haspopup")'), false);
  assert.match(await evaluate(orientationSelect + '.textContent'), /竖屏|Portrait/);
  pwaUrl.searchParams.set('standaloneOrientation', '1');
  await reopenOrientationSettings();
  assert.match(await evaluate(orientationSelect + '.getAttribute("aria-label")'), /屏幕方向.*竖屏|Screen orientation.*Portrait/);
  await evaluate('window.delayOrientationLock = true');
  await chooseOrientation(0);
  await until('window.finishOrientationLock');
  await tapElement(select('settings-tab-general'));
  // Preference reset is available only in the desktop settings layout.
  await rotate(1024, 1366, 'portraitPrimary', 0);
  await until(select('settings-reset-prefs'));
  await evaluate(`(() => {
    const button = ${select('settings-reset-prefs')};
    const group = button.closest('details');
    if (group && !group.open) group.querySelector('summary').click();
    button.click();
  })()`);
  await until(select('confirm-action-submit'));
  await tapElement(select('confirm-action-submit'));
  await rotate(390, 740, 'portraitPrimary', 0);
  await until(select('settings-opt-privacy-mode'));
  await evaluate('window.delayOrientationLock = false; window.finishOrientationLock()');
  await until('window.orientationCalls.length === 3');
  assert.deepEqual(await evaluate('window.orientationCalls'), ['portrait-primary', 'landscape-primary', 'portrait-primary']);
  await tapElement(select('settings-tab-display'));
  await until(orientationSelect);
  assert.match(await evaluate(orientationSelect + '.textContent'), /竖屏|Portrait/);
  assert.doesNotMatch(await evaluate(sessionTip + '?.textContent ?? ""'), /已切换到横屏|Switched to Landscape/);
  pwaUrl.searchParams.set('standaloneOrientation', 'unsupported');
  await reopenOrientationSettings();
  assert.equal(await evaluate(orientationSelect + '.hasAttribute("aria-haspopup")'), false);
  assert.match(await evaluate('document.getElementById(' + orientationSelect + '.getAttribute("aria-describedby")).textContent'),
    /不支持|does not support/);
  assert.match(await evaluate(orientationSelect + '.textContent'), /竖屏|Portrait/, 'Ignore saved auto-rotation when unsupported');
  await tapElement(orientationSelect);
  await tipMatches(/不支持|does not support/);
  assert.deepEqual(await evaluate('window.orientationCalls'), []);
  pwaUrl.searchParams.delete('preservePrefs');
  pwaUrl.searchParams.set('standaloneOrientation', 'unavailable');
  await reopenOrientationSettings();
  assert.equal(await evaluate(orientationSelect + '.hasAttribute("aria-haspopup")'), false);
  assert.match(await evaluate(orientationSelect + '.textContent'), /竖屏|Portrait/);
  assert.deepEqual(await evaluate('window.orientationCalls'), ['portrait-primary']);
  pwaUrl.searchParams.set('standaloneOrientation', 'denied');
  await reopenOrientationSettings();
  await chooseOrientation(0);
  await tipMatches(/无法切换|Could not change/);
  assert.match(await evaluate(orientationSelect + '.textContent'), /竖屏|Portrait/);
  assert.equal(await evaluate(savedOrientation), undefined, 'Rejected rotation leaves the portrait default intact');
  assert.deepEqual(await evaluate('window.orientationCalls'), ['portrait-primary', 'landscape-primary']);

  pwaUrl.searchParams.set('standaloneOrientation', 'fullscreen');
  await reopenOrientationSettings();
  assert.match(await evaluate(orientationSelect + '.textContent'), /竖屏|Portrait/);
  const takeOrientationCalls = () => evaluate('window.orientationCalls.splice(0)');
  assert.deepEqual(await takeOrientationCalls(), ['portrait-primary'], 'Startup must not request fullscreen');
  await evaluate('window.denyFullscreen = true');
  await chooseOrientation(0);
  assert.deepEqual(await takeOrientationCalls(), ['landscape-primary', 'fullscreen']);
  await tipMatches(/无法切换|Could not change/);
  assert.equal(await evaluate(savedOrientation), undefined);
  await evaluate('window.denyFullscreen = false; window.rejectOrientationLock = true');
  await chooseOrientation(0);
  await until('!document.fullscreenElement && !' + orientationSelect + '.disabled');
  assert.deepEqual(await takeOrientationCalls(), ['landscape-primary', 'fullscreen', 'landscape-primary']);
  await tipMatches(/无法切换|Could not change/);
  assert.equal(await evaluate(savedOrientation), undefined, 'A failed fullscreen retry must not save a choice');
  await evaluate('window.rejectOrientationLock = false');
  await chooseOrientation(0);
  await checkOrientation(/横屏|Landscape/);
  assert.equal(await evaluate('document.fullscreenElement === document.documentElement'), true);
  await chooseOrientation(1);
  await checkOrientation(/竖屏|Portrait/);
  await chooseOrientation(0);
  await checkOrientation(/横屏|Landscape/);
  assert.deepEqual(await takeOrientationCalls(), ['landscape-primary', 'fullscreen', 'landscape-primary', 'portrait-primary', 'landscape-primary']);
  await evaluate('document.exitFullscreen()');
  await until('/竖屏|Portrait/.test(' + orientationSelect + '.textContent)');
  assert.deepEqual(await takeOrientationCalls(), [], 'Returning to standalone does not replay saved locks');

  pwaUrl.searchParams.set('afterPwaUpdate', '1');
  await reopenOrientationSettings();
  assert.deepEqual(await takeOrientationCalls(), ['portrait-primary'], 'An upright phone must stay out of fullscreen');
  await rotate(740, 390, 'landscapePrimary', 90);
  await until('/横屏|Landscape/.test(' + orientationSelect + '.textContent)');
  assert.deepEqual(await takeOrientationCalls(), [], 'Sensor changes never request a landscape lock');
  await reopenOrientationSettings();
  assert.deepEqual(await takeOrientationCalls(), ['portrait-primary', 'portrait-primary', 'fullscreen', 'portrait-primary'],
    'A real tap after an update can retry the portrait lock in fullscreen');
  assert.equal(await evaluate('document.fullscreenElement === document.documentElement'), true);
  await evaluate('document.exitFullscreen()');
  await until('/横屏|Landscape/.test(' + orientationSelect + '.textContent)');
  await rotate(390, 740, 'portraitPrimary', 0);
  await until('/竖屏|Portrait/.test(' + orientationSelect + '.textContent)');
  await chooseOrientation(0);
  await checkOrientation(/横屏|Landscape/);
  assert.deepEqual(await takeOrientationCalls(), ['landscape-primary', 'fullscreen', 'landscape-primary']);
  await rotate(740, 390, 'landscapePrimary', 90);
  await reopenOrientationSettings(true);
  assert.deepEqual(await takeOrientationCalls(), ['portrait-primary', 'portrait-primary', 'fullscreen'],
    'A denied update retry is silent and never repeats on subsequent taps');
  await evaluate('window.denyFullscreen = false');
  await chooseOrientation(1);
  await checkOrientation(/竖屏|Portrait/);
  assert.deepEqual(await takeOrientationCalls(), ['portrait-primary', 'fullscreen', 'portrait-primary']);
  console.log('Installed PWA: portrait on launch and update, manual switches and fullscreen fallback verified.');

  await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  // A visible tab in headless Chrome does not necessarily own window focus.
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  await checkDesktopSessionView();
  await checkCompactDesktopActions();
  await checkSecureAttentionShortcut();
  await checkDesktopIdle();
  await checkSessionLock();
  await checkDesktopClipboard();
  await checkHostKeyboardPermission();
  await checkDesktopAllWindows();
  async function assertDesktopKeyboard() {
    await until(`${keyboardGrip} && ${virtualKeyboard} && !${virtualKeyboard}.inert`);
    assert.ok(await evaluate(`${softbar}.dataset.floating === "true" &&
      !${keyboardSwitch} && !${select('soft-input')} && ${softbar}.querySelectorAll('[data-testid="soft-hide"]').length === 1`),
      'A desktop keyboard opens directly with one hide button and no system input or keyboard switch');
  }
  await connect();
  await openDesktopToolbar();
  const desktopKeyboardButton = select('toolbar-virtual-keyboard');
  assert.equal(await evaluate(select('toolbar-pin')), null);
  assert.match(await evaluate(desktopKeyboardButton + '.title'), /^(虚拟键盘|Virtual keyboard)$/);
  assert.equal(await evaluate(desktopKeyboardButton + '.textContent.trim()'), '');
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(select('session-menu'));
  assert.equal(await evaluate(sessionTip), null, 'Opening the desktop menu needs no toast');
  assert.equal(await evaluate(select('menu-keyboard')), null);
  assert.equal(await evaluate(select('session-menu') + '.querySelector(".session-mode-switch") === null'), true);
  await checkMenuRowSpacing();
  assert.equal(await evaluate('Boolean(' + select('menu-cad') + ')'), false);
  assert.equal(await evaluate(select('menu-switch-ime')), null);
  const hasLockAction = `Array.from(${select('session-menu')}.querySelectorAll('button'))
    .some(button => /^(Lock device|锁定设备)$/.test(button.textContent.trim()))`;
  assert.ok(await evaluate(hasLockAction));
  const viewOnlyToggle = select('session-view-only-toggle');
  await evaluate(viewOnlyToggle + '.click()');
  await until(select('toolbar-open-menu'));
  assert.equal(await evaluate(desktopKeyboardButton), null);
  await checkTopNotice('view-only-banner');
  assert.match(await evaluate(select('view-only-banner') + '.textContent'), /仅查看模式|view.only/i);
  assert.equal(await evaluate(sessionTip), null, 'The desktop view-only banner already shows the mode');
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(viewOnlyToggle + '?.checked');
  assert.ok(await evaluate(`!${select('menu-cad')} && !(${hasLockAction})`));
  await evaluate(viewOnlyToggle + '.click()');
  await until(select('view-only-banner') + ' === null');
  assert.equal(await evaluate(sessionTip), null, 'Resuming control dismisses the banner silently');
  await clickButton(desktopKeyboardButton);
  await assertDesktopKeyboard();
  assert.equal(await evaluate(desktopKeyboardButton + '.getAttribute("aria-pressed")'), 'true');
  await clickButton(desktopKeyboardButton);
  await until(softbar + ' === null');
  assert.equal(await evaluate(desktopKeyboardButton + '.getAttribute("aria-pressed")'), 'false');
  await clickButton(desktopKeyboardButton);
  await assertDesktopKeyboard();
  assert.equal(await evaluate(shortcutButton + '.textContent'), 'Ctrl+A');
  await evaluate(settingsButton + '.click()');
  await until(savedCombo);
  assert.equal(await evaluate(functionKey('Escape') + ' === null'), true);
  assert.ok(await evaluate('Boolean(' + functionKey('Tab') + ')'));
  await evaluate(savedCombo + '.click()');
  await evaluate(tabOption + '.click()');
  await evaluate(escapeOption + '.click()');
  assert.equal(await evaluate(shortcutButton + ' === null'), true);
  assert.ok(await evaluate('Boolean(' + functionKey('Escape') + ')'));
  // Holding Escape while focused inside SoftShortcutSettings must close it without leaking repeats to the remote host.
  const keysBeforeShortcutEsc = await evaluate("window.sent.filter(event => event.type === 'key').length");
  await evaluate(shortcutSettings + '.querySelector("button").focus()');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(shortcutSettings + ' === null');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, autoRepeat: true });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  assert.equal(await evaluate("window.sent.filter(event => event.type === 'key').length"), keysBeforeShortcutEsc,
    'Holding Escape inside SoftShortcutSettings must not leak repeated Escape presses to the remote host');
  console.log('Function settings: content-sized choices, one-tap toggles, saved shortcuts and persistence verified.');
  assert.equal(await evaluate(select('soft-mod-win') + '.textContent'), 'Win');
  assert.equal(await evaluate(select('soft-mod-alt') + '.textContent'), 'Alt');
  await evaluate(select('soft-hide') + '.click()');
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(select('session-backdrop'));
  assert.equal(await evaluate(hasPrivacySwitch), true);
  assert.equal(await evaluate(connectionDetails + ' === null'), true);
  await setSystemTheme('dark');
  assert.equal(await css(select('session-view-only-toggle'), 'backgroundColor'), 'rgb(108, 119, 132)');
  await assertDesktopMenuIcons();
  await setSystemTheme('light');
  assert.equal(await css(select('session-view-only-toggle'), 'backgroundColor'), 'rgb(120, 132, 148)');
  await setSystemTheme('dark');
  await evaluate(select('menu-tab-display') + '.click()');
  assert.equal(await evaluate(hasPrivacySwitch), false);
  assert.equal(await evaluate(sessionTip), null, 'Switching to display settings needs no toast');
  await evaluate(select('menu-tab-display') + '.click()');
  assert.equal(await evaluate(sessionTip), null, 'Selecting the active menu tab does not announce a change');
  assert.equal(await evaluate(connectionDetails + ' === null'), true);
  await evaluate(select('menu-tab-control') + '.click()');
  await until(hasPrivacySwitch);
  assert.equal(await evaluate(sessionTip), null, 'Returning to control settings needs no toast');
  await evaluate(select('menu-tab-display') + '.click()');
  for (const id of ['codec-select', 'session-true-color']) assert.equal(await evaluate(select(id)), null);
  assert.equal(await css(select('fps-select'), 'color'), 'rgb(166, 180, 195)', 'Desktop closed values are secondary to row titles');
  await evaluate(select('fps-select') + '.click()');
  await until(list);
  assert.equal(await css(list, 'backgroundColor'), 'rgb(51, 56, 63)');
  assert.equal(await css(list, 'borderTopColor'), 'rgb(100, 106, 114)');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  assert.equal(await css(list + '.querySelector("[role=option].active")', 'backgroundColor'), 'rgb(70, 81, 93)');
  assert.equal(await css(list + '.querySelector("[aria-selected=true]:not(.active)")', 'backgroundColor'), 'rgb(61, 70, 82)');
  assert.ok(await evaluate(`[...${list}.querySelectorAll('[role=option]')].every(option => option.getBoundingClientRect().height >= 44)`));
  await setSystemTheme('light');
  assert.equal(await css(list, 'backgroundColor'), 'rgb(255, 255, 255)', 'Desktop light dropdown keeps its original surface');
  await setSystemTheme('dark');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(list + ' === null');
  await evaluate(`Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => ${select('stage')} })`);
  await evaluate(select('fps-select') + '.click()');
  await until(list);
  assert.equal(await evaluate(`${list}.parentElement === ${select('stage')}`), true,
    'In fullscreen the dropdown must render inside the fullscreen stage to stay visible');
  const fsWheelBlocked = await evaluate(`(() => {
    const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 24 });
    ${list}.dispatchEvent(e);
    return e.defaultPrevented;
  })()`);
  assert.equal(fsWheelBlocked, false, 'Fullscreen dropdown inside remote stage must remain wheel-scrollable');
  // Focus retention must not steal focus back to hidden capture from a local fullscreen dropdown.
  await evaluate(`${list}.focus(); window.dispatchEvent(new Event('focus'));`);
  assert.equal(await evaluate(`document.activeElement === ${list}`), true);
  // Escape closes the dropdown first without closing the session menu.
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(list + ' === null');
  assert.equal(await evaluate('Boolean(' + select('session-menu') + ')'), true, 'First Escape closes the fullscreen dropdown, not the session menu');
  await evaluate('delete document.fullscreenElement');
  await evaluate(select('menu-tab-control') + '.click()');
  await until(hasPrivacySwitch);
  const privacyLabel = `Array.from(${select('session-menu')}.querySelectorAll('label')).find(el => /Privacy mode|隐私模式/.test(el.textContent))`;
  await evaluate(privacyLabel + '.click()');
  await until(`${select('session-menu')}.querySelector('[role="switch"][aria-busy="true"]')`);
  assert.equal(await evaluate(sessionTip), null, 'Privacy progress is shown on the switch');
  await evaluate(`window.sessionSocket.onmessage({ data: JSON.stringify({ type: 'privacyResult', failed: true }) })`);
  const privacyFailure = /无法确认隐私模式是否已切换|could not confirm the change/i;
  await tipMatches(privacyFailure);
  await evaluate(select('menu-tab-display') + '.click()');
  await tipMatches(privacyFailure);
  assert.equal(await evaluate(select('stage') + '.dataset.remoteActive'), 'false');
  await evaluate(select('session-close') + '.click()');
  await until(select('stage') + '.dataset.remoteActive === "true"');
  await until(select('live-connection-badge'));
  await checkTopNotice('session-tip');
  await tipMatches(privacyFailure);
  console.log('Windows: Win and Alt labels, Ctrl+Alt+Del, and desktop menu input isolation verified.');

  const displayReply = async display => {
    await evaluate(`window.sessionSocket.onmessage({ data: JSON.stringify({
      type: 'display', display: ${display}, width: 1280, height: 800,
    }) })`);
    await until(select('stage-reconnect-banner') + ' === null');
  };
  const displayRequests = () => evaluate("window.sent.filter(e => e.type === 'switchDisplay').map(e => e.display)");
  const secondMonitor = select('toolbar-display-1');
  const secondMenuMonitor = select('menu-display-1');
  await reportMultipleDisplays();
  await until(secondMonitor);
  await evaluate(`${select('toolbar-display-2')}.click(); ${secondMonitor}.click(); ${secondMonitor}.click()`);
  await until(secondMonitor + '?.getAttribute("aria-busy") === "true"');
  assert.doesNotMatch(await evaluate(sessionTip + '?.textContent ?? ""'), /正在切换屏幕|switching displays/i);
  assert.equal(await evaluate(select('toolbar-display-0') + '.getAttribute("aria-pressed")'), 'true');
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(select('menu-tab-display'));
  await evaluate(select('menu-tab-display') + '.click()');
  await until(secondMenuMonitor + '?.getAttribute("aria-busy") === "true"');
  await checkMenuRowSpacing();
  assert.equal(await evaluate(secondMenuMonitor + '.getAttribute("aria-pressed")'), 'false');
  assert.equal(await evaluate(select('resolution-select') + '.disabled'), true);
  await evaluate(secondMenuMonitor + '.click()');
  assert.deepEqual(await displayRequests(), [1], 'Only one switch can be pending across toolbar and menu');
  await displayReply(0);
  await tipMatches(/未能确认屏幕切换|could not confirm the display/i);
  await evaluate(secondMenuMonitor + '.click()');
  assert.deepEqual(await displayRequests(), [1, 1], 'A host reply keeping the first display allows retry');
  await reportMultipleDisplays(0, 'Renamed host');
  await evaluate(`window.sessionSocket.onmessage({ data: JSON.stringify({
    type: 'resolutions', display: 0, sizes: [{ width: 1280, height: 800 }, { width: 1920, height: 1080 }],
  }) })`);
  assert.doesNotMatch(await evaluate(sessionTip + '?.textContent ?? ""'), /正在切换屏幕|switching displays/i);
  assert.equal(await evaluate(secondMenuMonitor + '.getAttribute("aria-busy")'), 'true');
  assert.equal(await evaluate(select('resolution-select') + '.disabled'), true);
  await displayReply(1);
  await until(secondMenuMonitor + '?.getAttribute("aria-pressed") === "true"');
  await evaluate(select('session-close') + '.click()');
  await until(secondMonitor + '?.getAttribute("aria-pressed") === "true"');
  const firstMonitor = select('toolbar-display-0');
  await evaluate(`(() => {
    const schedule = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => schedule(callback, delay === 5000 ? 0 : delay, ...args);
    try { ${firstMonitor}.click(); } finally { window.setTimeout = schedule; }
  })()`);
  await tipMatches(/未能确认屏幕切换|could not confirm the display/i);
  assert.equal(await evaluate(secondMonitor + '.getAttribute("aria-pressed")'), 'true');
  await evaluate(firstMonitor + '.click()');
  assert.deepEqual(await displayRequests(), [1, 1, 0, 0], 'An unanswered switch times out without moving the selection');
  await reportMultipleDisplays(0);
  await until(firstMonitor + '?.getAttribute("aria-pressed") === "true"');
  assert.doesNotMatch(await evaluate(sessionTip + '?.textContent ?? ""'), /已切换到屏幕|switched to display/i);

  await connect('Mac OS', true);
  // Diagnostics can start open. A recovering transport cannot unlock login.
  await reportVideoRecovery(true);
  const diagnostics = select('diagnostic-overlay');
  for (const metric of ['fps', 'bitrate', 'rtt']) await until(select(`diag-value-${metric}`));
  assert.match(await evaluate(select('capture') + '.getAttribute("aria-label")'), /远程键盘输入|Remote keyboard input/);
  assert.equal(await evaluate(select('capture') + '.getAttribute("aria-hidden")'), null);
  await until(select('diag-picture-state') + '?.dataset.state === "recovering"');
  assert.match(await evaluate(select('diag-picture-state') + '.getAttribute("aria-label")'), /Recovering picture|画面恢复中/);
  assert.doesNotMatch(await evaluate(diagnostics + '.textContent'), /128 KiB|Gateway queue|Dropped frames|网关队列|网关丢帧/);
  const controlsBeforeClosingDiagnostics = await evaluate("window.sent.filter(event => event.type === 'key' || event.type === 'mouse').length");
  await evaluate(select('diag-close') + '.focus()');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await until(select('diagnostic-overlay') + ' === null');
  // Reopen via desktop toolbar's live-connection-badge and close again
  await evaluate(select('session-handle') + '?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }))');
  await evaluate(select('session-handle') + '?.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true }))');
  await until(select('live-connection-badge'));
  await checkConnectionHealth();
  await evaluate(select('toolbar-collapse') + '.click()');
  await until(select('session-handle'));
  assert.equal(await evaluate("window.sent.filter(event => event.type === 'key' || event.type === 'mouse').length"), controlsBeforeClosingDiagnostics);
  await openDesktopToolbar();
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(select('session-menu'));
  assert.equal(await evaluate(select('menu-cad') + ' === null'), true);
  await evaluate(select('session-close') + '.click()');
  await clickButton(desktopKeyboardButton);
  await assertDesktopKeyboard();
  assert.equal(await evaluate(select('soft-mod-win') + '.textContent'), 'Command');
  assert.equal(await evaluate(select('soft-mod-alt') + '.textContent'), 'Option');
  await evaluate(select('soft-mod-win') + '.click()');
  await clickButton(virtualChar('c'));
  const keys = await evaluate("window.sent.filter(event => event.type === 'key')");
  assert.deepEqual(keys.map(key => [key.action, key.mode, key.rawCode]), [
    ['down', 'map', 0x37], ['down', 'map', 0x08], ['up', 'map', 0x08], ['up', 'map', 0x37],
  ]);
  console.log('macOS: Command and Option labels and Command+C events verified.');

  assert.equal(await evaluate(select('soft-chord-toggle') + ' === null'), true);
  assert.equal(await evaluate(functionKey('PageDown') + ' === null'), true);
  await evaluate(settingsButton + '.click()');
  await until(shortcutOption(':PageDown'));
  await evaluate(settingsButton + '.click()');
  assert.equal(await topRowLabels(), '1234567890');
  await assertVirtualKeyboardFits();
  assert.notEqual(await evaluate(stage + '.dataset.keyboardAvoiding'), 'true');
  const rectOf = element => evaluate(element + '.getBoundingClientRect().toJSON()');
  const wideKeyboard = await rectOf(virtualKeyboard);
  const handle = await rectOf(keyboardGrip);
  const start = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
  const end = { x: start.x + 120, y: start.y - 100 };
  const toolbar = select('desktop-toolbar');
  if (await evaluate(toolbar + ' === null')) await openDesktopToolbar();
  const surfacesMatch = active => `(() => {
    const panels = [${toolbar}, ${softbar}];
    if (!panels.every(el => el?.matches(':hover, :focus-within') === ${active} && !el.getAnimations().length)) return false;
    const [menu, keyboard] = panels.map(el => getComputedStyle(el));
    return menu.backgroundColor === keyboard.backgroundColor && menu.opacity === keyboard.opacity;
  })()`;
  for (const theme of ['light', 'dark']) {
    await setSystemTheme(theme);
    // Re-enter the toolbar so an earlier mouseleave cannot hide it mid-transition.
    const bar = await rectOf(toolbar);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: bar.x + bar.width / 2, y: bar.y + bar.height / 2 });
    await evaluate(select('toolbar-open-menu') + '.focus()');
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start });
    await until(surfacesMatch(true));
    await evaluate(select('capture') + '.focus()');
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 180 });
    await until(surfacesMatch(false));
    // The individual keys transition independently of the toolbar/keyboard shell.
    await until(`[
      ${virtualChar('5')}, ${virtualChar('a')}, ${select('virtual-keyboard-page')}, ${select('soft-mod-ctrl')},
      ${virtualKeyboard}.querySelector('[data-key="Space"]'), ${virtualKeyboard}.querySelector('[data-key="Enter"]')
    ].every(key => key && !key.getAnimations().length)`);
    assert.equal(await css(virtualKeyboard, 'backgroundColor'), 'rgba(0, 0, 0, 0)');
    const digitSurface = await css(virtualChar('5'), 'backgroundColor');
    const actionSurface = await css(select('virtual-keyboard-page'), 'backgroundColor');
    assert.notEqual(digitSurface, 'rgba(0, 0, 0, 0)');
    assert.notEqual(digitSurface, actionSurface);
    assert.equal(await css(virtualChar('a'), 'backgroundColor'), digitSurface);
    assert.equal(await css(select('soft-mod-ctrl'), 'backgroundColor'), actionSurface);
    assert.equal(await css(`${virtualKeyboard}.querySelector('[data-key="Space"]')`, 'backgroundColor'), digitSurface);
    assert.equal(await css(`${virtualKeyboard}.querySelector('[data-key="Enter"]')`, 'backgroundColor'), actionSurface);
    for (const target of [settingsButton, select('soft-hide'), select('soft-mod-ctrl')]) {
      const rect = await rectOf(target);
      assert.ok(rect.width >= 38 && rect.height >= 38, 'Desktop shortcut and hide targets are at least 38px at full size');
    }
    await clickButton(settingsButton);
    await until(`${softbar}.querySelector('.soft-shortcut-settings')`);
    const popup = await rectOf(`${softbar}.querySelector('.soft-shortcut-settings')`);
    const functionRow = await rectOf(select('soft-function-row'));
    const panel = await rectOf(softbar);
    assert.ok(Math.abs(popup.top - functionRow.bottom) < 1 && popup.bottom <= panel.bottom,
      'Shortcut settings start beneath the expanded shortcut row and fit inside the floating keyboard');
    await clickButton(settingsButton);
    await until(`!${softbar}.querySelector('.soft-shortcut-settings')`);
  }
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start });
  const beforeKeyboardDrag = await evaluate(viewInputs);
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', buttons: 1, clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...end, button: 'left', buttons: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', clickCount: 1 });
  const movedKeyboard = await rectOf(virtualKeyboard);
  assert.deepEqual([Math.round(movedKeyboard.x - wideKeyboard.x), Math.round(movedKeyboard.y - wideKeyboard.y)],
    [120, -100], 'Dragging the handle moves the keyboard on both axes');
  assert.deepEqual(await evaluate(viewInputs), beforeKeyboardDrag, 'Dragging the keyboard must not send remote input');
  await evaluate(keyboardGrip + '.focus()');
  await pressDesktopKey('ArrowLeft', 'ArrowLeft', { windowsVirtualKeyCode: 37 });
  const nudgedKeyboard = await rectOf(virtualKeyboard);
  assert.ok(nudgedKeyboard.x < movedKeyboard.x && nudgedKeyboard.y === movedKeyboard.y);
  assert.deepEqual(await evaluate(viewInputs), beforeKeyboardDrag, 'Moving the keyboard with arrows must not send remote input');
  for (const remoteImeEnabled of [true, false]) {
    await clickButton(select('soft-hide'));
    await until(softbar + ' === null');
    if (await evaluate(select('toolbar-open-menu') + ' === null')) await openDesktopToolbar();
    await clickButton(select('toolbar-remote-ime'));
    assert.equal(await evaluate(select('toolbar-remote-ime') + '.getAttribute("aria-pressed")'), String(remoteImeEnabled));
    assert.equal(await evaluate(sessionTip), null, 'The desktop IME button shows its state');
    await clickButton(desktopKeyboardButton);
    await assertDesktopKeyboard();
    assert.deepEqual(await rectOf(virtualKeyboard), nudgedKeyboard,
      `Reopening with remote IME ${remoteImeEnabled ? 'on' : 'off'} restores the position within the session`);
    if (remoteImeEnabled) {
      const beforeDigit = await evaluate(sentImeKeys + '.length');
      await clickButton(virtualChar('5'));
      assert.deepEqual((await evaluate(sentImeKeys)).slice(beforeDigit).map(e => [e.action, e.mode, e.rawCode]),
        [['down', 'map', 0x17], ['up', 'map', 0x17]]);
    }
  }
  const desktopTypingStart = await evaluate(keyEvents + '.length');
  await clickButton(virtualChar('5'));
  assert.deepEqual(await rectOf(virtualKeyboard), nudgedKeyboard, 'Typing must not move the keyboard');
  await clickButton(pageSwitch);
  await clickButton(virtualChar(','));
  await cdp('Emulation.setDeviceMetricsOverride', { width: 560, height: 420, deviceScaleFactor: 1, mobile: false });
  await until(`(() => {
    const panel = ${softbar}.getBoundingClientRect();
    return panel.left >= 0 && panel.top >= 0 && panel.right <= innerWidth && panel.bottom <= innerHeight;
  })()`);
  const narrowKeyboard = await rectOf(virtualKeyboard);
  assert.ok(narrowKeyboard.width < wideKeyboard.width);
  assert.ok(Math.abs((narrowKeyboard.width / narrowKeyboard.height) / (wideKeyboard.width / wideKeyboard.height) - 1) < 0.01,
    'The desktop key area keeps its proportions when the window shrinks');
  await assertVirtualKeyboardFits();
  await cdp('Emulation.setDeviceMetricsOverride', { width: 700, height: 800, deviceScaleFactor: 1, mobile: false });
  await assertDesktopKeyboard();
  await clickButton(select('soft-hide'));
  await until(softbar + ' === null && document.activeElement === ' + select('capture'));
  await pressDesktopKey('KeyA', 'a', { windowsVirtualKeyCode: 65 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', modifiers: 8, windowsVirtualKeyCode: 16 });
  await pressDesktopKey('ArrowLeft', 'ArrowLeft', { modifiers: 8, windowsVirtualKeyCode: 37 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
  assert.deepEqual((await evaluate(keyEvents)).slice(desktopTypingStart).map(e => [e.action, e.control ?? e.chr]), [
    ['down', '5'], ['up', '5'], ['down', ','], ['up', ','], ['down', 'a'], ['up', 'a'],
    ['down', 'Shift'], ['down', 'ArrowLeft'], ['up', 'ArrowLeft'], ['up', 'Shift'],
  ]);
  if (await evaluate(toolbar + ' === null')) await openDesktopToolbar();
  assert.equal(await evaluate(select('capsule-keyboard')), null, 'A narrow mouse window keeps the desktop keyboard entry');
  await clickButton(desktopKeyboardButton);
  await assertDesktopKeyboard();
  const beforeKeyboardFocus = await evaluate(sentImeKeys + '.length');
  await pressDesktopKey('KeyM', 'M', { modifiers: 11, windowsVirtualKeyCode: 77 });
  await until('document.activeElement === ' + keyboardGrip);
  await pressDesktopKey('Space', ' ', { windowsVirtualKeyCode: 32, text: ' ' });
  await pressDesktopKey('ArrowUp', 'ArrowUp', { windowsVirtualKeyCode: 38 });
  await pressDesktopKey('Escape', 'Escape', { windowsVirtualKeyCode: 27 });
  await until('document.activeElement === ' + select('capture'));
  assert.equal(await evaluate(sentImeKeys + '.length'), beforeKeyboardFocus);
  await pressDesktopKey('KeyQ', 'q', { windowsVirtualKeyCode: 81 });
  assert.deepEqual((await evaluate(sentImeKeys)).slice(beforeKeyboardFocus).map(e => [e.action, e.chr]),
    [['down', 'q'], ['up', 'q']]);
  await clickButton(select('soft-hide'));
  await until(softbar + ' === null && document.activeElement === ' + select('capture'));
  const beforeNarrowEnter = await evaluate(viewInputs);
  const enterOn = async button => {
    await until(button);
    await evaluate(button + '.focus()');
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  };
  await enterOn(select('session-handle'));
  const narrowIme = select('toolbar-remote-ime');
  await enterOn(narrowIme);
  assert.equal(await evaluate(narrowIme + '.getAttribute("aria-pressed")'), 'true');
  await enterOn(narrowIme);
  assert.deepEqual(await evaluate(viewInputs), beforeNarrowEnter);

  // Exercise the fullest toolbar with a long host name while crossing the desktop split-screen boundary.
  await evaluate(`window.sessionSocket.onmessage({ data: JSON.stringify({
    type: 'peer', platform: 'macOS', hostname: 'Long host name '.repeat(12), currentDisplay: 0,
    privacyAllowed: true, fileTransferAllowed: true, displays: [0, 1, 2].map(index =>
      ({ index, x: index * 1280, y: 0, width: 1280, height: 800, online: true })),
  }) })`);
  await until(select('toolbar-display-2'));
  await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 350, y: 400, modifiers: 1, deltaX: 0, deltaY: -120 });
  await until(select('toolbar-zoom-reset'));
  const longHost = 'REMOTE - Integration Test Workstation with a very long device name';
  await evaluate(`window.sessionSocket.onmessage({data: JSON.stringify({
    type: 'peer', platform: 'Windows', hostname: ${JSON.stringify(longHost)},
    privacyAllowed: true, fileTransferAllowed: true, currentDisplay: 0,
    displays: [0, 1, 2].map(index => ({ index, x: index * 1280, y: 0, width: 1280, height: 800, online: true })),
  })}); window.sessionSocket.onmessage({data: JSON.stringify({type: 'rtt', ms: 135})});`);
  await until(`${select('live-connection-badge')}.title.includes(${JSON.stringify(longHost)}) &&
    ${select('live-connection-badge')}.title.includes("135ms")`);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await clickDesktopAfterResize(select('toolbar-open-menu'), 1280);
  await until(select('session-menu'));
  assert.equal(await evaluate(`(() => {
    const close = ${select('session-close')}.getBoundingClientRect();
    const tabs = ${select('menu-tab-control')}.getBoundingClientRect();
    return close.width >= 38 && close.height >= 38 &&
      Math.abs(close.top + close.height / 2 - tabs.top - tabs.height / 2) < 3;
  })()`), true, 'Menu tabs and the close control share a row and maintain their hit areas');
  assert.ok(await evaluate(`${select('session-menu')}.querySelector("#session-menu-detail").textContent.includes(${JSON.stringify(longHost)})`),
    'Full device identity remains in the dialog description');
  await clickButton(select('menu-tab-display'));
  await clickButton(select('session-close'));
  await until(select('session-menu') + ' === null');
  if (!await evaluate(`Boolean(${toolbar})`)) await openDesktopToolbar();
  await evaluate(select('live-connection-badge') + '.focus()');
  for (const width of [1280, 1024, 1023, 900, 769, 768, 560, 421, 390, 360, 320]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: width > 500 ? 420 : 800, deviceScaleFactor: 1, mobile: false });
    await until(`(() => {
      const bar = ${toolbar};
      if (!bar || !${select('toolbar-fullscreen')} || !${select('toolbar-zoom-reset')} || ${select('mobile-dock-expand')}) return false;
      const rect = bar.getBoundingClientRect();
      if (rect.left < 0 || rect.right > innerWidth || rect.height > innerHeight - 16 || bar.scrollWidth > bar.clientWidth) return false;
      return Array.from(bar.querySelectorAll('button')).filter(button => button.getClientRects().length).every(button => {
        const b = button.getBoundingClientRect();
        if (Math.abs(b.y + b.height / 2 - rect.y - rect.height / 2) >= 1) return false;
        return b.width >= 38 && b.height >= 38 && [[b.x + b.width / 2, b.y + b.height / 2], [b.x + 2, b.y + b.height / 2], [b.right - 2, b.y + b.height / 2], [b.x + b.width / 2, b.y + 2], [b.x + b.width / 2, b.bottom - 2]].every(([x,y]) => button.contains(document.elementFromPoint(x,y)));
      });
    })()`);
  }
  await clickDesktopAfterResize(select('toolbar-zoom-reset'), 320);
  await until(matchesFit);
  await enterOn(select('toolbar-collapse'));
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  const rememberedPeers = ['901234567', '901234568'];
  const legacyPeer = '901234569';
  const samplePassword = 'example-test-password';
  // Keep an unscoped legacy entry alongside the two new scoped passwords. It
  // must never be sent to a server it was not associated with.
  const savedVault = await encryptedVault(profile, { ['id:' + legacyPeer]: samplePassword });
  await evaluate(`localStorage.setItem('rd_web_vault_v1', ${JSON.stringify(savedVault)})`);
  const vaultRaw = "localStorage.getItem('rd_web_vault_v1')";
  const secretCount = `Object.keys(JSON.parse(${vaultRaw}).secrets).length`;
  async function openPeer(peer, requireToken = false) {
    const url = new URL(appUrl);
    url.searchParams.set('preserveVault', '1');
    if (requireToken) url.searchParams.set('requireToken', '1');
    await cdp('Page.navigate', { url: url.href });
    await unlockScreen(evaluate, until);
    await evaluate(`(() => {
      const input = ${select('peer-id')};
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '${peer}');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await until(`window.sent && ${select('peer-id')}?.value.replace(/\\s/g, '') === '${peer}'`);
    await evaluate(select('connect') + '.click()');
  }
  for (const [index, peer] of rememberedPeers.entries()) {
    await openPeer(peer);
    await until(select('password-confirm-connect'));
    await evaluate(select('password') + '.focus()');
    await cdp('Input.insertText', { text: samplePassword });
    await evaluate(select('remember-password') + '.click()');
    await evaluate(select('password-confirm-connect') + '.click()');
    await until(`${secretCount} === ${index + 2}`);
    const raw = await evaluate(vaultRaw);
    assert.ok(Object.values(JSON.parse(raw).secrets).every(record => record.iv && record.ct));
    assert.ok(!raw.includes(samplePassword) && !raw.includes(peer));
    assert.ok(await evaluate("!Object.keys(localStorage).some(key => key.startsWith('rd_web_device_password_v1:'))"));
  }
  const [firstPeer, secondPeer] = rememberedPeers;
  await evaluate('sessionStorage.clear()');
  await openPeer(firstPeer, true);
  await until("window.sent.some(event => event.type === 'connect')");
  assert.equal(await evaluate("window.sent.find(event => event.type === 'connect').password"), samplePassword);
  // The connect button remains mounted but disabled until the rejection arrives.
  await until(select('error-action-password'));
  await until(`${select('connect')} && !${select('connect')}.disabled`);
  await evaluate(select('connect') + '.click()');
  await until(select('clear-saved-password'));
  assert.equal(await evaluate(select('password') + '.value'), samplePassword);
  await evaluate(select('clear-saved-password') + '.click()');
  await until(select('confirm-action-dialog'));
  assert.ok(await evaluate(`Boolean(!${select('confirm-action-dialog')}.hasAttribute('data-remote-action-confirm') && ${select('confirm-action-dialog')}.querySelector('header button'))`),
    'Credential confirmation retains its original header and layout');
  assert.equal(await evaluate(secretCount), 3);
  for (const type of ['keyDown', 'keyUp']) {
    await cdp('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  }
  await until(select('confirm-action-dialog') + ' === null');
  assert.equal(await evaluate(select('password') + '.value'), samplePassword, 'Cancel keeps the password dialog and its draft');
  await evaluate(select('clear-saved-password') + '.click()');
  await until(select('confirm-action-submit'));
  await evaluate(select('confirm-action-submit') + '.click()');
  await until(secretCount + ' === 2');
  await openPeer(firstPeer);
  await until(select('password-confirm-connect'));
  assert.equal(await evaluate(select('password') + '.value'), '');
  await openPeer(secondPeer);
  await until("window.sent.some(event => event.type === 'connect')");
  assert.equal(await evaluate("window.sent.find(event => event.type === 'connect').password"), samplePassword);
  await openPeer(legacyPeer);
  await until(select('password-confirm-connect'));
  assert.equal(await evaluate(select('password') + '.value'), '');
  assert.equal(await evaluate("window.sent.some(event => event.type === 'connect')"), false);
  console.log('Remembered passwords: scoped per ID server, restored after unlock, and cleared independently. Unscoped legacy passwords require re-entry.');

  const gatewayStorageKey = 'rd_web_gateway_token_v1';
  const gatewayUrl = new URL(appUrl);
  gatewayUrl.searchParams.set('tokenTest', '1');
  const gatewaySettingsInput = select('settings-gateway-token');
  const editGatewayToken = select('settings-gateway-token-edit');
  const saveGatewayToken = select('settings-gateway-token-save');
  const webRtcMode = select('settings-webrtc-mode');
  async function openNetworkSettings() {
    await unlockScreen(evaluate, until);
    await until(select('mobile-open-settings'));
    await evaluate(select('mobile-open-settings') + '.click()');
    await until(select('settings-tab-network'));
    await evaluate(select('settings-tab-network') + '.click()');
    await until(webRtcMode);
  }
  const logoutGateway = select('settings-gateway-logout');
  await cdp('Page.navigate', { url: gatewayUrl.href });
  await openNetworkSettings();
  await until(`${editGatewayToken} && !${editGatewayToken}.closest('details')`);
  assert.equal(await evaluate(gatewaySettingsInput), null);
  await evaluate(editGatewayToken + '.click()');
  await until(gatewaySettingsInput);
  await evaluate(gatewaySettingsInput + '.focus()');
  await cdp('Input.insertText', { text: 'invalid-token' });
  await evaluate(saveGatewayToken + '.click()');
  await until(`${gatewaySettingsInput}?.form.querySelector('[role=alert]')`);
  assert.equal(await evaluate('window.authenticated()'), false);
  await evaluate(gatewaySettingsInput + '.select()');
  await cdp('Input.insertText', { text: 'test-gateway-token' });
  await evaluate(saveGatewayToken + '.click()');
  await until(logoutGateway);
  assert.equal(await evaluate(gatewaySettingsInput), null);
  assert.deepEqual(await evaluate('window.loginRequests'), ['invalid-token', 'test-gateway-token']);
  assert.equal(await evaluate(`localStorage.getItem('${gatewayStorageKey}')`), null);
  assert.ok(await evaluate(`![localStorage, sessionStorage].some(store => JSON.stringify(store).includes('test-gateway-token'))`));
  await cdp('Page.reload');
  await unlockScreen(evaluate, until);
  await evaluate(select('connect') + '.click()');
  await until(select('password-confirm-connect'));
  assert.equal(await evaluate(select('gateway-token')), null);
  await evaluate(select('password-confirm-connect') + '.click()');
  await until(`${select('stage')}.dataset.remoteActive === 'true'`);
  assert.deepEqual(await evaluate('window.loginRequests'), []);
  assert.equal(await evaluate("'token' in window.sent.find(event => event.type === 'connect')"), false);

  await cdp('Page.reload');
  await openNetworkSettings();
  await until(logoutGateway);
  assert.equal(await evaluate(gatewaySettingsInput), null);
  assert.equal(await evaluate(editGatewayToken), null);
  await evaluate(logoutGateway + '.click()');
  await until(select('settings-gateway-logout-cancel'));
  assert.equal(await evaluate('window.authenticated()'), true, 'Opening the gateway row does not sign out');
  await evaluate(select('settings-gateway-logout-cancel') + '.click()');
  await until('document.activeElement === ' + logoutGateway);
  assert.equal(await evaluate('window.authenticated()'), true);
  await evaluate(logoutGateway + '.click()');
  await until(select('settings-gateway-logout-confirm'));
  await evaluate(select('settings-gateway-logout-confirm') + '.click()');
  await until(editGatewayToken);
  assert.equal(await evaluate('window.authenticated()'), false);
  await cdp('Page.reload');
  await unlockScreen(evaluate, until);
  await evaluate(select('connect') + '.click()');
  await until(select('gateway-token'));
  assert.equal(await evaluate(select('gateway-token') + '.value'), '');
  console.log('Gateway session: login errors, session reuse without sending or saving the token, and logout verified.');

  const directPriorityUrl = new URL(appUrl);
  directPriorityUrl.searchParams.set('webRtcTest', '1');
  directPriorityUrl.searchParams.set('holdGateway', '1');
  async function submitWebRtcConnection() {
    await until(`window.openedConnections && ${select('connect')}`);
    await evaluate(select('connect') + '.click()');
    await until(select('password-confirm-connect'));
    await evaluate(select('password-confirm-connect') + '.click()');
  }
  async function beginWebRtcTest() {
    await cdp('Page.navigate', { url: directPriorityUrl.href });
    await unlockScreen(evaluate, until);
    await submitWebRtcConnection();
  }
  const fallbackTip = select('session-tip');
  const fallbackText = /^(?:WebRTC direct connection failed\. Trying the gateway…|WebRTC 直连失败，正在通过网关连接…)$/;
  await cdp('Page.navigate', { url: directPriorityUrl.href });
  await openNetworkSettings();
  async function chooseWebRtcMode(mode, label) {
    await evaluate(webRtcMode + '.click()');
    await until(list);
    await evaluate(`Array.from(${list}.querySelectorAll('[role="option"]'))
      .find(item => ${label}.test(item.textContent.trim())).click()`);
    await until(`JSON.parse(localStorage.getItem('rd_web_prefs')).webRtcMode === '${mode}'`);
  }
  const automatic = /^(Automatic|自动选择)$/;
  const turnOnly = /^(TURN only|仅使用 TURN)$/;
  const off = /^(Off|关闭)$/;
  assert.match(await evaluate(webRtcMode + '.textContent'), automatic);
  await chooseWebRtcMode('turn', turnOnly);
  const savedPreferenceUrl = new URL(directPriorityUrl);
  savedPreferenceUrl.searchParams.set('preservePrefs', '1');
  await cdp('Page.navigate', { url: savedPreferenceUrl.href });
  await openNetworkSettings();
  assert.match(await evaluate(webRtcMode + '.textContent'), turnOnly);
  await evaluate(select('mobile-settings-back') + '.click()');
  await evaluate(`(() => {
    const original = window.fetch;
    window.fetch = (input, options) => new URL(input, location.href).pathname === '/api/webrtc/ice'
      ? Promise.resolve(Response.json({ iceServers: [{ urls: 'turn:127.0.0.1:3478', username: 'test', credential: 'test' }] }))
      : original(input, options);
    RTCPeerConnection.prototype.createOffer = async function () {
      window.icePolicy = this.getConfiguration().iceTransportPolicy;
      throw new DOMException('Test negotiation error', 'OperationError');
    };
  })()`);
  await submitWebRtcConnection();
  await until("window.__rd?.state === 'error'");
  assert.equal(await evaluate('window.icePolicy'), 'relay');
  assert.deepEqual(await evaluate('window.openedConnections'), ['/ws/webrtc']);
  assert.equal(await evaluate(fallbackTip), null);

  await cdp('Page.navigate', { url: savedPreferenceUrl.href });
  await openNetworkSettings();
  await chooseWebRtcMode('off', off);
  await evaluate(select('mobile-settings-back') + '.click()');
  await submitWebRtcConnection();
  await until('window.finishGatewayConnect');
  assert.deepEqual(await evaluate('window.openedConnections'), ['/ws']);
  assert.equal(await evaluate(fallbackTip), null);

  await cdp('Page.navigate', { url: savedPreferenceUrl.href });
  await openNetworkSettings();
  assert.match(await evaluate(webRtcMode + '.textContent'), off);
  await chooseWebRtcMode('auto', automatic);
  await cdp('Page.reload');
  await openNetworkSettings();
  assert.match(await evaluate(webRtcMode + '.textContent'), automatic);
  console.log('WebRTC modes persist. Automatic is the default and Off opens the gateway immediately.');

  await beginWebRtcTest();
  await until('window.webRtcOffer');
  assert.deepEqual(await evaluate('window.openedConnections'), ['/ws/webrtc']);
  assert.equal(await evaluate("window.sent.some(event => event.type === 'connect')"), false);
  assert.equal(await evaluate(fallbackTip), null);
  await evaluate('window.rejectWebRtcOffer()');
  await until(fallbackTip);
  await until('window.finishGatewayConnect');
  assert.match(await evaluate(fallbackTip + '.textContent'), fallbackText);
  assert.equal(await css(fallbackTip, 'pointerEvents'), 'none');
  assert.equal(await evaluate(`${select('stage')}.dataset.remoteActive`), 'false');
  assert.deepEqual(await evaluate('window.openedConnections'), ['/ws/webrtc', '/ws']);
  assert.equal(await evaluate("window.sent.filter(event => event.type === 'connect').length"), 1);

  await evaluate(select('cancel-connect') + '.click()');
  await until(fallbackTip + ' === null');
  await evaluate('window.webRtcOffer = null; window.finishGatewayConnect = null');
  await submitWebRtcConnection();
  await until('window.webRtcOffer');
  assert.equal(await evaluate(fallbackTip), null);
  await evaluate('window.rejectWebRtcOffer()');
  await until(fallbackTip);
  await until('window.finishGatewayConnect');
  await evaluate('window.finishGatewayConnect()');
  await until(`${select('stage')}.dataset.remoteActive === 'true'`);
  assert.match(await evaluate(fallbackTip + '.textContent'), fallbackText);
  await until(fallbackTip + ' === null');
  assert.equal(await evaluate(`${select('stage')}.dataset.remoteActive`), 'true');

  await openDesktopToolbar();
  await evaluate(select('toolbar-disconnect') + '.click()');
  await until(select('confirm-action-submit'));
  await evaluate(select('confirm-action-submit') + '.click()');
  await until("window.__rd?.state === 'idle'");
  await evaluate('window.openedConnections = []; window.finishGatewayConnect = null');
  await submitWebRtcConnection();
  await until('window.finishGatewayConnect');
  assert.deepEqual(await evaluate('window.openedConnections'), ['/ws'], 'A manual reconnect reuses the successful gateway fallback');
  assert.equal(await evaluate(fallbackTip), null);

  await beginWebRtcTest();
  await until('window.webRtcOffer');
  await evaluate(select('cancel-connect') + '.click()');
  await evaluate('window.rejectWebRtcOffer()');
  await delay(50);
  assert.equal(await evaluate(fallbackTip), null);
  assert.deepEqual(await evaluate('window.openedConnections'), ['/ws/webrtc']);

  for (const reason of [
    'The gateway access token is missing or incorrect.', 'Too many failed attempts. Try again shortly.',
    'ID does not exist', 'remote desktop is offline', 'key mismatch', 'key overuse',
    'That target address is not allowed.', 'That target port is not allowed.',
    'WebRTC peer signature verification failed',
  ]) {
    await beginWebRtcTest();
    await until('window.webRtcOffer');
    await evaluate(`window.rejectWebRtcOffer(${JSON.stringify(reason)})`);
    await until("window.__rd?.state === 'error'");
    assert.deepEqual(await evaluate('window.openedConnections'), ['/ws/webrtc']);
    assert.equal(await evaluate(fallbackTip), null);
    assert.equal(await evaluate("window.sent.filter(event => event.type === 'connect').length"), 0);
    await evaluate(select('error-info-toggle') + '.click()');
    await until(select('error-technical-details'));
    const details = await evaluate(select('error-technical-details') + '.textContent');
    assert.ok(details.includes(reason), reason);
    if (reason.includes('gateway access token')) {
      // A plain signaling refusal cannot invalidate gateway credentials.
      assert.match(details, /HOST_REFUSED · signaling/);
      assert.match(await evaluate(select('error-title') + '.textContent'), /Connection Rejected|远程设备拒绝连接/);
    }
  }
  for (const failure of [
    { code: 'GATEWAY_TOKEN_INVALID', stage: 'admission', detail: 'different server wording', title: /Invalid Gateway Token|网关令牌无效/ },
    { code: 'RATE_LIMITED', stage: 'admission', detail: 'WebRTC connection timed out', title: /Too Many Attempts|尝试次数过多/ },
    { code: 'TARGET_PORT_BLOCKED', stage: 'transport', detail: 'Wrong password', title: /Target Blocked by Gateway|目标被网关策略拦截/ },
  ]) {
    await beginWebRtcTest();
    await until('window.webRtcOffer');
    await evaluate(`window.rejectWebRtcOffer(${JSON.stringify(failure)})`);
    await until("window.__rd?.state === 'error'");
    assert.deepEqual(await evaluate('window.openedConnections'), ['/ws/webrtc']);
    assert.equal(await evaluate(fallbackTip), null);
    assert.match(await evaluate(select('error-title') + '.textContent'), failure.title);
  }
  console.log('WebRTC terminal failures: authentication, backoff, offline/unknown IDs, key and target policies never open a second gateway connection.');

  directPriorityUrl.searchParams.delete('holdGateway');
  directPriorityUrl.searchParams.set('noWebRtcCapability', '1');
  await beginWebRtcTest();
  await until(`${select('stage')}.dataset.remoteActive === 'true'`);
  assert.deepEqual(await evaluate('window.openedConnections'), ['/ws']);
  assert.equal(await evaluate(fallbackTip), null);
  const attempts = "window.sent.filter(e => e.type === 'connect')";
  for (const [i, failure] of [
    'window.sessionSocket.close()',
    `window.sessionSocket.onmessage({ data: JSON.stringify({ type:'status', state:'error',
      code:'SESSION_INTERRUPTED', stage:'transport', detail:'session interrupted' }) })`,
    'window.sessionSocket.close()',
  ].entries()) {
    await evaluate(failure);
    await until(select('auto-reconnect-now'));
    await evaluate(select('auto-reconnect-now') + '.click()');
    await until(`${attempts}.length === ${i + 2} && ${select('stage')}.dataset.remoteActive === 'true'`);
  }
  assert.deepEqual(await evaluate(`${attempts}.map(e => [e.preferRelay ?? false, e.forceRelay])`),
    [[false, false], [false, false], [true, false], [false, false]],
    'Two rapid losses request a relay on one existing retry without forcing it or reusing the hint');
  assert.deepEqual(await evaluate('window.openedConnections'), ['/ws', '/ws', '/ws', '/ws']);
  directPriorityUrl.searchParams.delete('noWebRtcCapability');
  directPriorityUrl.searchParams.set('forceRelay', '1');
  await beginWebRtcTest();
  await until(`${select('stage')}.dataset.remoteActive === 'true'`);
  assert.deepEqual(await evaluate('window.openedConnections'), ['/ws']);
  assert.equal(await evaluate("window.sent.find(event => event.type === 'connect').forceRelay"), true);
  assert.equal(await evaluate(fallbackTip), null);
  console.log('WebRTC fallback: show a short toast, clear it automatically or on cancellation, and skip it for forced relay.');

  async function chooseQuality(testId, index) {
    await evaluate(select(testId) + '.click()');
    await until(list);
    await evaluate(`${list}.children[${index}].click()`);
  }
  async function changeRange(testId, value) {
    await evaluate(`(() => {
      const input = ${select(testId)};
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '${value}');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  }
  await evaluate(`localStorage.setItem('rd_web_display_prefs', JSON.stringify({
    qualityPreset: 'custom', customBitrate: 75, customFps: 25,
  }))`);
  await cdp('Page.navigate', { url: appUrl });
  await openNetworkSettings();
  await evaluate(select('settings-tab-display') + '.click()');
  await until(select('settings-custom-bitrate'));
  assert.equal(await evaluate(select('settings-custom-bitrate') + '.value'), '76');
  assert.equal(await evaluate(select('settings-custom-fps')), null);
  assert.match(await evaluate(select('settings-custom-quality-controls') + '.textContent'), /Mbps/);
  await changeRange('settings-custom-bitrate', 100);
  await chooseQuality('settings-quality', 0);
  assert.equal(await evaluate(select('settings-custom-bitrate')), null);
  await chooseQuality('settings-quality', 3);
  assert.equal(await evaluate(select('settings-custom-bitrate') + '.value'), '100');
  await evaluate(select('mobile-settings-back') + '.click()');
  await submitWebRtcConnection();
  await until(`${select('stage')}.dataset.remoteActive === 'true'`);
  let qualityConnect = await evaluate("window.sent.find(event => event.type === 'connect')");
  assert.deepEqual([qualityConnect.quality, qualityConnect.customQuality, qualityConnect.fps], ['custom', 100, 25]);
  await openDesktopToolbar();
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(select('menu-tab-display'));
  await evaluate(select('menu-tab-display') + '.click()');
  await until(select('session-custom-quality'));
  await checkHelpTip('session-quality-help');
  const beforeRatio = await evaluate('window.sent.length');
  const qualityEvents = () => evaluate(`window.sent.slice(${beforeRatio})
    .filter(event => event.type === 'quality' || event.type === 'refresh')
    .map(event => event.customQuality ?? event.quality ?? event.type)`);
  await changeRange('session-custom-quality', 60);
  await changeRange('session-custom-quality', 200);
  await until("window.sent.filter(event => event.type === 'quality').at(-1)?.customQuality === 200");
  assert.deepEqual(await qualityEvents(), [60, 200], 'Dragging sends quality updates without refreshing');
  await evaluate(select('session-custom-quality') + ".dispatchEvent(new Event('change', { bubbles: true }))");
  assert.deepEqual(await qualityEvents(), [60, 200, 'refresh'], 'Commit refreshes once after the final value');
  await chooseQuality('quality-select', 0);
  assert.deepEqual(await qualityEvents(), [60, 200, 'refresh', 'low', 'refresh']);
  assert.equal(await evaluate(select('session-custom-quality')), null);
  assert.equal(await evaluate(sessionTip), null, 'Quality changes need no toast');
  assert.match(await evaluate(select('fps-select') + '.textContent'), /25 FPS/);
  async function connectPreserved(peerId) {
    const url = new URL(appUrl);
    url.searchParams.set('platform', 'Windows');
    url.searchParams.set('preserveVault', '1');
    url.searchParams.set('preservePrefs', '1');
    url.searchParams.set('nav', String(++navigation));
    await cdp('Page.navigate', { url: url.href });
    await until('location.href === ' + JSON.stringify(url.href) + ' && window.sent && ' + select('screen-lock-password'));
    await unlockScreen(evaluate, until);
    if (peerId) {
      await evaluate(`(() => {
        const input = ${select('peer-id')};
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(peerId)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
    }
    await evaluate(select('connect') + '.click()');
    await until(select('password-confirm-connect'));
    await evaluate(select('password-confirm-connect') + '.click()');
  }
  await chooseQuality('quality-select', 3);
  assert.equal(await evaluate(select('session-custom-quality') + '.value'), '200');
  const vaultBeforeFps = await evaluate("localStorage.getItem('rd_web_vault_v1')");
  const refreshesBeforeFps = await evaluate("window.sent.filter(event => event.type === 'refresh').length");
  await chooseQuality('fps-select', 0);
  assert.equal(await evaluate("window.sent.filter(event => event.type === 'refresh').length"), refreshesBeforeFps);
  await until(`localStorage.getItem('rd_web_vault_v1') !== ${JSON.stringify(vaultBeforeFps)}`);
  assert.deepEqual(
    await evaluate("(() => { const p = JSON.parse(localStorage.getItem('rd_web_display_prefs')); return [p.qualityPreset, p.customBitrate, p.targetFps]; })()"),
    ['custom', 100, 25],
    'Active-session display edits must not overwrite global defaults',
  );
  await connectPreserved('765432109');
  await until(`${select('stage')}.dataset.remoteActive === 'true'`);
  qualityConnect = await evaluate("window.sent.find(event => event.type === 'connect')");
  assert.deepEqual([qualityConnect.quality, qualityConnect.customQuality, qualityConnect.fps], ['custom', 100, 25],
    'An unconfigured device must inherit untouched global defaults');
  await connectPreserved('123456789');
  await until(`${select('stage')}.dataset.remoteActive === 'true'`);
  qualityConnect = await evaluate("window.sent.find(event => event.type === 'connect')");
  assert.deepEqual([qualityConnect.quality, qualityConnect.customQuality, qualityConnect.fps], ['custom', 200, 15]);

  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 740, deviceScaleFactor: 1, mobile: true });
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await setSystemTheme('light');
  await connectPreserved('123456789');
  await until(select('mobile-dock-expand'));
  assert.deepEqual(await evaluate('window.splashBorder'),
    ['rgb(29, 142, 245)', ...Array(3).fill('rgba(29, 142, 245, 0.2)')],
    'the light startup keeps its existing blue track');
  await setSystemTheme('dark');
  await tapElement(select('mobile-dock-expand'));
  await tapElement(select('dock-display'));
  await until(select('session-custom-quality'));
  assert.equal(await evaluate(select('session-custom-quality') + '.value'), '200');
  const mouseBeforeQuality = await evaluate("window.sent.filter(event => event.type === 'mouse').length");
  await changeRange('session-custom-quality', 100);
  await chooseQuality('quality-select', 1);
  assert.match(await evaluate(select('fps-select') + '.textContent'), /15 FPS/);
  await chooseQuality('quality-select', 3);
  assert.equal(await evaluate(select('session-custom-quality') + '.value'), '100');
  assert.equal(await evaluate("window.sent.filter(event => event.type === 'mouse').length"), mouseBeforeQuality);
  assert.deepEqual(await evaluate(`(() => {
    const message = window.sent.filter(event => event.type === 'quality').at(-1);
    return [message.quality, message.customQuality, message.fps];
  })()`), ['custom', 100, 15]);
  // Per-device touchMode isolation: toggling during a session must not mutate rd_web_prefs.
  await tapElement(select('dock-display'));
  await until(select('dock-input-mode'));
  assert.equal(await evaluate('window.__rd.touchMode'), true);
  const vaultBeforeTouch = await evaluate("localStorage.getItem('rd_web_vault_v1')");
  await tapElement(select('dock-input-mode'));
  await until(`window.__rd.touchMode === false && localStorage.getItem('rd_web_vault_v1') !== ${JSON.stringify(vaultBeforeTouch)}`);
  assert.equal(await evaluate("JSON.parse(localStorage.getItem('rd_web_prefs') || '{}').touchMode"), undefined);
  await connectPreserved('765432109');
  await until(`${select('stage')}.dataset.remoteActive === 'true'`);
  assert.equal(await evaluate('window.__rd.touchMode'), true, 'Unconfigured device uses mobile default touchMode');
  await connectPreserved('123456789');
  await until(`${select('stage')}.dataset.remoteActive === 'true'`);
  assert.equal(await evaluate('window.__rd.touchMode'), false, 'Device restores its saved mouse mode');

  async function assertRestoredCenter() {
    const rect = await canvasRect();
    const { width, height } = await evaluate('window.__rdView');
    assert.ok(Math.abs(rect.left + rect.width / 2 - width / 2) < 1 &&
      Math.abs(rect.top + rect.height / 2 - height / 2) < 1,
      `Restored desktop should be centered in ${width}×${height}: ${JSON.stringify(rect)}`);
  }

  // Zoom-out (< 1) persistence and reset-within-400ms timer cancellation on desktop.
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await connectPreserved('123456789');
  await until(`${select('stage')}.dataset.remoteActive === 'true' && window.__rdView?.width === 1920 && Math.abs(window.__rdView.scale - 1.5) < 0.02`);
  const vaultBeforeZoomOut = await evaluate("localStorage.getItem('rd_web_vault_v1')");
  for (let i = 0; i < 2; i++) {
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 960, y: 540, deltaX: 0, deltaY: 120, modifiers: 1 });
  }
  await until('window.__rdView.scale < 1.4 && window.__rdView.scale > 1.0');
  const zoomedOutScale = await evaluate('window.__rdView.scale');
  await until(`localStorage.getItem('rd_web_vault_v1') !== ${JSON.stringify(vaultBeforeZoomOut)}`);
  await connectPreserved('123456789');
  await until(`${select('stage')}.dataset.remoteActive === 'true' && window.__rdView?.width === 1920`);
  await until(`Math.abs(window.__rdView.scale - ${zoomedOutScale}) < 0.03`);
  await assertRestoredCenter();
  const vaultBeforeReset = await evaluate("localStorage.getItem('rd_web_vault_v1')");
  await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 960, y: 540, deltaX: 0, deltaY: -240, modifiers: 1 });
  await until(`window.__rdView.scale > ${zoomedOutScale + 0.1}`);
  await openDesktopToolbar();
  await clickButton(select('toolbar-zoom-reset'));
  await until('Math.abs(window.__rdView.scale - 1.5) < 0.02');
  await delay(550);
  assert.ok(await evaluate('Math.abs(window.__rdView.scale - 1.5) < 0.02'), 'Stale zoom timer must not overwrite reset');
  await until(`localStorage.getItem('rd_web_vault_v1') !== ${JSON.stringify(vaultBeforeReset)}`);
  await connectPreserved('123456789');
  await until(`${select('stage')}.dataset.remoteActive === 'true' && window.__rdView?.width === 1920`);
  assert.ok(await evaluate('Math.abs(window.__rdView.scale - 1.5) < 0.02'), 'Reset zoom must persist across reconnect');
  console.log('Quality & per-device isolation: quality/touchMode stay scoped per device, zoom < 1 restores, and reset cancels pending zoom timers.');

  // Switching to original (1:1) on a non-1x viewport persists { viewStyle: 'original', zoom: 1 }.
  const vaultBeforeOriginal = await evaluate("localStorage.getItem('rd_web_vault_v1')");
  await openDesktopToolbar();
  await clickButton(select('toolbar-view-toggle'));
  await until('Math.abs(window.__rdView.scale - 1) < 0.02');
  await until(`localStorage.getItem('rd_web_vault_v1') !== ${JSON.stringify(vaultBeforeOriginal)}`);
  await connectPreserved('123456789');
  await until(`${select('stage')}.dataset.remoteActive === 'true' && window.__rdView?.width === 1920`);
  await until('Math.abs(window.__rdView.scale - 1) < 0.02');
  await assertRestoredCenter();

  // Global Settings edits and Reset defaults while live leave device overrides untouched.
  const qualityCountBeforeSettings = await evaluate("window.sent.filter(event => event.type === 'quality').length");
  await openDesktopToolbar();
  await evaluate(select('toolbar-open-menu') + '.click()');
  await until(select('menu-connections'));
  await evaluate(select('menu-connections') + '.click()');
  await until(select('mobile-open-settings'));
  await evaluate(select('mobile-open-settings') + '.click()');
  await until(select('settings-tab-display'));
  await evaluate(select('settings-tab-display') + '.click()');
  await until(select('settings-custom-bitrate'));
  await changeRange('settings-custom-bitrate', 80);
  await until("JSON.parse(localStorage.getItem('rd_web_display_prefs')).customBitrate === 80");
  assert.equal(await evaluate("window.sent.filter(event => event.type === 'quality').length"), qualityCountBeforeSettings,
    'Editing global customBitrate while live must not send quality updates to an overridden device');
  await evaluate(select('settings-tab-general') + '.click()');
  await until(select('settings-reset-prefs'));
  await evaluate(`(() => {
    const button = ${select('settings-reset-prefs')};
    const group = button.closest('details');
    if (group && !group.open) group.querySelector('summary').click();
    button.click();
  })()`);
  await until(select('confirm-action-submit'));
  await evaluate(select('confirm-action-submit') + '.click()');
  await until("JSON.parse(localStorage.getItem('rd_web_display_prefs')).qualityPreset === 'balanced'");
  assert.deepEqual(
    await evaluate("(() => { const p = JSON.parse(localStorage.getItem('rd_web_display_prefs')); return [p.qualityPreset, p.customBitrate, p.targetFps, p.viewStyle]; })()"),
    ['balanced', 50, 60, 'fit'],
  );
  assert.equal(await evaluate("JSON.parse(localStorage.getItem('rd_web_prefs')).touchMode"), false);
  assert.equal(await evaluate("window.sent.filter(event => event.type === 'quality').length"), qualityCountBeforeSettings,
    'Reset defaults while live must not disturb an overridden device');
  await connectPreserved('123456789');
  await until(`${select('stage')}.dataset.remoteActive === 'true' && window.__rdView?.width === 1920`);
  qualityConnect = await evaluate("window.sent.find(event => event.type === 'connect')");
  assert.deepEqual([qualityConnect.quality, qualityConnect.customQuality, qualityConnect.fps], ['custom', 100, 15],
    'Device quality overrides must survive global Reset defaults');
  assert.ok(await evaluate('Math.abs(window.__rdView.scale - 1) < 0.02'),
    'Device original viewStyle override must survive global Reset defaults');

  // Mobile orientation flip cancels a pending 400ms zoom timer and soft-keyboard pinches do not persist.
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 740, deviceScaleFactor: 1, mobile: true,
    screenOrientation: { type: 'portraitPrimary', angle: 0 },
  });
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await setSystemTheme('light');
  await connectPreserved('123456789');
  await until(`${select('stage')}.dataset.remoteActive === 'true' && window.__rdView?.width === 390`);
  assert.equal(await evaluate('window.__rd.touchMode'), false, 'Device touchMode override must survive global Reset defaults');
  await assertRestoredCenter();
  // Reset the view from the mobile display menu without an extra notification.
  const vaultBeforeMobileFit = await evaluate("localStorage.getItem('rd_web_vault_v1')");
  await until(select('mobile-dock-expand'));
  await tapElement(select('mobile-dock-expand'));
  await until(select('dock-display'));
  await tapElement(select('dock-display'));
  await until(select('mobile-fit-screen'));
  await tapElement(select('mobile-fit-screen'));
  await until('Math.abs(window.__rdView.scale - (390 / 1280)) < 0.02');
  assert.equal(await evaluate(sessionTip), null, 'The fitted picture is sufficient feedback');
  await until(`localStorage.getItem('rd_web_vault_v1') !== ${JSON.stringify(vaultBeforeMobileFit)}`);
  // Pinch to zoom in, then rotate to landscape within 400ms to cancel the pending zoom timer.
  await touch('touchStart', [{ id: 1, x: 140, y: 370 }, { id: 2, x: 250, y: 370 }]);
  await touch('touchMove', [{ id: 1, x: 80, y: 370 }, { id: 2, x: 310, y: 370 }]);
  await touch('touchEnd', []);
  await until('window.__rdView.scale > (390 / 1280) * 1.3');
  const vaultBeforeRotate = await evaluate("localStorage.getItem('rd_web_vault_v1')");
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 740, height: 390, deviceScaleFactor: 1, mobile: true,
    screenOrientation: { type: 'landscapePrimary', angle: 90 },
  });
  await until('window.__rdView.width === 740 && Math.abs(window.__rdView.scale - Math.min(740 / 1280, 390 / 720)) < 0.02');
  await delay(550);
  assert.equal(await evaluate("localStorage.getItem('rd_web_vault_v1')"), vaultBeforeRotate,
    'Orientation flip within 400ms must cancel the pending zoom persistence timer');
  // Switch back to portrait, open the virtual soft keyboard, pinch, and verify zoom is not persisted.
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 740, deviceScaleFactor: 1, mobile: true,
    screenOrientation: { type: 'portraitPrimary', angle: 0 },
  });
  await until('window.__rdView.width === 390 && Math.abs(window.__rdView.scale - (390 / 1280)) < 0.02');
  await tapElement(select('mobile-dock-expand'));
  await until(select('dock-keyboard'));
  await tapElement(select('dock-keyboard'));
  await until(select('soft-keyboard-switch'));
  await tapElement(select('soft-keyboard-switch'));
  await until(`${select('virtual-keyboard')} && window.__rdView.height < 740`);
  const scaleBeforeKbPinch = await evaluate('window.__rdView.scale');
  const vaultBeforeKbPinch = await evaluate("localStorage.getItem('rd_web_vault_v1')");
  await touch('touchStart', [{ id: 1, x: 140, y: 150 }, { id: 2, x: 250, y: 150 }]);
  await touch('touchMove', [{ id: 1, x: 90, y: 150 }, { id: 2, x: 300, y: 150 }]);
  await touch('touchEnd', []);
  await until(`window.__rdView.scale > ${scaleBeforeKbPinch * 1.2}`);
  await delay(550);
  assert.equal(await evaluate("localStorage.getItem('rd_web_vault_v1')"), vaultBeforeKbPinch,
    'Pinching while the soft keyboard is active must not overwrite saved device zoom');
  console.log('Per-device deep checks: original 1:1 restore, live global Reset defaults isolation, orientation timer cancel, and soft-keyboard pinch suppression.');

  await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  for (const failure of ['close', 'error']) {
    await connect();
    await until("window.__rd?.state === 'live'");
    await evaluate(`window.sessionSocket.${failure === 'close' ? 'close()' : 'onerror?.(new Event("error"))'}`);
    await until(select('auto-reconnect-now'));
    assert.equal(await evaluate(`${select('stage-reconnect-banner')}.dataset.hasFrame`), 'true');
    for (const id of ['auto-reconnect-now', 'auto-reconnect-cancel']) {
      assert.equal(await css(select(id), 'backgroundColor'), 'rgba(0, 0, 0, 0)');
      assert.equal(await css(select(id), 'borderTopWidth'), '0px');
    }
    assert.match(await evaluate(select('auto-reconnect-status') + '.textContent'), /2s|2 秒/);
    assert.match(await evaluate(select('auto-reconnect-status') + '.querySelector("strong").textContent'),
      /连接中断|Connection interrupted/);
    assert.equal(await css(select('stage-reconnect-banner') + '.querySelector(".stage-reconnect-card")', 'borderRadius'), '12px');
    assert.equal(await evaluate(select('error-banner')), null);
    const sentBeforeRetry = await evaluate("window.sent.filter(event => event.type === 'connect').length");
    await delay(200);
    assert.equal(await evaluate("window.sent.filter(event => event.type === 'connect').length"), sentBeforeRetry);
    await evaluate(select('auto-reconnect-now') + '.click()');
    await until("window.__rd?.state === 'live'");
    assert.equal(await evaluate(select('password-confirm-connect')), null);
    assert.equal(await evaluate("window.sent.filter(event => event.type === 'connect').length"), sentBeforeRetry + 1);
    await until(select('stage-reconnect-banner') + ' === null');
    assert.equal(await evaluate(select('error-banner')), null);
  }
  await connect();
  await until("window.__rd?.state === 'live'");
  const reconnectRequests = "window.sent.filter(event => event.type === 'connect').map(event => event.peerId)";
  const initialRequests = await evaluate(reconnectRequests);
  await evaluate('window.sessionSocket.close()');
  await until(select('auto-reconnect-status'));
  assert.match(await evaluate(select('auto-reconnect-status') + '.textContent'), /2s|2 秒/);
  await evaluate("window.dispatchEvent(new Event('online'))");
  await until("window.__rd?.state === 'live' && " + reconnectRequests + '.length === 2');
  assert.deepEqual(await evaluate(reconnectRequests), [...initialRequests, initialRequests[0]]);
  assert.equal(await evaluate(select('password-confirm-connect')), null);
  await evaluate('window.sessionSocket.close()');
  await until(select('auto-reconnect-cancel'));
  await evaluate(select('auto-reconnect-cancel') + '.click()');
  await until(select('auto-reconnect-status') + ' === null');
  await evaluate("window.dispatchEvent(new Event('online'))");
  await delay(2200);
  assert.equal((await evaluate(reconnectRequests)).length, 2, 'cancel must block online and timer retries');
  console.log('Automatic reconnection: online resumes the same device without prompting; cancel prevents further attempts.');

  await connect();
  await until("window.__rd?.state === 'live'");
  await evaluate(`
    window.nextConnectFailure = { type: 'status', state: 'error', stage: 'rendezvous', code: 'PEER_OFFLINE', detail: 'remote desktop is offline' };
    window.sessionSocket.onmessage({ data: JSON.stringify({
      type: 'status', state: 'error', stage: 'session', code: 'CONNECTION_CLOSED', detail: 'host closed the connection',
    }) });
    window.sessionSocket.close();
  `);
  await until(select('auto-reconnect-status'));
  assert.match(await evaluate(select('auto-reconnect-status') + '.textContent'), /2s|2 秒/);
  await evaluate("window.dispatchEvent(new Event('online'))");
  await until(`/4s|4 秒/.test(${select('auto-reconnect-status')}?.textContent ?? '')`);
  assert.deepEqual(await evaluate(reconnectRequests), [initialRequests[0], initialRequests[0]]);
  await evaluate(`
    window.nextConnectFailure = { type: 'status', state: 'error', stage: 'signaling', code: 'GATEWAY_UNAVAILABLE', detail: 'Could not fetch ICE configuration.' };
    window.dispatchEvent(new Event('online'));
  `);
  await until(`/8s|8 秒/.test(${select('auto-reconnect-status')}?.textContent ?? '')`);
  assert.deepEqual(await evaluate(reconnectRequests), Array(3).fill(initialRequests[0]));
  await evaluate("window.dispatchEvent(new Event('online'))");
  await until("window.__rd?.state === 'live' && " + reconnectRequests + '.length === 4');
  assert.deepEqual(await evaluate(reconnectRequests), Array(4).fill(initialRequests[0]));
  assert.equal(await evaluate(select('password-confirm-connect')), null);
  console.log('Host disconnect starts one retry and retains backoff across temporary offline and ICE failures.');

  await connect();
  await until("window.__rd?.state === 'live'");
  await evaluate(`window.sessionSocket.onmessage?.({ data: JSON.stringify({ type: 'status', state: 'error', detail: 'Wrong Password' }) }); window.sessionSocket.close()`);
  await until(select('error-title'));
  assert.match(await evaluate(select('error-title') + '.textContent'), /Connection Rejected|远程设备拒绝连接/);
  assert.equal(await evaluate(select('error-action-password')), null);
  assert.equal(await evaluate(select('password-confirm-connect')), null);
  assert.equal(await evaluate(select('auto-reconnect-status')), null);

  await connect();
  await until("window.__rd?.state === 'live'");
  await evaluate(`
    window.nextConnectFailure = { type: 'status', state: 'error', stage: 'login', code: 'PASSWORD_INVALID', detail: 'Wrong Password' };
    window.sessionSocket.close();
  `);
  await until(select('auto-reconnect-now'));
  await evaluate(select('auto-reconnect-now') + '.click()');
  await until(select('error-action-password'));
  assert.match(await evaluate(select('error-title') + '.textContent'), /Incorrect Password|密码错误/);
  assert.equal(await evaluate(select('auto-reconnect-status')), null);
  console.log('Only a rejected login prompts for a password, even when a live session closes with the same message.');

  await connect();
  await until("window.__rd?.state === 'live'");
  // Desktop mouse click on the remote canvas must keep focus on the hidden IME capture input
  // instead of letting the follow-up mousedown default action blur it back to document.body.
  await evaluate(`document.activeElement?.blur?.()`);
  const canvasCenter = await evaluate(`(() => {
    const r = document.querySelector('[data-testid="canvas"]').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: canvasCenter.x, y: canvasCenter.y, button: 'left', clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: canvasCenter.x, y: canvasCenter.y, button: 'left', clickCount: 1 });
  assert.equal(
    await evaluate(`document.activeElement?.dataset?.testid ?? null`),
    'capture',
    'Desktop canvas click must retain focus on the hidden IME capture input',
  );
  const orderedInput = await evaluate(`(() => {
    const start = window.sent.length;
    const canvas = ${select('canvas')};
    const r = canvas.getBoundingClientRect();
    window.sessionSocket.bufferedAmount = 1024 * 1024;
    canvas.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, pointerType: 'mouse', clientX: r.left + r.width / 3, clientY: r.top + r.height / 2,
    }));
    for (const type of ['keydown', 'keyup']) {
      document.activeElement.dispatchEvent(new KeyboardEvent(type, { key: 'Control', code: 'ControlLeft', bubbles: true }));
    }
    window.sessionSocket.bufferedAmount = 0;
    return window.sent.slice(start).filter(m => m.type === 'mouse' || m.type === 'key').map(m => m.action);
  })()`);
  assert.deepEqual(orderedInput, ['move', 'down', 'up'], 'a same-frame move precedes keyboard input under pressure');
  await evaluate(`(() => {
    const el = document.activeElement;
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft', shiftKey: true, bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', code: 'ShiftLeft', bubbles: true }));
    el.value = '你好';
    el.dispatchEvent(new CompositionEvent('compositionend', { data: '你好', bubbles: true }));
  })()`);
  assert.deepEqual(
    await evaluate(`window.sent.filter(event => event.type === 'text').at(-1)`),
    { type: 'text', text: '你好' },
    'Desktop IME composition after clicking the remote canvas must send committed CJK text',
  );
  await evaluate(`(() => {
    const el = document.activeElement;
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.value = 'é';
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'é' }));
  })()`);
  assert.deepEqual(
    await evaluate(`window.sent.filter(event => event.type === 'text').at(-1)`),
    { type: 'text', text: 'é' },
    'Text outside a composition must still be sent when an earlier compositionend was lost',
  );
  assert.match(
    await evaluate(`document.querySelector('[data-testid="capture"]').style.transform`),
    /translate3d\(\d+px, \d+px, 0px\)|translate3d\(\d+px, \d+px, 0\)/,
    'Desktop canvas click must anchor the hidden IME capture input near the pointer',
  );
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: canvasCenter.x, y: canvasCenter.y, button: 'middle', clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: canvasCenter.x, y: canvasCenter.y, button: 'middle', clickCount: 1 });
  assert.equal(
    await evaluate(`window.sent.filter(event => event.type === 'mouse' && event.action === 'down').at(-1)?.button`),
    'middle',
    'Desktop middle click must forward middle mouse events to the remote host',
  );
  const mouseDownsBefore = await evaluate(`window.sent.filter(event => event.type === 'mouse' && event.action === 'down').length`);
  for (const button of ['back', 'forward']) {
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: canvasCenter.x, y: canvasCenter.y, button, clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: canvasCenter.x, y: canvasCenter.y, button, clickCount: 1 });
  }
  assert.equal(
    await evaluate(`window.sent.filter(event => event.type === 'mouse' && event.action === 'down').length`),
    mouseDownsBefore,
    'Browser Back/Forward side buttons must not become phantom left clicks on the remote host',
  );
  const wheelBefore = await evaluate(`window.sent.filter(event => event.type === 'mouse' && event.action === 'wheel').length`);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: canvasCenter.x, y: canvasCenter.y, deltaX: 0, deltaY: -120, modifiers: 2 });
  assert.equal(
    await evaluate(`window.sent.filter(event => event.type === 'mouse' && event.action === 'wheel').length`),
    wheelBefore + 1,
    'Desktop Ctrl+wheel must forward wheel events to the remote host instead of zooming the local canvas',
  );
  const letterbox = { x: canvasCenter.x, y: Math.round((await canvasRect()).bottom + 12) };
  assert.ok(await evaluate(`document.elementFromPoint(${letterbox.x}, ${letterbox.y}) === ${stage}`));
  const beforeLetterbox = (await sent()).length;
  await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', ...letterbox, deltaX: 0, deltaY: 120 });
  assert.deepEqual(await mouseActions(beforeLetterbox), [], 'The letterbox cannot scroll the last remote target');
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...canvasCenter, button: 'left', buttons: 1, clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...letterbox, button: 'left', buttons: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...letterbox, button: 'left', clickCount: 1 });
  const desktopDrag = await mouseActions(beforeLetterbox);
  assert.deepEqual(desktopDrag.filter(e => e.button).map(e => [e.action, e.button]), leftButtonPair);
  assert.equal(desktopDrag.at(-1).y, await evaluate(canvas + '.height - 1'), 'A captured drag still releases at the edge');
  const beforeMultiButton = (await sent()).length;
  await evaluate(`(() => {
    const target = ${canvas};
    const init = { pointerType: 'mouse', pointerId: 558, bubbles: true, cancelable: true,
      clientX: ${canvasCenter.x}, clientY: ${canvasCenter.y}, button: 0 };
    target.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons: 1 }));
    target.dispatchEvent(new PointerEvent('pointermove', { ...init, buttons: 2 }));
    target.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons: 1 }));
    document.body.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
    target.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons: 1 }));
    const pen = { ...init, pointerType: 'pen', pointerId: 559 };
    target.dispatchEvent(new PointerEvent('pointerdown', { ...pen, buttons: 1 }));
    target.dispatchEvent(new PointerEvent('pointerup', { ...pen, buttons: 0 }));
    const overlay = document.createElement('button');
    ${stage}.append(overlay);
    overlay.onpointerup = event => event.stopPropagation();
    overlay.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
    overlay.remove();
  })()`);
  assert.deepEqual((await mouseActions(beforeMultiButton)).filter(e => e.button).map(e => [e.action, e.button]),
    [...leftButtonPair, ...leftButtonPair, ...leftButtonPair],
    'Failed capture must ignore another pointer and release on missing buttons, outside the stage or over an overlay');
  const altDownsBefore = await evaluate(`window.sent.filter(event => event.type === 'mouse' && event.action === 'down').length`);
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: canvasCenter.x, y: canvasCenter.y, button: 'left', clickCount: 1, modifiers: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: canvasCenter.x, y: canvasCenter.y, button: 'left', clickCount: 1, modifiers: 1 });
  assert.equal(
    await evaluate(`window.sent.filter(event => event.type === 'mouse' && event.action === 'down').length`),
    altDownsBefore + 1,
    'Alt+click on a fitted picture has nothing to pan and must reach the remote host',
  );
  const beforeDesktopDraft = await evaluate(viewInputs + '.length');
  await cdp('Input.imeSetComposition', { text: 'xuan', selectionStart: 4, selectionEnd: 4 });
  await click(canvasCenter.x + 80, canvasCenter.y);
  await tipMatches(/选词|current word/i);
  for (let i = 0; i < 2; i++) {
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', ...canvasCenter, modifiers: 1, deltaX: 0, deltaY: -120 });
  }
  await until(`${canvas}.getBoundingClientRect().top < 0`);
  const zoomedDesktop = await canvasRect();
  const altDrag = { ...canvasCenter, button: 'left', modifiers: 1, clickCount: 1 };
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...altDrag, buttons: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...altDrag, buttons: 1, x: canvasCenter.x + 40 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...altDrag, x: canvasCenter.x + 40 });
  await until(`${canvas}.getBoundingClientRect().left > ${zoomedDesktop.left + 30}`);
  assert.equal(await evaluate('document.activeElement === ' + select('capture')), true);
  assert.deepEqual(await evaluate(viewInputs + '.slice(' + beforeDesktopDraft + ')'), [],
    'Choosing a word blocks remote clicks while allowing local zoom and pan');
  await cdp('Input.insertText', { text: '选' });
  assert.deepEqual(await evaluate(viewInputs + '.slice(' + beforeDesktopDraft + ')'), [{ type: 'text', text: '选' }]);
  await openDesktopToolbar();
  const toolbarPoint = await evaluate(`(() => {
    const r = ${select('toolbar-view-toggle')}.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  const beforeToolbarHover = (await sent()).length;
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...toolbarPoint });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', ...toolbarPoint, deltaX: 0, deltaY: 120 });
  await waitForPaint();
  assert.deepEqual(await mouseActions(beforeToolbarHover), [], 'Hovering and scrolling on the toolbar stay local');
  await clickButton(select('toolbar-zoom-reset'));
  await until(matchesFit);
  assert.equal(await evaluate(`document.activeElement?.dataset?.testid ?? null`), 'capture',
    'Opening the toolbar with the mouse must keep remote typing on the capture input');
  const desktopIme = select('toolbar-remote-ime');
  const remoteKeys = "window.sent.filter(e => e.type === 'key' || e.type === 'text')";
  const beforeImeToggle = await evaluate(remoteKeys + '.length');
  await clickButton(desktopIme);
  assert.equal(await evaluate(desktopIme + '.getAttribute("aria-pressed")'), 'true');
  assert.equal(await evaluate(select('toolbar-switch-ime')), null);
  assert.equal(await evaluate(remoteKeys + '.length'), beforeImeToggle, 'Enabling remote IME must not send a shortcut');
  await until('document.activeElement === ' + select('capture'));
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space' });
  assert.deepEqual(await evaluate("window.sent.filter(e => e.type === 'key').slice(-2).map(e => [e.action, e.mode, e.rawCode])"),
    [['down', 'map', 0x39], ['up', 'map', 0x39]]);
  const beforeLocalComposition = await evaluate(remoteKeys + '.length');
  await cdp('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 });
  assert.equal(await evaluate(remoteKeys + '.length'), beforeLocalComposition);
  await cdp('Input.insertText', { text: '你好' });
  await evaluate(`(() => {
    const input = ${select('capture')};
    input.value = '你好';
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '你好' }));
  })()`);
  await cdp('Input.imeSetComposition', { text: 'cancel', selectionStart: 6, selectionEnd: 6 });
  await cdp('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'é', code: 'Digit2', text: 'é' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'é', code: 'Digit2' });
  assert.deepEqual(await evaluate(remoteKeys + '.slice(' + beforeLocalComposition + ')'), [
    { type: 'text', text: '你好' }, { type: 'text', text: 'é' },
  ], 'Remote IME mode forwards local commits once and ignores canceled drafts');
  await clickButton(desktopIme);
  await until(`document.activeElement === ${select('capture')}`);
  assert.equal(await evaluate(desktopIme + '.getAttribute("aria-pressed")'), 'false');
  assert.equal(await evaluate(select('toolbar-switch-ime')), null);
  await clickButton(select('toolbar-view-toggle'));
  await clickButton(select('toolbar-view-toggle'));
  assert.equal(await evaluate(`document.activeElement?.dataset?.testid ?? null`), 'capture',
    'Clicking a toolbar button must not steal focus from the remote capture input');
  async function pressDesktopKey(code, key = code, options = {}) {
    const { text, ...event } = options;
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', code, key, ...event, text });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', code, key, ...event });
  }
  await pressDesktopKey('KeyM', 'M', { modifiers: 11, windowsVirtualKeyCode: 77 });
  await until('document.activeElement === ' + select('live-connection-badge'));
  assert.doesNotMatch(await evaluate(sessionTip + '?.textContent ?? ""'), /Esc/, 'Focusing the toolbar needs no hint');
  for (let i = 0; i < 16 && !(await evaluate('document.activeElement === ' + desktopIme)); i++) {
    await pressDesktopKey('Tab', 'Tab', { windowsVirtualKeyCode: 9 });
  }
  assert.ok(await evaluate('document.activeElement === ' + desktopIme));
  await pressDesktopKey('Enter', 'Enter', { text: '\r', windowsVirtualKeyCode: 13 });
  assert.equal(await evaluate(desktopIme + '.getAttribute("aria-pressed")'), 'true');
  const beforeReturn = await evaluate(remoteKeys + '.length');
  const escape = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 };
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...escape });
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...escape, autoRepeat: true });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...escape });
  await until('document.activeElement === ' + select('capture'));
  assert.equal(await css(select('canvas'), 'outlineStyle'), 'none',
    'Returning to remote input must not draw a focus ring around the desktop');
  assert.equal(await evaluate(select('desktop-toolbar')), null);
  assert.equal(await evaluate(remoteKeys + '.length'), beforeReturn);
  await pressDesktopKey('KeyQ', 'q', { windowsVirtualKeyCode: 81 });
  await pressDesktopKey('Escape', 'Escape', { windowsVirtualKeyCode: 27 });
  assert.deepEqual(await evaluate(remoteKeys + '.slice(' + beforeReturn + ').map(e => [e.action, e.mode, e.rawCode])'), [
    ['down', 'map', 0x10], ['up', 'map', 0x10], ['down', 'map', 0x01], ['up', 'map', 0x01],
  ]);
  await openDesktopToolbar();
  const beforeMenuKeys = await evaluate(remoteKeys + '.length');
  await enterOn(select('toolbar-open-menu'));
  await until(select('session-menu'));
  const tabInMenu = (back = false) => pressDesktopKey('Tab', 'Tab', { modifiers: back ? 8 : 0, windowsVirtualKeyCode: 9 });
  const menuClose = select('session-close');
  const focusInMenu = async target => {
    for (let i = 0; i < 16 && !await evaluate('document.activeElement === ' + target); i++) await tabInMenu();
    assert.ok(await evaluate('document.activeElement === ' + target), 'Tab must reach ' + target);
  };
  await until('document.activeElement === ' + menuClose);
  await tabInMenu(true);
  assert.ok(await evaluate(`document.activeElement === ${select('disconnect')}`),
    'Shift+Tab from Close wraps to the last menu action');
  await tabInMenu();
  assert.ok(await evaluate('document.activeElement === ' + menuClose), 'Tab from the last action wraps to Close');
  await focusInMenu(select('menu-tab-control'));
  for (const [code, keyCode, id] of [['ArrowLeft', 37, 'display'], ['Home', 36, 'control'], ['End', 35, 'display'],
    ['ArrowRight', 39, 'control'], ['ArrowRight', 39, 'display']]) {
    await pressDesktopKey(code, code, { windowsVirtualKeyCode: keyCode });
    await until(`document.activeElement === ${select('menu-tab-' + id)} && document.activeElement.ariaSelected === 'true' &&
      document.getElementById(document.activeElement.getAttribute('aria-controls'))?.getAttribute('aria-labelledby') === document.activeElement.id`);
  }
  const fpsTrigger = select('fps-select');
  await focusInMenu(fpsTrigger);
  await pressDesktopKey('Enter', 'Enter', { text: '\r', windowsVirtualKeyCode: 13 });
  await until('document.activeElement?.getAttribute("role") === "listbox"');
  await pressDesktopKey('Escape', 'Escape', { windowsVirtualKeyCode: 27 });
  await until('document.activeElement === ' + fpsTrigger);
  await pressDesktopKey('Escape', 'Escape', { windowsVirtualKeyCode: 27 });
  await until('document.activeElement === ' + select('capture'));
  await until(select('toolbar-open-menu'));
  await clickButton(select('toolbar-open-menu'));
  await until('document.activeElement === ' + menuClose);
  await tabInMenu();
  assert.ok(await evaluate('document.activeElement === ' + select('menu-tab-control')), 'Tab works after a mouse opens the menu');
  await focusInMenu(select('menu-diagnostics'));
  await pressDesktopKey('Enter', 'Enter', { text: '\r', windowsVirtualKeyCode: 13 });
  await until('document.activeElement === ' + select('diag-close'));
  await cdp('Emulation.setDeviceMetricsOverride', { width: 600, height: 320, deviceScaleFactor: 1, mobile: false });
  await waitForPaint();
  assert.ok(await evaluate(`(() => {
    const toolbar = ${select('desktop-toolbar')}.getBoundingClientRect();
    const details = ${select('diagnostic-overlay')}.getBoundingClientRect();
    return details.top > toolbar.bottom && details.bottom <= innerHeight &&
      ${select('diag-readyMs')}.getBoundingClientRect().bottom <= details.bottom;
  })()`), 'The entire connection panel fits below the toolbar in a short desktop window');
  await pressDesktopKey('Escape', 'Escape', { windowsVirtualKeyCode: 27 });
  await until(`!${select('diagnostic-overlay')} && document.activeElement === ${select('capture')}`);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await enterOn(select('toolbar-open-menu'));
  await until('document.activeElement === ' + menuClose);
  await pressDesktopKey('Escape', 'Escape', { windowsVirtualKeyCode: 27 });
  await until('document.activeElement === ' + select('capture'));
  assert.equal(await evaluate(remoteKeys + '.length'), beforeMenuKeys, 'Menu navigation never sends keys to the remote desktop');
  await enterOn(desktopIme);
  const beforeLocalReturn = await evaluate(remoteKeys + '.length');
  await pressDesktopKey('Escape', 'Escape', { windowsVirtualKeyCode: 27 });
  await until('document.activeElement === ' + select('capture'));
  await until(select('session-handle'));
  await openDesktopToolbar();
  assert.equal(await evaluate(remoteKeys + '.length'), beforeLocalReturn);
  await enterOn(select('toolbar-disconnect'));
  await until(select('confirm-action-submit'));
  await pressDesktopKey('Escape', 'Escape', { windowsVirtualKeyCode: 27 });
  await until(select('confirm-action-submit') + ' === null');
  assert.equal(await evaluate('document.activeElement === ' + select('toolbar-disconnect')), true);
  assert.equal(await evaluate(remoteKeys + '.length'), beforeLocalReturn);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 700, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate(select('capture') + '.focus()');
  for (const remoteIme of [true, false]) {
    if (!await evaluate('Boolean(' + select('desktop-toolbar') + ')')) await openDesktopToolbar();
    await until(select('desktop-toolbar'));
    await pressDesktopKey('KeyM', 'M', { modifiers: 11, windowsVirtualKeyCode: 77 });
    await until('document.activeElement === ' + select('live-connection-badge'));
    for (let i = 0; i < 16 && !(await evaluate('document.activeElement === ' + desktopIme)); i++) {
      await pressDesktopKey('Tab', 'Tab', { windowsVirtualKeyCode: 9 });
    }
    assert.ok(await evaluate('document.activeElement === ' + desktopIme));
    await pressDesktopKey('Enter', 'Enter', { text: '\r', windowsVirtualKeyCode: 13 });
    assert.equal(await evaluate(desktopIme + '.getAttribute("aria-pressed")'), String(remoteIme));
    const beforeCompactReturn = await evaluate(remoteKeys + '.length');
    await pressDesktopKey('Escape', 'Escape', { windowsVirtualKeyCode: 27 });
    await until('document.activeElement === ' + select('capture'));
    assert.equal(await evaluate(remoteKeys + '.length'), beforeCompactReturn);
    await pressDesktopKey('KeyQ', 'q', { windowsVirtualKeyCode: 81 });
    assert.deepEqual(await evaluate(remoteKeys + '.slice(' + beforeCompactReturn + ').map(e => [e.action, e.rawCode ?? e.chr])'),
      [['down', remoteIme ? 0x10 : 'q'], ['up', remoteIme ? 0x10 : 'q']]);
  }
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate(`(() => {
    const kb = navigator.keyboard;
    window.__kbLockTest = { locks: 0, unlocks: 0, supported: Boolean(kb && typeof kb.lock === 'function' && typeof kb.unlock === 'function'), origLock: kb?.lock, origUnlock: kb?.unlock };
    if (window.__kbLockTest.supported) {
      kb.lock = (codes) => { window.__kbLockTest.locks += 1; window.__kbLockTest.codes = codes; return Promise.resolve(); };
      kb.unlock = () => { window.__kbLockTest.unlocks += 1; };
    }
    let fsEl = ${select('stage')};
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fsEl });
    window.__setMockFullscreen = (el) => { fsEl = el; document.dispatchEvent(new Event('fullscreenchange')); };
    document.dispatchEvent(new Event('fullscreenchange'));
  })()`);
  if (await evaluate('window.__kbLockTest.supported')) {
    await until('window.__kbLockTest.locks === 1');
    assert.deepEqual(
      await evaluate("['Escape', 'MetaLeft', 'KeyA', 'Space', 'ShiftLeft'].map(code => window.__kbLockTest.codes?.includes(code))"),
      [true, true, false, false, false],
      'Fullscreen keyboard lock must leave text keys to the local input method',
    );
    if (!await evaluate('Boolean(' + select('desktop-toolbar') + ')')) await openDesktopToolbar();
    await until(select('toolbar-open-menu'));
    await clickButton(select('toolbar-open-menu'));
    await until(select('session-menu'));
    await evaluate(select('menu-tab-display') + '.click()');
    await evaluate(select('session-close') + '.click()');
    await until(select('session-menu') + ' === null');
    assert.deepEqual(
      await evaluate('[window.__kbLockTest.locks, window.__kbLockTest.unlocks]'),
      [1, 0],
      'Operating the session menu in fullscreen must keep keyboard lock steady without triggering browser Esc banners',
    );
    await evaluate('window.__setMockFullscreen(null)');
    await until('window.__kbLockTest.unlocks === 1');
  }
  await evaluate(`(() => {
    delete document.fullscreenElement;
    if (window.__kbLockTest?.supported && navigator.keyboard) {
      navigator.keyboard.lock = window.__kbLockTest.origLock;
      navigator.keyboard.unlock = window.__kbLockTest.origUnlock;
    }
    delete window.__setMockFullscreen;
    delete window.__kbLockTest;
  })()`);
  await setSystemTheme('light');
  await enterOn(select('toolbar-disconnect'));
  await until(select('confirm-action-submit'));
  await evaluate(select('confirm-action-submit') + '.click()');
  await until("window.__rd?.state === 'idle'");
  assert.equal(await evaluate(chromeTint), '#1466b6');
  for (const surface of documentSurfaces) {
    assert.equal(await css(surface, 'backgroundColor'), 'rgb(255, 255, 255)');
    assert.equal(await css(surface, 'colorScheme'), 'light only');
  }
  assert.equal(await evaluate(select('error-banner')), null);
  assert.equal(await evaluate("window.sent.at(-1).type"), 'disconnect');
  console.log('Session interruptions: close/error show recovery actions, retries are explicit, terminal errors stay intact, and user disconnect stays silent.');
} finally {
  await closeTestTab();
}
