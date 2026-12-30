// npm run browser -- connection-setup
import assert from 'node:assert/strict';
import pkg from '../package.json' with { type: 'json' };
import { setTimeout as delay } from 'node:timers/promises';
import { actionDelay, encryptedVault, gatewayAuthMock, passwordKey, unlockScreen } from './browserSession.mjs';

const appUrl = process.env.APP_URL || 'http://127.0.0.1:4175/';
const debuggerUrl = process.env.CDP_URL || 'http://127.0.0.1:9224';
const response = await fetch(`${debuggerUrl}/json/new?about:blank`, { method: 'PUT' });
assert.ok(response.ok, 'Chrome must allow creating a test tab');
const tab = await response.json();
const socket = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
const waiting = new Map();
const exceptions = [];
let sequence = 0;
socket.onmessage = ({ data }) => {
  const message = JSON.parse(data);
  if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails);
  const pending = waiting.get(message.id);
  if (pending) {
    waiting.delete(message.id);
    if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
    else pending.resolve(message.result);
  }
};
const cdp = (method, params = {}) => new Promise((resolve, reject) => {
  waiting.set(++sequence, { resolve, reject });
  socket.send(JSON.stringify({ id: sequence, method, params }));
});
async function evaluate(expression) {
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function until(expression, interval = 50) {
  for (let attempt = 0; attempt < Math.ceil(3000 / interval); attempt++) {
    if (await evaluate(`Boolean(${expression})`)) return;
    await delay(interval);
  }
  throw new Error('Timed out: ' + expression);
}
const select = testId => `document.querySelector('[data-testid="${testId}"]')`;
const disclosureOpen = testId => `${select(testId)}.closest('details').open`;
async function checkDisclosureSpacing(testId) {
  const offset = await evaluate(`(() => {
    const header = ${select(testId)};
    const card = header.closest('details');
    const border = parseFloat(getComputedStyle(card).borderTopWidth);
    // A standalone disclosure has its own group margin even when its border is hidden.
    const previousRow = card.parentElement.matches('.rd-settings-rows') && card.previousElementSibling;
    const top = (previousRow ? previousRow.getBoundingClientRect().bottom : card.getBoundingClientRect().top) + border;
    return header.getBoundingClientRect().top - top;
  })()`);
  assert.ok(Math.abs(offset) <= 1, testId + ' has extra space above the heading: ' + offset);
}
const prefs = "JSON.parse(localStorage.getItem('rd_web_prefs'))";
const profile = "window.testVault.getUnlockedProfile()";
const secretCount = "Object.keys(JSON.parse(localStorage.getItem('rd_web_vault_v1')).secrets).length";
const requests = 'window.connectionRequests';
const serverDialog = select('id-server-modal');
const wssInput = select('settings-direct-wss-input');
const passwordDialog = select('password-modal');
const settingsTip = 'document.querySelector(".rd-settings-help-tip")';
async function checkAutofillOff(testId) {
  const input = select(testId);
  assert.equal(await evaluate(input + '.autocomplete'), 'off', testId);
  assert.equal(await evaluate(input + '.form.autocomplete'), 'off', testId + ' form');
}
async function click(testId) {
  await until(select(testId));
  if (actionDelay) await delay(actionDelay);
  await evaluate(`${select(testId)}.focus(); ${select(testId)}.click()`);
}
async function fill(testId, value) {
  if (actionDelay) await delay(actionDelay);
  await evaluate(`(() => {
    const input = ${select(testId)};
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
}
async function key(key, shift = false) {
  const windowsVirtualKeyCode = { Enter: 13, Escape: 27, ArrowRight: 39, ArrowDown: 40 }[key];
  const event = { key, code: key, modifiers: shift ? 8 : 0, windowsVirtualKeyCode };
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...event, text: key === 'Enter' ? '\r' : undefined });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}
async function checkFocusTrap(dialog, lastTestId) {
  await until(`${dialog}.contains(document.activeElement)`);
  await evaluate(`${select(lastTestId)}.focus()`);
  await key('Tab');
  assert.equal(await evaluate(`document.activeElement === ${dialog}.querySelector('button')`), true);
  await key('Tab', true);
  assert.equal(await evaluate(`document.activeElement === ${select(lastTestId)}`), true);
  await evaluate(`${select('peer-id')}?.focus()`);
  assert.equal(await evaluate(`${dialog}.contains(document.activeElement)`), true);
}

const initialVault = await encryptedVault({ peerId: '123456789' }, { 'id:456789123': 'synthetic-password' });
const mock = `if (location.protocol === 'http:') {
  localStorage.clear();
  sessionStorage.removeItem('mock-gateway-session');
  localStorage.setItem('rd_web_vault_v1', ${JSON.stringify(initialVault)});
}
window.connectionRequests = [];
const browserFetch = window.fetch.bind(window);
window.healthResponse = () => Response.json({ authRequired: false, webRtcEnabled: false });
window.fetch = (input, options) => input === '/api/health'
  ? Promise.resolve(window.healthResponse())
  : browserFetch(input, options);
${gatewayAuthMock}
const BrowserSocket = window.WebSocket;
window.WebSocket = class extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  constructor(url, protocols) {
    super();
    if (new URL(url, location.href).pathname !== '/ws') return new BrowserSocket(url, protocols);
    this.readyState = 0;
    setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0);
  }
  send(value) {
    const message = JSON.parse(value);
    if (message.type !== 'connect') return;
    window.connectionRequests.push(message);
    window.replyConnectionError = detail => this.onmessage?.({
      data: JSON.stringify({ type: 'status', state: 'error', detail }),
    });
    if (message.fileTransfer) window.replyFileLogin = () => {
      for (const event of [
        { type: 'peer', fileTransferSession: true, fileTransferAllowed: true, hostname: 'Files host', platform: 'Linux', version: '1.5.3', displays: [], currentDisplay: 0 },
        { type: 'status', state: 'live' },
        { type: 'fileEvent', action: 'directory', id: 0, path: '/tmp', entries: [] },
      ]) this.onmessage?.({ data: JSON.stringify(event) });
    };
  }
  close() { this.readyState = 3; }
};`;

try {
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: mock });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 850, deviceScaleFactor: 1, mobile: false });
  const rememberedKey = passwordKey('110112108', 'current.example.test');
  const historyVault = await encryptedVault({
    idServer: 'current.example.test',
    devices: [
      { key: 'first', mode: 'id', peerId: '187685134', idServer: 'first.example.test', hostname: 'Office' },
      { key: 'second', mode: 'id', peerId: '187902315', idServer: 'second.example.test', hostname: 'Studio' },
    ],
  }, { [rememberedKey]: 'remembered-test-password' });
  const historySeed = await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `localStorage.setItem('rd_web_vault_v1', ${JSON.stringify(historyVault)})`,
  });
  const slowStartup = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    const initial = new AbortController();
    window.__rdStartupHealth = { controller: initial, response: new Promise(resolve => {
      window.expireStartup = () => { initial.abort(); resolve(undefined); };
    }) };
    const normalFetch = window.fetch;
    window.fetch = (url, options) => {
      if (url === '/api/health') window.fallbackSignal = options.signal;
      return normalFetch(url, options);
    };` });
  await cdp('Page.navigate', { url: appUrl });
  await until(select('screen-lock-password'));
  await checkAutofillOff('screen-lock-password');
  await until('window.__rdStartupHealth === undefined');
  await evaluate('window.expireStartup()');
  await until('window.fallbackSignal');
  assert.equal(await evaluate('window.fallbackSignal.aborted'), false, 'The fallback needs a fresh health deadline');
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: slowStartup.identifier });
  assert.equal(await evaluate("document.querySelector('.rd-screen-clock')"), null, 'Classic starts directly at the screen password');
  assert.equal(await evaluate(select('peer-id')), null, 'The classic form is hidden until the screen password is accepted');
  await unlockScreen(evaluate, until);
  assert.equal(await evaluate(select('peer-id') + '.value'), '');
  assert.equal(await evaluate(select('connection-panel') + '.dataset.homeStyle'), 'classic');
  await evaluate(select('remote-help-btn') + '.focus()');
  await key('Enter');
  await until(select('remote-help-popover'));
  await key('Escape');
  await until(select('remote-help-popover') + ' === null');
  assert.ok(await evaluate('document.activeElement === ' + select('remote-help-btn')));
  await fill('peer-id', '187');
  await until(select('peer-autocomplete'));
  await checkAutofillOff('peer-id');
  await key('ArrowDown');
  await key('ArrowDown');
  await until(`${select('peer-autocomplete')}.querySelector('[aria-selected=true]')?.textContent.includes('Studio')`);
  const arrowCenter = await evaluate(`(() => {
    const r = ${select('connect')}.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp('Input.dispatchMouseEvent', { type, ...arrowCenter, button: 'left', clickCount: 1 });
  }
  await until(passwordDialog);
  await checkAutofillOff('password');
  await fill('password', 'history-test-password');
  await click('remember-password');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, autoRepeat: true, text: '\r' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  assert.ok(await evaluate('Boolean(' + passwordDialog + ')'), 'Held Enter must not immediately submit a password prompt');
  await click('password-confirm-connect');
  await until(requests + '.length > 0');
  assert.deepEqual(await evaluate(requests + '.map(({peerId, idServer}) => [peerId, idServer])'),
    [['187902315', 'second.example.test']], 'The classic connect arrow must submit the highlighted device and its server');
  await evaluate("window.replyConnectionError('Invalid gateway token')");
  await click('error-action-password');
  await until(select('gateway-token'));
  assert.equal(await evaluate(select('password') + '.value'), 'history-test-password');
  assert.equal(await evaluate(select('remember-password') + '.checked'), true);
  assert.ok(await evaluate('document.activeElement === ' + select('gateway-token')));
  await click('password-confirm-connect');
  await until(`document.activeElement === ${select('gateway-token')} && ${select('gateway-token')}.ariaInvalid === 'true'`);
  for (const status of [503, 429]) {
    await evaluate(`(() => {
      const original = window.fetch;
      window.fetch = (url, options) => {
        if (url !== '/api/auth/login') return original(url, options);
        window.fetch = original;
        return Promise.resolve(new Response(null, { status: ${status} }));
      };
    })()`);
    await fill('gateway-token', 'test-' + status);
    await click('password-confirm-connect');
    await until(`${passwordDialog}.querySelector('[role=alert]') && !${passwordDialog}.querySelector('[aria-invalid=true]')`);
    assert.equal(await evaluate(select('password') + '.value'), 'history-test-password');
  }
  await fill('gateway-token', 'corrected-test-token');
  await click('password-confirm-connect');
  await until(requests + '.length === 2');
  assert.deepEqual(await evaluate('window.loginRequests'), ['corrected-test-token']);
  assert.deepEqual(await evaluate(requests + '.map(r => [r.peerId,r.idServer,r.password,"token" in r]).at(-1)'),
    ['187902315', 'second.example.test', 'history-test-password', false]);
  const windowsSeed = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('rd_web_home_style', 'windows');
    window.healthResponse = () => Response.json({ authRequired: true, webRtcEnabled: false });` });
  const delayedStatus = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    const normalFetch = window.fetch;
    window.fetch = (input, options) => input === '/api/auth/status'
      ? new Promise(resolve => {
          window.completeInitialCheck = () => resolve(Response.json({ authRequired: true, authenticated: false }));
        })
      : normalFetch(input, options);` });
  const saver = "document.querySelector('.rd-screen-clock')";
  const saverAtRest = `${saver}?.getBoundingClientRect().top === 0 && ${saver}.dataset.dragging === 'false'`;
  const phoneSize = (width, height) => cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
  const emulatePhone = async height => {
    // The app reads the pointer type when it re-renders after the resize.
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await phoneSize(390, height);
  };
  const unlockWindowsHome = async ({ rotate = false } = {}) => {
    await until("document.activeElement?.matches('.rd-screen-clock')");
    assert.equal(await evaluate(`getComputedStyle(${saver}).outlineStyle`), 'none',
      'Focusing the screen saver must not draw a frame around the viewport');
    assert.equal(await evaluate(select('desktop-password')), null);
    const height = await evaluate(`${saver}.getBoundingClientRect().height`);
    const y = Math.floor(height * 0.8);
    const dragUp = async distance => {
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 180, y }] });
      await cdp('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 180, y: y - distance }] });
    };
    const release = () => cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    if (rotate) {
      await dragUp(174); // Below one third in portrait but above it in landscape.
      await until(`${saver}.getBoundingClientRect().top < 0`);
      await phoneSize(750, 390);
      await until('innerHeight === 390');
      await release();
      await until(saverAtRest);
      await phoneSize(390, 750);
      await until('innerHeight === 750');
    }
    const threshold = Math.ceil(height / 3);
    await dragUp(threshold - 1);
    await release();
    await until(saverAtRest);
    await dragUp(threshold);
    await release();
    await until(select('screen-lock-password'));
    assert.ok(await evaluate('document.activeElement === ' + select('screen-lock-password')));
    assert.equal(await evaluate(select('desktop-password')), null, 'A swipe cannot bypass the screen password');
    await unlockScreen(evaluate, until);
    await until(select('desktop-password'));
    assert.equal(await evaluate(requests + '.length'), 0, 'Unlocking must not connect');
  };
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp('Page.navigate', { url: appUrl });
  await unlockWindowsHome();
  await checkAutofillOff('desktop-password');
  await fill('desktop-password', 'unsent-device-password');
  await click('screen-lock-now');
  await unlockWindowsHome();
  assert.equal(await evaluate(select('desktop-password') + '.value'), '', 'Locking must clear unsent device passwords');
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  await fill('peer-id', '110112108');
  await until(select('desktop-password') + '.placeholder === "••••••••"');
  await checkAutofillOff('desktop-password');
  await fill('desktop-password', 'mistyped-test-password');
  await until('window.completeInitialCheck');
  await click('connect');
  await until(select('gateway-token'));
  assert.equal(await evaluate(requests + '.length'), 0, 'A pending status check cannot authorize a desktop login');
  await fill('gateway-token', 'test-token');
  await click('password-confirm-connect');
  await until(requests + '.length === 1');
  // A stale unauthenticated response cannot invalidate the newer successful login.
  await evaluate('window.completeInitialCheck()');
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: delayedStatus.identifier });
  await evaluate("window.replyConnectionError('Wrong Password')");
  await until(select('error-banner'));
  assert.equal(await evaluate(secretCount), 1,
    'Rejecting a different password must preserve the remembered one');
  await fill('desktop-password', '');
  await click('connect');
  await until(requests + '.length === 2');
  assert.deepEqual(await evaluate('window.loginRequests'), ['test-token'], 'Retry reuses the gateway session');
  assert.ok(await evaluate(requests + '.every(r => !("token" in r))'));
  assert.equal(await evaluate(requests + '.at(-1).password'), 'remembered-test-password');
  await evaluate("window.replyConnectionError('Wrong Password')");
  await until(secretCount + ' === 0');
  await emulatePhone(750);
  await until(select('error-banner'));
  await cdp('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } });
  await until(select('mobile-open-settings') + '.getBoundingClientRect().bottom === 750 - 34');
  await evaluate("document.documentElement.style.setProperty('--kb', '320px')");
  await until(`(() => {
    const pane = document.querySelector('.rd-mobile-home-body').getBoundingClientRect();
    const error = ${select('error-banner')}.getBoundingClientRect();
    const input = ${select('desktop-password')}.getBoundingClientRect();
    return pane.bottom <= 430 && input.top >= pane.top && error.bottom <= pane.bottom;
  })()`);
  await fill('peer-id', '');
  await key('Escape');
  await key('Enter');
  await until(select('hero-input-error'));
  assert.ok(await evaluate(`(() => {
    const pane = document.querySelector('.rd-mobile-home-body').getBoundingClientRect();
    const error = ${select('hero-input-error')}.getBoundingClientRect();
    const input = ${select('peer-id')}.getBoundingClientRect();
    return pane.bottom <= 430 && input.top >= pane.top && error.bottom <= pane.bottom;
  })()`), 'An empty ID keeps both the focused input and the entire error visible above the keyboard');
  await cdp('Emulation.setSafeAreaInsetsOverride', { insets: {} });
  await cdp('Page.reload');
  await unlockWindowsHome({ rotate: true });
  await cdp('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } });
  const settingsButton = select('mobile-open-settings');
  async function closeWindowsSettings() {
    await click('mobile-settings-back');
    await until(select('desktop-password'));
    // Let the pending focus restoration finish before opening autocomplete.
    await evaluate('new Promise(requestAnimationFrame)');
  }
  await until(settingsButton + '.getBoundingClientRect().bottom === 750 - 34');
  await evaluate("document.documentElement.style.setProperty('--kb', '320px')");
  assert.ok(await evaluate(`(() => {
    const pane = document.querySelector('.rd-mobile-home-body').getBoundingClientRect();
    const remember = document.querySelector('.rd-desktop-login-option').getBoundingClientRect();
    const gap = pane.bottom - remember.bottom;
    return pane.top >= 59 && gap >= 0 && gap <= 48 && ${settingsButton}.getBoundingClientRect().bottom <= 430;
  })()`), 'The Windows login form stays near the taskbar and keyboard without jumping to the top');
  await evaluate("document.documentElement.style.removeProperty('--kb')");
  await phoneSize(390, 844);
  await until(settingsButton + '.getBoundingClientRect().bottom === 844 - 34');
  await evaluate("document.documentElement.style.setProperty('--kb', '336px')");
  assert.ok(await evaluate(`(() => {
    const pane = document.querySelector('.rd-mobile-home-body').getBoundingClientRect();
    const remember = document.querySelector('.rd-desktop-login-option').getBoundingClientRect();
    const gap = pane.bottom - remember.bottom;
    return pane.top >= 59 && gap >= 0 && gap <= 48;
  })()`), 'On a taller phone with keyboard open, the Windows login form sits near the keyboard');
  const idBeforeAutocomplete = await evaluate(`${select('hero-input-box')}.getBoundingClientRect().top`);
  const passwordBeforeAutocomplete = await evaluate(`${select('desktop-password')}.getBoundingClientRect().top`);
  await evaluate(`${select('peer-id')}.focus()`);
  await until(select('peer-autocomplete'));
  assert.ok(await evaluate(`(() => {
    const pane = document.querySelector('.rd-mobile-home-body').getBoundingClientRect();
    const box = ${select('hero-input-box')}.getBoundingClientRect();
    const password = ${select('desktop-password')}.getBoundingClientRect();
    const popup = ${select('peer-autocomplete')};
    const list = popup.getBoundingClientRect();
    return getComputedStyle(popup).position === 'absolute' && box.top === ${idBeforeAutocomplete} &&
      box.top >= pane.top && list.top - box.bottom === 2 &&
      list.left === box.left && list.right === box.right && list.height > 0 &&
      list.bottom <= pane.bottom && password.top === ${passwordBeforeAutocomplete};
  })()`), 'The popup stays 2px below the ID and above the keyboard without moving either field');
  await key('Escape');
  await until(`!${select('peer-autocomplete')} && ${select('desktop-password')}.getBoundingClientRect().top === ${passwordBeforeAutocomplete}`);
  await evaluate("document.activeElement?.blur(); document.documentElement.style.removeProperty('--kb')");
  await cdp('Emulation.setSafeAreaInsetsOverride', { insets: { left: 54, right: 38, bottom: 21 } });
  await phoneSize(844, 390);
  await until(settingsButton + '.getBoundingClientRect().right === 844 - 38');
  await click('mobile-open-settings');
  await until(select('mobile-settings-back'));
  assert.ok(await evaluate(`(() => {
    const pane = document.querySelector('.rd-settings-main').getBoundingClientRect();
    const back = ${select('mobile-settings-back')};
    const button = back.getBoundingClientRect();
    const sidebar = ${select('settings-sidebar')};
    return back.closest('.rd-mobile-topbar') && button.left >= 54 && button.right < 844 / 2 &&
      button.width >= 44 && button.height >= 44 && sidebar.getBoundingClientRect().left >= 54 &&
      !sidebar.querySelector('nav svg') && sidebar.getBoundingClientRect().bottom <= pane.top &&
      pane.right <= 844 - 38 && pane.bottom <= 390 - 21;
  })()`), 'Phone settings use a back button and text navigation inside the landscape safe area even with Windows selected');
  await closeWindowsSettings();
  await cdp('Emulation.setSafeAreaInsetsOverride', { insets: {} });
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 850, deviceScaleFactor: 1, mobile: false });
  await fill('peer-id', '187');
  await until(select('suggestion-files'));
  await key('ArrowDown');
  await key('ArrowRight');
  await until('document.activeElement === ' + select('suggestion-files'));
  await key('ArrowDown');
  await until("document.activeElement.closest('[role=row]')?.querySelector('.rd-recent-id')?.textContent === '187 902 315'");
  assert.equal(await evaluate("document.activeElement.closest('[role=row]').querySelector('.rd-recent-name').textContent"), 'Studio');
  await key('Enter');
  await until(select('gateway-token'));
  assert.ok(await evaluate(`Boolean(${select('password')})`), 'File login needs the device password even on the Windows gateway prompt');
  assert.equal(await evaluate(requests + '.length'), 0);
  await fill('password', 'windows-file-password');
  await fill('gateway-token', 'windows-file-token');
  await click('password-confirm-connect');
  await until(requests + '.length > 0');
  assert.deepEqual(await evaluate('window.loginRequests'), ['windows-file-token']);
  assert.deepEqual(await evaluate(requests + '.map(r => [r.fileTransfer, r.peerId, r.idServer, r.password, "token" in r])'),
    [[true, '187902315', 'second.example.test', 'windows-file-password', false]]);
  await evaluate('window.replyFileLogin()');
  await until(select('file-transfer-path') + '?.textContent === "/tmp"');
  await click('file-transfer-close');
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: windowsSeed.identifier });
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: historySeed.identifier });
  await cdp('Page.navigate', { url: appUrl });
  await unlockScreen(evaluate, until);
  await evaluate("import('/src/lib/vault.ts').then(({ defaultVault }) => { window.testVault = defaultVault; })");
  await click('connect');
  await until(serverDialog);
  assert.equal(await evaluate(select('settings-sidebar')), null, 'Missing setup must stay in the connection form');
  assert.equal(await evaluate(select('peer-id') + '.value.replace(/\\s/g, "")'), '123456789');
  assert.equal(await evaluate(requests + '.length'), 0);
  assert.equal(await evaluate(select('id-server') + '.getAttribute("aria-invalid")'), null,
    'First-time setup must explain what is needed without marking untouched input invalid');
  assert.equal(await evaluate(serverDialog + '.querySelector("[role=alert]")'), null);
  assert.ok(await evaluate(wssInput + '.disabled'), 'A WSS address needs an ID server to bind to');
  assert.match(await evaluate(select('id-server-save') + '.textContent'), /continue|继续/i);
  await evaluate(select('id-server') + '.focus()');
  await until(`document.activeElement === ${select('id-server')}`);
  await evaluate(select('relay-server') + '.focus()');
  await until(select('id-server') + '.getAttribute("aria-invalid") === "true"');
  assert.match(await evaluate(serverDialog + '.querySelector("[role=alert]").textContent'), /ID server|ID 服务器/);
  await checkFocusTrap(serverDialog, 'id-server-save');
  await evaluate(`${select('server-key-help')}.focus()`);
  await key('Enter');
  await until(settingsTip);
  assert.match(await evaluate(settingsTip + '.textContent'), /id_ed25519\.pub/);
  await key('Escape');
  await until(settingsTip + ' === null');
  assert.equal(await evaluate(`Boolean(${serverDialog})`), true, 'Closing a help tip must keep the setup dialog open');
  await fill('id-server', 'discarded.example.test:21116');
  assert.equal(await evaluate(wssInput + '.disabled'), false, 'The public key remains optional');
  await fill('settings-direct-wss-input', 'https://discarded.example.test');
  await fill('server-key', 'discarded-key');
  assert.ok(await evaluate(wssInput + '.disabled'), 'Do not attach a new WSS address to an invalid key');
  await fill('server-key', '');
  assert.equal(await evaluate(wssInput + '.value'), 'https://discarded.example.test', 'Restoring the same identity restores its draft');
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true }))");
  assert.ok(await evaluate(`Boolean(${serverDialog})`), 'IME Escape must not close the dialog');
  await key('Escape');
  await until(serverDialog + ' === null');
  assert.equal(await evaluate(profile + '.idServer'), '');
  assert.equal(await evaluate(profile + '.serverKey'), '');
  assert.equal(await evaluate(`document.activeElement === ${select('connect')}`), true);
  console.log('Missing setup: target stays visible, Tab is trapped, IME is respected, and Escape discards the draft.');

  await click('connect');
  await until(serverDialog);
  assert.equal(await evaluate(select('id-server') + '.value'), '');
  assert.equal(await evaluate(wssInput + '.value'), '');
  assert.equal(await evaluate(select('id-server') + '.getAttribute("aria-invalid")'), null,
    'Reopening setup must reset the touched state');
  await evaluate(serverDialog + '.requestSubmit()');
  await until(select('id-server') + '.getAttribute("aria-invalid") === "true"');
  assert.equal(await evaluate(`document.activeElement === ${select('id-server')}`), true);
  assert.equal(await evaluate(requests + '.length'), 0);
  await fill('id-server', '  new-id.example.test ： 21116/proxy  ');
  await until(select('id-server') + '.getAttribute("aria-invalid") === null');
  await fill('relay-server', 'new-relay.example.test:21117');
  await fill('server-key', 'not-a-public-key');
  await click('id-server-save');
  assert.ok(await evaluate(`Boolean(${serverDialog})`));
  assert.equal(await evaluate(select('server-key') + '.getAttribute("aria-invalid")'), 'true');
  assert.equal(await evaluate(`document.activeElement === ${select('server-key')}`), true);
  assert.equal(await evaluate(profile + '.idServer'), '');
  assert.equal(await evaluate(requests + '.length'), 0);
  const publicKey = Buffer.alloc(32, 1).toString('base64');
  await fill('server-key', publicKey);
  await click('id-server-save');
  await until(passwordDialog);
  assert.equal(await evaluate(serverDialog), null);
  assert.equal(await evaluate(select('settings-sidebar')), null);
  assert.match(await evaluate(passwordDialog + '.textContent.replace(/\\s/g, "")'), /123456789/);
  await until(`${profile}.idServer === 'new-id.example.test:21116'`);
  assert.equal(await evaluate(`'idServer' in ${prefs} || 'serverKey' in ${prefs}`), false);
  assert.ok(!(await evaluate("localStorage.getItem('rd_web_vault_v1')")).includes('new-id.example.test'));
  await checkFocusTrap(passwordDialog, 'password-confirm-connect');
  await key('Escape');
  await until(passwordDialog + ' === null');
  assert.equal(await evaluate(requests + '.length'), 0);
  await click('connect');
  await until(passwordDialog);
  await fill('password', 'first-test-password');
  await click('password-confirm-connect');
  await until(requests + '.length === 1');
  const first = await evaluate(requests + '[0]');
  assert.deepEqual([first.peerId, first.idServer, first.relayServer, first.key],
    ['123456789', 'new-id.example.test:21116', 'new-relay.example.test:21117', publicKey]);
  console.log('Validated setup: malformed keys cannot save; saving valid settings opens the password prompt and sends the new target/server/key.');

  await evaluate("window.replyConnectionError('Wrong Password')");
  await until(select('error-action-password'));
  await until(passwordDialog);
  await key('Escape');
  await until(passwordDialog + ' === null');
  await click('error-action-password');
  await until(passwordDialog);
  assert.equal(await evaluate(select('password') + '.value'), '');
  await key('Escape');
  await until(passwordDialog + ' === null');
  await fill('peer-id', '987654321');
  await until(select('error-action-password') + ' === null');
  await click('connect');
  await until(passwordDialog);
  assert.match(await evaluate(passwordDialog + '.textContent.replace(/\\s/g, "")'), /987654321/);
  await fill('password', 'second-test-password');
  await click('password-confirm-connect');
  await until(requests + '.length === 2');
  assert.equal(await evaluate(requests + '[1].peerId'), '987654321');
  assert.equal(await evaluate(requests + '[1].password'), 'second-test-password');
  await evaluate("window.replyConnectionError('ID does not exist')");
  await until(select('error-action-retry'));
  await fill('peer-id', '456789123');
  await until(select('error-action-retry') + ' === null');
  await click('connect');
  await until(passwordDialog);
  await click('password-confirm-connect');
  await until(requests + '.length === 3');
  assert.equal(await evaluate(requests + '[2].peerId'), '456789123');
  console.log('Editing the target dismisses password and missing-ID errors before the next connection.');

  const rawDiagnostic = 'Host diagnostic: instance-42 failed at <internal-step>';
  await evaluate(`window.replyConnectionError(${JSON.stringify(rawDiagnostic)})`);
  await until(select('error-info-toggle'));
  assert.ok(!(await evaluate(select('detail') + '.textContent')).includes(rawDiagnostic));
  assert.equal(await evaluate(select('error-technical-details')), null);
  await evaluate(select('error-info-toggle') + '.click()');
  await until(select('error-technical-details'));
  assert.ok((await evaluate(select('error-technical-details') + '.textContent')).includes(rawDiagnostic));
  console.log('Unknown host errors: localized guidance is primary and raw details remain collapsed until expanded.');

  const switchHomeStyle = async style => {
    await click('mobile-open-settings');
    await click('settings-tab-general');
    assert.equal(await evaluate(`${select('settings-home-style')}.closest('details')`), null);
    assert.ok(await evaluate(`${select('settings-language-select')}.closest('.settings-option-row').nextElementSibling.contains(${select('settings-home-style')})`));
    await click('settings-home-style');
    const otherStyle = "document.querySelector('[role=listbox] [role=option][aria-selected=false]')";
    await until(otherStyle);
    await evaluate(otherStyle + '.click()');
    await until(`localStorage.getItem('rd_web_home_style') === '${style}'`);
  };
  await switchHomeStyle('windows');
  assert.equal(await evaluate(disclosureOpen('settings-system-style')), false);
  await click('settings-system-style');
  await until(disclosureOpen('settings-desktop-wallpaper'));
  assert.ok(await evaluate(`${select('settings-desktop-wallpaper')}.getBoundingClientRect().height > 0`));
  await click('settings-tab-general');
  await click('settings-local-data');
  await until(disclosureOpen('settings-local-data'));
  await checkDisclosureSpacing('settings-local-data');
  await closeWindowsSettings();
  await until(select('error-banner'));
  await fill('peer-id', '456789124');
  await until(select('error-banner') + ' === null');
  assert.equal(await evaluate(saver), null, 'Editing the ID after switching home styles must not start the screen saver');
  assert.ok(await evaluate(`document.activeElement === ${select('peer-id')}`));
  assert.equal(await evaluate(select('peer-id') + '.value.replace(/\\s/g, "")'), '456789124');
  await fill('peer-id', '456789123');
  await switchHomeStyle('classic');
  assert.equal(await evaluate(select('settings-desktop-wallpaper')), null);
  assert.equal(await evaluate(select('settings-system-style')), null);
  assert.ok(await evaluate(`${select('settings-theme')}.getBoundingClientRect().top < ${select('settings-opt-view-only')}.getBoundingClientRect().top`));
  for (const id of ['settings-opt-view-only', 'settings-opt-sync-clipboard']) {
    assert.ok(await evaluate(`${select('settings-security')}.contains(${select(id)}) && !${select(id)}.closest('details')`));
  }
  assert.equal(await evaluate(disclosureOpen('settings-local-data')), false);
  const hiddenInputSettings = ['settings-remote-preferences', 'settings-input', 'settings-opt-reverse-wheel',
    'settings-opt-remote-ime', 'settings-opt-modifier-mapping', 'settings-opt-auto-keyboard', 'settings-toggle-touch-mode',
    'settings-opt-swap-buttons', 'settings-opt-enlarge-cursor', 'settings-opt-follow-cursor', 'settings-opt-remote-cursor',
    'settings-trackpad-sensitivity', 'settings-trackpad-acceleration', 'settings-touch-feedback'];
  for (const id of hiddenInputSettings) assert.equal(await evaluate(select(id)), null, `${id} is no longer editable globally`);
  assert.equal(await evaluate(select('settings-opt-keep-awake')), null);
  assert.equal(await evaluate(`${select('settings-tab-general')}.getAttribute('aria-current')`), 'page');
  await click('settings-tab-display');
  await until(select('settings-quality'));
  assert.equal(await evaluate(`${select('settings-opt-keep-awake')}.closest('details')`), null);
  const keepAwake = select('settings-opt-keep-awake');
  const helpBounds = await evaluate(`${select('settings-keep-awake-help')}.getBoundingClientRect().toJSON()`);
  const awakeBeforeTip = await evaluate(`[${keepAwake}.checked, ${keepAwake}.getBoundingClientRect().top]`);
  assert.equal(await evaluate(settingsTip), null);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: helpBounds.x + helpBounds.width / 2, y: helpBounds.y + helpBounds.height / 2 });
  await until(settingsTip);
  assert.match(await evaluate(settingsTip + '.textContent'), /15/);
  const desktopTipLeft = await evaluate(settingsTip + '.getBoundingClientRect().left');
  const sidebarRight = await evaluate(select('settings-sidebar') + '.getBoundingClientRect().right');
  assert.ok(desktopTipLeft >= sidebarRight, 'Help must stay clear of the desktop sidebar');
  assert.ok(Math.abs(desktopTipLeft - helpBounds.left) <= 1, 'Desktop help should align with the start of its icon');
  assert.deepEqual(await evaluate(`[${keepAwake}.checked, ${keepAwake}.getBoundingClientRect().top]`), awakeBeforeTip);
  await key('Escape');
  await until(settingsTip + ' === null');
  // Leave the help target before the same viewport is reused for touch input.
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  assert.equal(await evaluate(`${select('settings-tab-display')}.getAttribute('aria-current')`), 'page');
  assert.ok(await evaluate(`Boolean(${keepAwake})`));
  assert.equal(await evaluate(select('settings-opt-quality-monitor')), null,
    'Connection details should open from the session toolbar');
  assert.equal(await evaluate(select('settings-home-style')), null);
  assert.ok(await evaluate(`${select('settings-fps')}.closest('section') === ${select('settings-quality')}.closest('section')`));
  assert.ok(await evaluate(`${select('settings-view')}.closest('section') === ${select('settings-follow-window')}.closest('section')`));
  assert.ok(await evaluate(`${keepAwake}.closest('section') !== ${select('settings-fps')}.closest('section') && ${keepAwake}.closest('section') !== ${select('settings-view')}.closest('section')`));
  assert.equal(await evaluate(select('settings-codec')), null);
  assert.equal(await evaluate(select('settings-opt-true-color')), null);
  await click('settings-tab-about');
  assert.ok(await evaluate(`${select('about-app-version')}.closest('.rd-info-row').nextElementSibling.contains(${select('about-app-build-time')})`));
  await click('settings-tab-general');
  await click('settings-local-data');
  await until(disclosureOpen('settings-local-data'));
  await click('settings-tab-display');
  await click('settings-tab-general');
  assert.equal(await evaluate(disclosureOpen('settings-local-data')), true, 'Returning restores the open group');
  await key('Escape');
  await until(`!${disclosureOpen('settings-local-data')}`);
  assert.ok(await evaluate(`document.activeElement === ${select('settings-local-data')}`));
  // A keyboard-only desktop has no fine pointer but still needs initial input focus.
  await evaluate(`const desktopMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = query => desktopMatchMedia(
      query === '(pointer: fine)' ? 'not all' : query === '(pointer: none)' ? 'all' : query
    );`);
  await click('settings-tab-network');
  const settingsToken = select('settings-gateway-token-edit');
  const webRtcMode = select('settings-webrtc-mode');
  await until(select('gateway-webrtc-status'));
  const serverSettings = select('open-id-server-dialog');
  assert.match(await evaluate(serverSettings + '.textContent'), /Server settings|服务器设置/i);
  await click('open-id-server-dialog');
  await until(`document.activeElement === ${select('id-server')}`);
  await key('Tab');
  await until(`document.activeElement === ${select('relay-server')}`);
  await key('Escape');
  await until(`document.activeElement === ${serverSettings}`);
  assert.equal(await evaluate(settingsToken), null, 'No login is needed before the gateway enables authentication');
  await evaluate(`window.healthResponse = () => Response.json({ authRequired: true, webRtcEnabled: false });
    const previousFetch = window.fetch;
    window.statusChecks = [];
    window.fetch = (input, options) => {
      if (input === '/api/health' || input === '/api/auth/status') {
        window.statusChecks.push([input, options?.method, options?.body == null, options?.credentials, options?.cache, options?.redirect]);
      }
      if (input !== '/api/auth/status') return previousFetch(input, options);
      return new Promise(resolve => { window.finishAuth = () => {
        window.fetch = previousFetch;
        resolve(Response.json({ authRequired: true, authenticated: false }));
      } });
    };`);
  await click('gateway-health-recheck');
  await until('window.finishAuth');
  assert.deepEqual(await evaluate('window.statusChecks'), [
    ['/api/health', 'POST', true, 'same-origin', 'no-store', 'error'],
    ['/api/auth/status', 'POST', true, 'same-origin', 'no-store', 'error'],
  ], 'Status checks must avoid cached GET responses, including redirects');
  assert.match(await evaluate(select('gateway-session-status') + '.textContent'), /checking|正在检查/i);
  assert.equal(await evaluate(select('settings-gateway-logout')), null, 'Do not offer sign-out until the cookie is verified');
  await evaluate('window.finishAuth()');
  await until(settingsToken);
  assert.ok(await evaluate(`[${settingsToken}, ${select('settings-toggle-direct-ip')}, ${webRtcMode}]
    .every(control => control.offsetWidth && !control.closest('details'))`), 'Network options are always visible');
  const tokenInput = select('settings-gateway-token');
  const gatewayDialog = select('settings-gateway-dialog');
  assert.ok(await evaluate(`${settingsToken}.matches('.rd-network-action-row[aria-haspopup=dialog]')`));
  await click('settings-gateway-token-edit');
  await until(`document.activeElement === ${tokenInput}`);
  await evaluate('window.matchMedia = desktopMatchMedia');
  assert.ok(await evaluate(`${gatewayDialog}.contains(${tokenInput}) && ${select('connection-panel')}.inert`));
  await fill('settings-gateway-token', 'pending-login');
  await checkFocusTrap(gatewayDialog, 'settings-gateway-token-save');
  await evaluate(`(() => {
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (url !== '/api/auth/login') return original(url, options);
      window.fetch = original;
      window.loginSignal = options.signal;
      return new Promise(resolve => { window.finishLogin = () => resolve(Response.json({ authenticated: true })); });
    };
  })()`);
  await click('settings-gateway-token-save');
  await until('window.finishLogin');
  assert.ok(await evaluate(`!${select('settings-gateway-token-cancel')}.disabled`));
  await click('settings-gateway-token-cancel');
  await until(`window.loginSignal.aborted && document.activeElement === ${settingsToken}`);
  await evaluate('window.finishLogin()');
  await delay(50);
  assert.ok(await evaluate(`${settingsToken} && !${tokenInput}`), 'Cancelled login must ignore a late success');
  await click('settings-gateway-token-edit');
  await fill('settings-gateway-token', 'unsaved-draft');
  await key('Escape');
  await until(select('confirm-action-dialog'));
  await key('Escape');
  await until(`document.activeElement === ${tokenInput}`);
  assert.equal(await evaluate(tokenInput + '.value'), 'unsaved-draft', 'Continuing to edit keeps the draft');
  await click('settings-gateway-token-cancel');
  await click('confirm-action-submit');
  await until(`!${gatewayDialog} && document.activeElement === ${settingsToken}`);
  await click('settings-tab-display');
  await until(`${select('settings-tab-display')}.getAttribute('aria-current') === 'page'`);
  await click('settings-tab-network');
  await click('settings-gateway-token-edit');
  assert.equal(await evaluate(tokenInput + '.value'), '', 'Discarding the draft does not persist the token');
  await click('settings-gateway-token-cancel');
  assert.equal(await evaluate(select('settings-direct-wss-edit')), null);
  const healthStatus = select('gateway-webrtc-status') + '.textContent';
  await until(`/disabled|未启用/i.test(${healthStatus})`);
  await evaluate("window.healthResponse = () => new Response(null, { status: 503 })");
  await click('gateway-health-recheck');
  await until(`/could not|未能/i.test(${healthStatus})`);
  for (const invalid of [{}, { authRequired: false }, { authRequired: 'no', webRtcEnabled: false }]) {
    await evaluate(`window.healthResponse = () => Response.json(${JSON.stringify(invalid)})`);
    await click('gateway-health-recheck');
    await until(`/could not|未能/i.test(${healthStatus})`);
    assert.ok(await evaluate(`Boolean(${settingsToken})`), 'A malformed capability response must not hide the token editor');
  }
  await evaluate("window.healthResponse = () => new Promise(resolve => { window.finishHealthCheck = () => resolve(Response.json({ authRequired: true, webRtcEnabled: true })); })");
  await click('gateway-health-recheck');
  await until(`${select('gateway-health-recheck')}.disabled && /checking|正在检测/i.test(${healthStatus})`);
  await evaluate("window.finishHealthCheck()");
  await until(`${select('gateway-webrtc-status')} === null && ${select('gateway-health-recheck')} === null`);
  await evaluate("window.healthResponse = () => Response.json({ authRequired: true, webRtcEnabled: true })");
  await click('settings-webrtc-mode');
  await until('document.activeElement?.getAttribute("role") === "listbox"');
  await key('ArrowDown');
  await key('Enter');
  await until(`${prefs}.webRtcMode === 'direct' && /WebRTC direct only|仅 WebRTC 直连/.test(${webRtcMode}.textContent)`);
  await click('settings-webrtc-mode');
  await until('document.activeElement?.getAttribute("role") === "listbox"');
  await key('ArrowDown');
  await key('Enter');
  await until(`${prefs}.webRtcMode === 'turn' && /TURN/.test(${webRtcMode}.textContent)`);
  await click('open-id-server-dialog');
  await until(serverDialog);
  assert.doesNotMatch(await evaluate(select('id-server-save') + '.textContent'), /continue|继续/i);
  await until(`document.activeElement === ${select('id-server')}`);
  await evaluate(`${select('id-server')}.select()`);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', text: 'a' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA' });
  assert.equal(await evaluate(select('id-server') + '.value'), 'a', 'IdServerModal opened from Settings must accept real keyboard input');
  await fill('id-server', 'ordinary-settings.example.test:21116');
  await fill('server-key', '');
  await fill('settings-direct-wss-input', 'https://proxy.example.test?invalid');
  await click('id-server-save');
  await until(`${wssInput}?.getAttribute('aria-invalid') === 'true'`);
  assert.equal(await evaluate(profile + '.idServer'), 'new-id.example.test:21116', 'Invalid WSS must block the whole save');
  await fill('settings-direct-wss-input', ' https://proxy.example.test/ws/id ');
  await click('force-relay');
  await click('id-server-save');
  await until(serverDialog + ' === null');
  await until(`${profile}.idServer === 'ordinary-settings.example.test:21116'`);
  assert.ok(await evaluate(`(() => {
    const rows = ${serverSettings}.parentElement.querySelectorAll('.rd-network-action-row');
    return rows.length === 2 && rows[0] === ${serverSettings} && rows[1] === ${settingsToken};
  })()`), 'Saving WSS keeps a single server settings entry alongside the gateway');
  assert.equal(await evaluate(profile + '.serverKey'), '');
  assert.ok(await evaluate(`${webRtcMode}.disabled && /Off|关闭/.test(${webRtcMode}.textContent) && ${prefs}.webRtcMode === 'turn'`),
    'Forced relay disables WebRTC without changing the saved preference');
  assert.equal(await evaluate(passwordDialog), null);
  assert.equal(await evaluate(requests + '.length'), 3, 'Saving ordinary settings must not start a connection');
  await click('open-id-server-dialog');
  await until(`${wssInput}?.value === 'wss://proxy.example.test'`);
  await fill('id-server', 'cancelled-edit.example.test');
  await until(wssInput + '.value === ""');
  await fill('settings-direct-wss-input', 'https://cancelled.example.test');
  await key('Escape');
  await until(serverDialog + ' === null');
  assert.equal(await evaluate(profile + '.idServer'), 'ordinary-settings.example.test:21116');
  assert.equal(await evaluate(`document.activeElement === ${select('open-id-server-dialog')}`), true);
  await click('open-id-server-dialog');
  await until(`${wssInput}?.value === 'wss://proxy.example.test'`);
  await fill('server-key', publicKey);
  await until(wssInput + '.value === ""');
  assert.match(await evaluate(wssInput + '.placeholder'), /gateway|网关/i);
  await fill('server-key', '');
  await until(`${wssInput}.value === 'wss://proxy.example.test'`);
  await fill('settings-direct-wss-input', '');
  await click('force-relay');
  await click('id-server-save');
  await until(`${serverDialog} === null && !${webRtcMode}.disabled && /TURN/.test(${webRtcMode}.textContent)`);
  await until(`Object.keys(${profile}.directWssProfiles.addresses).length === 0`);
  console.log('Server settings preserve WebRTC preferences and scope WSS addresses to the saved server and key.');
  await emulatePhone(740);
  await until("document.querySelector('.rd-mobile-settings .rd-mobile-topbar')");
  assert.ok(await evaluate(`${select('open-id-server-dialog')}.textContent.includes('ordinary-settings.example.test')`));
  async function checkMobileSettingsDialog(dialog, actionId) {
    await until(dialog);
    assert.ok(await evaluate(`(() => {
      const form = ${dialog};
      const { top, bottom, left, right } = form.getBoundingClientRect();
      const title = form.querySelector('h2');
      const content = form.querySelector('[data-dialog-scroll]') ?? title;
      const [cancel, submit] = form.querySelectorAll('footer button');
      const a = cancel.getBoundingClientRect(), b = submit.getBoundingClientRect();
      return left > 0 && top > 0 && Math.abs(left + right - innerWidth) <= 1 &&
        Math.abs(top + bottom - innerHeight) <= 1 && getComputedStyle(title).textAlign === 'center' &&
        !form.querySelector('button:not(footer button, [data-dialog-scroll] button)') &&
        document.activeElement === cancel && submit === ${select(actionId)} &&
        a.top >= content.getBoundingClientRect().bottom && a.top === b.top && a.right < b.left &&
        a.height >= 44 && b.height >= 44 && Math.abs(a.width - b.width) <= 1;
    })()`), actionId + ' should share the centered mobile layout with focus on Cancel and equal bottom actions');
  }
  await click('settings-gateway-token-edit');
  await checkMobileSettingsDialog(gatewayDialog, 'settings-gateway-token-save');
  const confirm = select('confirm-action-dialog');
  await fill('settings-gateway-token', 'mobile-draft');
  await click('settings-gateway-token-cancel');
  await checkMobileSettingsDialog(confirm, 'confirm-action-submit');
  assert.equal(await evaluate(gatewayDialog), null, 'The mobile confirmation replaces the sign-in form');
  await key('Escape');
  await until(`!${confirm} && ${tokenInput}?.value === 'mobile-draft' && document.activeElement === ${tokenInput}`);
  await click('settings-gateway-token-cancel');
  await click('confirm-action-submit');
  await until(`!${gatewayDialog} && document.activeElement === ${settingsToken}`);
  await click('open-id-server-dialog');
  await checkMobileSettingsDialog(serverDialog, 'id-server-save');
  for (const field of ['id-server', 'relay-server', 'server-key', 'settings-direct-wss-input', 'force-relay']) {
    assert.ok(await evaluate(`${serverDialog}.contains(${select(field)})`), field + ' belongs in Server settings');
  }
  await evaluate(`${wssInput}.focus(); document.documentElement.style.setProperty('--kb', '320px')`);
  await until(`(() => {
    const dialog = ${serverDialog}.getBoundingClientRect();
    const save = ${select('id-server-save')}.getBoundingClientRect();
    const field = ${wssInput}.getBoundingClientRect();
    return document.activeElement === ${wssInput} && dialog.bottom < innerHeight - 320 &&
      field.top >= dialog.top && field.bottom <= save.top && save.bottom <= dialog.bottom;
  })()`);
  await evaluate("document.documentElement.style.removeProperty('--kb')");
  await key('Escape');
  await until(serverDialog + ' === null');
  const applySystemTheme = async theme => {
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
    await until(`document.documentElement.dataset.theme === '${theme}'`);
  };
  await applySystemTheme('dark');
  const webRtcHelp = select('settings-webrtc-help');
  const webRtcBeforeTip = await evaluate(webRtcMode + '.textContent');
  const webRtcHelpBounds = await evaluate(`${webRtcHelp}.scrollIntoView({ block: 'nearest' }); ${webRtcHelp}.getBoundingClientRect().toJSON()`);
  const touchCenter = { x: webRtcHelpBounds.x + webRtcHelpBounds.width / 2, y: webRtcHelpBounds.y + webRtcHelpBounds.height / 2 };
  await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touchCenter] });
  await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await until(settingsTip);
  assert.match(await evaluate(settingsTip + '.textContent'), /WebRTC/);
  assert.equal(await evaluate(webRtcMode + '.textContent'), webRtcBeforeTip, 'Tapping help must preserve the WebRTC mode');
  assert.equal(await evaluate(webRtcMode + '.getAttribute("aria-expanded")'), 'false');
  assert.ok(await evaluate(`(() => {
    const { left, right, top, bottom } = ${settingsTip}.getBoundingClientRect();
    return left >= 0 && right <= window.innerWidth && top >= 0 && bottom <= window.innerHeight;
  })()`), 'Mobile help should fit inside the viewport');
  assert.equal(await evaluate(`getComputedStyle(${settingsTip}).backgroundColor`), 'rgb(48, 52, 58)');
  assert.equal(await evaluate(`getComputedStyle(${settingsTip}).borderTopColor`), 'rgb(98, 106, 117)');
  assert.equal(await evaluate(`getComputedStyle(${settingsTip}).color`), 'rgb(193, 202, 214)');
  await applySystemTheme('light');
  assert.equal(await evaluate(`getComputedStyle(${settingsTip}).backgroundColor`), 'rgb(255, 255, 255)');
  await key('Escape');
  await until(settingsTip + ' === null');
  await applySystemTheme('dark');
  await click('settings-webrtc-mode');
  const mobileList = 'document.querySelector("[role=listbox]")';
  await until(mobileList);
  assert.equal(await evaluate(`getComputedStyle(${mobileList}).backgroundColor`), 'rgb(48, 52, 58)');
  assert.equal(await evaluate(`getComputedStyle(${mobileList}).borderTopColor`), 'rgb(98, 106, 117)');
  assert.ok(await evaluate(`[...${mobileList}.querySelectorAll('[role=option]')].every(option => option.getBoundingClientRect().height >= 44)`));
  await applySystemTheme('light');
  assert.equal(await evaluate(`getComputedStyle(${mobileList}).backgroundColor`), 'rgb(255, 255, 255)');
  await key('Escape');
  await until(mobileList + ' === null');
  assert.equal(await evaluate(webRtcMode + '.textContent'), webRtcBeforeTip, 'Inspecting the floating controls must not change settings');
  await click('settings-tab-general');
  for (const id of hiddenInputSettings) assert.equal(await evaluate(select(id)), null, `${id} stays hidden on mobile`);
  for (const id of ['settings-home-style', 'settings-opt-privacy-mode', 'settings-opt-view-only', 'settings-opt-sync-clipboard']) {
    assert.ok(await evaluate(`${select(id)}.closest('.settings-option-row').getBoundingClientRect().height >= 44`));
  }
  await click('settings-tab-display');
  await until(select('settings-opt-keep-awake'));
  assert.ok(await evaluate(`${select('settings-opt-keep-awake')}.closest('.settings-option-row').getBoundingClientRect().height >= 44`));
  await click('settings-tab-general');
  assert.ok(await evaluate(`${select('settings-security')}.contains(${select('settings-opt-sync-clipboard')}) && !${select('settings-opt-sync-clipboard')}.closest('details')`));
  const vaultDialog = select('vault-modal');
  await click('settings-vault-section');
  await click('settings-vault-change-password');
  await checkMobileSettingsDialog(vaultDialog, 'vault-submit');
  for (const id of ['vault-current-password', 'vault-password', 'vault-confirm-password']) await checkAutofillOff(id);
  await click('vault-submit');
  await until(`${select('vault-error')} && document.activeElement === ${select('vault-current-password')}`);
  await key('Escape');
  await until(`!${vaultDialog} && document.activeElement === ${select('settings-vault-change-password')}`);
  for (const id of ['settings-local-data', 'settings-clear-passwords', 'settings-reset-prefs']) {
    assert.equal(await evaluate(select(id)), null);
  }
  const privacySwitch = select('settings-opt-privacy-mode');
  assert.ok(await evaluate(`${select('settings-security')}.contains(${privacySwitch}) && !${privacySwitch}.checked`));
  await click('settings-opt-privacy-mode');
  await until("JSON.parse(localStorage.getItem('rd_web_display_prefs')).mobilePrivacyMode === true");
  const resetVaultButton = select('settings-vault-reset');
  assert.match(await evaluate(resetVaultButton + '.textContent.trim()'), /^(重置|Reset)$/);
  await click('settings-vault-reset');
  await until(`${confirm}?.open`);
  await checkMobileSettingsDialog(confirm, 'confirm-action-submit');
  assert.equal(await evaluate(secretCount), 1);
  await key('Escape');
  await until(`${confirm} === null`);
  assert.equal(await evaluate(secretCount), 1);
  assert.ok(await evaluate(privacySwitch + '.checked'));
  const serverBefore = await evaluate(profile + '.idServer');
  await evaluate(`(() => {
    ${select('settings-theme')}.click();
  })()`);
  await until(`document.querySelector('[role="listbox"]')`);
  await evaluate(`document.querySelector('[role="listbox"] [role="option"]:nth-child(2)').click()`);
  await until("localStorage.getItem('rd_web_theme') === 'dark'");
  const clipboard = select('settings-opt-sync-clipboard');
  assert.match(await evaluate(`document.getElementById(${clipboard}.getAttribute('aria-describedby')).textContent`), /后续连接|future connections/i);
  await click('settings-opt-sync-clipboard');
  await until(`${clipboard}.checked`);
  assert.equal(await evaluate("JSON.parse(localStorage.getItem('rd_web_display_prefs')).clipboardSyncEnabled"), true);
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 850, deviceScaleFactor: 1, mobile: false });
  await until(select('settings-local-data'));
  assert.equal(await evaluate(privacySwitch), null);
  await click('settings-local-data');
  await checkDisclosureSpacing('settings-local-data');
  await click('settings-reset-prefs');
  await until(`${confirm}?.open`);
  assert.equal(await evaluate(`${clipboard}.checked`), true, 'opening confirmation must not reset preferences');
  await key('Escape');
  await until(`${confirm} === null`);
  assert.equal(await evaluate(`${clipboard}.checked`), true, 'cancelling must keep preferences');
  await click('settings-reset-prefs');
  await until(`${confirm}?.open`);
  await click('confirm-action-submit');
  await until(`${confirm} === null && !${clipboard}.checked`);
  assert.equal(await evaluate("localStorage.getItem('rd_web_theme')"), 'system', 'reset must restore theme preference');
  assert.equal(await evaluate(prefs + '.webRtcMode'), 'auto', 'reset must restore automatic WebRTC selection');
  assert.equal(await evaluate(secretCount), 1, 'reset must keep saved passwords');
  const displayBefore = await evaluate("localStorage.getItem('rd_web_display_prefs')");
  await click('settings-clear-passwords');
  await until(`${confirm}?.open`);
  assert.equal(await evaluate(secretCount), 1, 'opening confirmation must not clear passwords');
  await evaluate(`${confirm}.querySelector('footer button').click()`);
  await until(`${confirm} === null`);
  assert.equal(await evaluate(secretCount), 1, 'cancelling must keep the password');
  const clearButton = select('settings-clear-passwords');
  const clearRow = `${clearButton}.closest('.settings-option-row')`;
  const clearNotice = `${clearRow}.querySelector('[role=status]')?.textContent`;
  const clearError = `${clearRow}.querySelector('[role=alert]')?.textContent`;
  await evaluate(`window.testVault.clearPasswords = () => new Promise((_, reject) => {
    window.failClear = () => reject(new DOMException('Storage unavailable', 'QuotaExceededError'));
  })`);
  await click('settings-clear-passwords');
  await until(`${confirm}?.open`);
  await click('confirm-action-submit');
  await until(`${clearButton}.disabled && ${clearButton}.ariaBusy === 'true'`);
  assert.ok(!await evaluate(clearNotice), 'A pending write cannot report that passwords were cleared');
  await evaluate('delete window.testVault.clearPasswords; window.failClear(); delete window.failClear');
  await until(`!${clearButton}.disabled && ${clearError}`);
  assert.ok(!await evaluate(clearNotice), 'A failed write shows an error without a success message');
  assert.equal(await evaluate(secretCount), 1);
  await click('settings-clear-passwords');
  await until(`${confirm}?.open`);
  await click('confirm-action-submit');
  await until(`${clearButton}.disabled && ${clearNotice}`);
  assert.ok(!await evaluate(clearError));
  assert.equal(await evaluate(secretCount), 0);
  assert.equal(await evaluate("localStorage.getItem('rd_web_display_prefs')"), displayBefore);
  assert.equal(await evaluate(profile + '.idServer'), serverBefore);
  console.log('Desktop data settings: both operations require confirmation; cancel and preserved data verified.');
  await cdp('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' });
  await emulatePhone(740);
  await until(`${privacySwitch} && !${privacySwitch}.checked`);
  await click('settings-tab-about');
  await until(select('about-app-version'));
  assert.equal(await evaluate(select('about-app-version') + '.textContent'), pkg.version);
  assert.ok(await evaluate(`${select('about-app-version')}.closest('.rd-info-row').nextElementSibling.contains(${select('about-app-build-time')})`));
  assert.equal(await evaluate(disclosureOpen('about-detected-codecs')), false);
  await click('about-env-card');
  await until(disclosureOpen('about-detected-codecs'));
  await checkDisclosureSpacing('about-env-card');
  const buildTime = select('about-app-build-time');
  const timestamp = await evaluate(buildTime + '.dateTime');
  assert.equal(new Date(timestamp).toISOString(), timestamp);
  // The page follows the browser language (English on CI runners, Chinese on a zh desktop),
  // so format the expectation in the page with its active language and the overridden zone.
  assert.equal(await evaluate(buildTime + '.textContent'), await evaluate(`new Intl.DateTimeFormat(document.documentElement.lang, {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai',
  }).format(new Date(${JSON.stringify(timestamp)}))`));

  // Logs are exported as JSON from the About diagnostics group.
  const openAboutDiagnostics = async () => {
    await click('settings-tab-about');
    await until(select('about-app-version'));
    assert.equal(await evaluate(select('settings-tab-logs')), null, 'Logs must not appear as a standalone sidebar tab');
    assert.equal(await evaluate(disclosureOpen('error-log')), false, 'Logs should remain collapsed by default');
    await click('about-env-card');
    await until(disclosureOpen('error-log'));
    assert.equal(await evaluate(`${select('error-log')}.querySelectorAll('li').length`), 0, 'Logs section must only export JSON without rendering entries');
  };
  const captureExportedLog = async (minimumEntries = 1) => {
    await evaluate(`(() => {
      window.exportedErrorLog = '';
      if (!window.__hookedLogExport) {
        window.__hookedLogExport = true;
        const create = URL.createObjectURL.bind(URL);
        URL.createObjectURL = blob => {
          window.exportedErrorLog = blob.text();
          return create(blob);
        };
        // LogSettings clicks a detached anchor, so document listeners never see it.
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          if (this.download.startsWith('rustdesk-web-log-')) return;
          return click.call(this);
        };
      }
    })()`);
    await until(`!${select('export-error-log')}.disabled`);
    await click('export-error-log');
    // The button stays enabled while the log refreshes. Inspect the intercepted
    // export until it includes the new batch, without saving a file.
    for (let attempt = 0; attempt < 60; attempt++) {
      const json = await evaluate('window.exportedErrorLog');
      if (json && JSON.parse(json).entries.length >= minimumEntries) return json;
      await delay(50);
      await evaluate(`${select('export-error-log')}.click()`);
    }
    assert.fail(`Log export never reached ${minimumEntries} entries`);
  };

  await cdp('Page.reload');
  await unlockScreen(evaluate, until);
  await click('mobile-open-settings');
  await openAboutDiagnostics();
  const log = select('error-log');
  const exported = await captureExportedLog();
  const parsedExport = JSON.parse(exported);
  assert.ok(parsedExport.entries.some(entry => entry.failure?.code === 'PASSWORD_INVALID'));
  assert.ok(parsedExport.entries.some(entry => entry.httpStatus === 503));
  assert.ok(parsedExport.entries.some(entry => entry.failure?.code === 'PEER_NOT_FOUND'));
  for (const privateValue of [rawDiagnostic, 'first-test-password', 'second-test-password', '123456789']) {
    assert.ok(!exported.includes(privateValue));
  }
  await evaluate(`(async () => {
    const { recordIssue } = await import('/src/lib/errorLog.ts');
    await Promise.all(Array.from({length: 305}, () => recordIssue('logRuntime', new TypeError('private content'))));
  })()`);
  const exportedCapped = JSON.parse(await captureExportedLog(300));
  assert.equal(exportedCapped.entries.length, 300);
  console.log('About diagnostics can export safe JSON without rendering entries and retain at most 300 records.');

  const blockedDb = await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: "Object.defineProperty(window, 'indexedDB', {get() { throw new DOMException('private content', 'SecurityError'); }});",
  });
  await cdp('Page.reload');
  await unlockScreen(evaluate, until);
  await click('mobile-open-settings');
  await openAboutDiagnostics();
  await evaluate(`window.dispatchEvent(new ErrorEvent('error', {error: new TypeError('private runtime message')}));
    window.dispatchEvent(new PromiseRejectionEvent('unhandledrejection', {promise: Promise.resolve(), reason: new RangeError('private rejection')}))`);
  const exportedTemp = await captureExportedLog(2);
  assert.ok(exportedTemp.includes('TypeError') && exportedTemp.includes('RangeError'));
  assert.ok(!exportedTemp.includes('private'));
  assert.ok(await evaluate(`Boolean(${log}.querySelector('[role=status]'))`));
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: blockedDb.identifier });

  await click('settings-tab-general');
  await click('settings-vault-reset');
  await until(`${confirm}?.open`);
  assert.ok(await evaluate("!!localStorage.getItem('rd_web_vault_v1')"));
  await click('confirm-action-submit');
  await until(select('settings-vault-setup'));
  assert.equal(await evaluate("localStorage.getItem('rd_web_vault_v1')"), null);
  assert.ok(await evaluate(resetVaultButton + '.disabled'));

  const fileVault = await encryptedVault({
    idServer: 'current.example.test', peerId: '123456789',
    devices: [{
      key: 'direct:127.0.0.1:21119', mode: 'direct', host: '127.0.0.1', port: '21119',
      hostname: 'Files host', platform: 'Linux', favorite: false, lastConnectedAt: Date.now(),
    }],
  });
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    if (location.protocol === 'http:') {
      localStorage.setItem('rd_web_prefs', JSON.stringify({ directIpEnabled: true }));
      localStorage.setItem('rd_web_vault_v1', ${JSON.stringify(fileVault)});
    }
  ` });
  const rtcSeed = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    performance.setResourceTimingBufferSize(1000);
    window.healthResponse = () => Response.json({ authRequired: false, webRtcEnabled: true });
  ` });
  await cdp('Page.reload');
  await unlockScreen(evaluate, until);
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: rtcSeed.identifier });
  await click('device-menu-btn');
  await click('device-menu-files');
  await until(passwordDialog);
  await fill('password', 'wrong-file-password');
  await click('remember-password');
  await click('password-confirm-connect');
  await until(requests + '.length === 1');
  await evaluate("window.replyConnectionError('Wrong Password')");
  await until(passwordDialog + '?.querySelector("[role=alert]")');
  assert.equal(await evaluate(select('password') + '.value'), '');
  assert.equal(await evaluate(secretCount), 0);
  await fill('password', 'correct-file-password');
  await click('password-confirm-connect');
  await until(requests + '.length === 2');
  await evaluate("window.replyConnectionError('Invalid gateway token')");
  await until(select('gateway-token'));
  assert.equal(await evaluate(select('password') + '.value'), 'correct-file-password');
  await fill('gateway-token', 'one-time-file-token');
  await click('password-confirm-connect');
  await until(requests + '.length === 3');
  assert.ok(await evaluate(requests + ".every(r => r.fileTransfer === true && r.mode === 'direct' && r.host === '127.0.0.1' && r.port === 21119)"));
  assert.deepEqual(await evaluate('window.loginRequests'), ['one-time-file-token']);
  assert.ok(await evaluate(requests + '.every(r => !("token" in r))'));
  await evaluate('window.replyFileLogin()');
  await until(select('file-transfer-path') + '?.textContent === "/tmp"');
  await click('file-transfer-close');
  await until(select('file-transfer-panel') + ' === null');
  await until(secretCount + ' === 1');
  await click('device-menu-btn');
  await click('device-menu-files');
  await until(requests + '.length === 4');
  assert.equal(await evaluate(requests + '.at(-1).password'), 'correct-file-password');
  assert.deepEqual(await evaluate('window.loginRequests'), ['one-time-file-token']);
  assert.ok(await evaluate(requests + '.every(r => !("token" in r))'));
  assert.equal(await evaluate(passwordDialog), null);
  console.log('Standalone file login: direct target, password correction, gateway token retry, and verified credential reuse.');

  const loaded = path => `performance.getEntriesByType('resource').some(entry => new URL(entry.name).pathname === '/src/lib/${path}.ts')`;
  assert.equal(await evaluate(loaded('webrtc/session')), false, 'Idle and IP connections must skip the native session');
  assert.equal(await evaluate(loaded('webrtc/connect')), false, 'A WebRTC-capable gateway alone must not trigger a preload');
  await click('connect');
  await until(passwordDialog);
  await until(`${loaded('webrtc/session')} && ${loaded('webrtc/connect')}`);
  assert.equal(await evaluate(loaded('directWss/signaling') + ' || ' + loaded('directWss/relay')), false);
  assert.equal(await evaluate(requests + '.length'), 4, 'Preparing the ID transport must not dial before login');
  console.log('WebRTC loads only after requesting an eligible ID connection, while the password prompt is open.');

  const wssServer = 'proxy.example.test';
  for (const forceRelay of [true, false]) {
    const vault = await encryptedVault({
      idServer: wssServer, peerId: '123456789', forceRelay,
      directWssProfiles: { addresses: { [JSON.stringify([wssServer, 21116, ''])]: 'wss://' + wssServer } },
    });
    const seed = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      performance.setResourceTimingBufferSize(1000);
      localStorage.setItem('rd_web_vault_v1', ${JSON.stringify(vault)});
    ` });
    await cdp('Page.reload');
    await unlockScreen(evaluate, until);
    await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: seed.identifier });
    await click('connect');
    await until(passwordDialog);
    await until(loaded(forceRelay ? 'directWss/relay' : 'directWss/signaling'));
    assert.equal(await evaluate(loaded(forceRelay ? 'directWss/signaling' : 'directWss/relay')), false);
    if (forceRelay) assert.equal(await evaluate(loaded('webrtc/connect')), false);
  }

  const resetServer = 'reset.example.test';
  const resetPeer = '310202303';
  const resetVault = await encryptedVault({ idServer: resetServer, peerId: resetPeer },
    { [passwordKey(resetPeer, resetServer)]: 'saved-before-reset' });
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    if (window === top) localStorage.setItem('rd_web_vault_v1', ${JSON.stringify(resetVault)});
  ` });
  const failedStatus = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('rd_web_prefs', JSON.stringify({ webRtcMode: 'off' }));
    window.healthResponse = () => Response.json({ authRequired: true, webRtcEnabled: true });
    window.authChecks = 0;
    const fetchBeforeFailure = window.fetch;
    window.fetch = async (input, options) => {
      if (input !== '/api/auth/status') return fetchBeforeFailure(input, options);
      window.authChecks++;
      if (window.cookieValid === undefined) return new Response(null, { status: 503 });
      return Response.json({ authRequired: true, authenticated: window.cookieValid, persistentSessionDays: 7 });
    };
  ` });
  for (const cookieValid of [true, false, undefined]) {
    await cdp('Page.reload');
    await unlockScreen(evaluate, until);
    await click('mobile-open-settings');
    await click('settings-tab-network');
    await until(`/状态未知|Status unknown/i.test(${select('gateway-session-status')}?.textContent)`);
    assert.ok(await evaluate(`!!${select('gateway-health-recheck')} && !${settingsToken} && !${select('settings-gateway-logout')}`));
    if (cookieValid === false) {
      // A failed manual recheck must preserve sign-out without trusting a stale cookie.
      await evaluate(`window.cookieValid = true;
        window.healthResponse = () => Response.json({ authRequired: true, webRtcEnabled: false })`);
      await click('gateway-health-recheck');
      await until(select('settings-gateway-logout'));
      await evaluate('window.cookieValid = undefined');
      await click('gateway-health-recheck');
      await until(`/状态未知|Status unknown/i.test(${select('gateway-session-status')}?.textContent)`);
      assert.ok(await evaluate(`!!${select('settings-gateway-logout')} && !${settingsToken}`));
    }
    const checksBeforeConnect = await evaluate('window.authChecks');
    await evaluate('window.cookieValid = ' + cookieValid);
    await click('mobile-settings-back');
    await click('connect');
    if (cookieValid) {
      await until(requests + '.length === 1');
      assert.equal(await evaluate(passwordDialog), null, 'A recovered cookie needs no extra prompt');
    } else {
      await until(select('gateway-token'));
      assert.equal(await evaluate(requests + '.length'), 0, 'Do not send a saved password before confirming access');
    }
    assert.equal(await evaluate('window.authChecks'), checksBeforeConnect + 1, 'Only one automatic recheck per attempt');
  }
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: failedStatus.identifier });
  console.log('A failed gateway status check keeps WebRTC available and retries before requesting a token.');

  const connectBeforeReset = async () => {
    await cdp('Page.reload');
    await unlockScreen(evaluate, until);
    await click('connect');
    await until(requests + '.length === 1');
    assert.equal(await evaluate(requests + '[0].password'), 'saved-before-reset');
  };

  await connectBeforeReset();
  await evaluate("window.replyConnectionError('Invalid gateway token')");
  await click('error-action-password');
  await until(select('gateway-token'));
  assert.equal(await evaluate(select('password') + '.value'), 'saved-before-reset');
  await fill('gateway-token', 'draft-token');
  // An about:blank frame shares storage but generates a real storage event in the parent.
  await evaluate(`navigator.locks.request('rd_web_vault_v1', () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    frame.contentWindow.localStorage.removeItem('rd_web_vault_v1');
    frame.remove();
  })`);
  await until(`${select('peer-id')}?.value === '' && !${select('screen-lock-now')}`);
  assert.equal(await evaluate(passwordDialog), null);
  assert.equal(await evaluate(select('password')), null);
  assert.equal(await evaluate(select('gateway-token')), null);
  assert.equal(await evaluate(requests + '.length'), 1);
  console.log('Reset in a second document discards the login dialog, target, decrypted password and token.');

  await connectBeforeReset();
  await evaluate(`window.replyConnectionError('DNS lookup failed for "${resetServer}"')`);
  await until(select('error-action-retry'));
  assert.ok((await evaluate(select('error-banner') + '.innerText')).includes(resetServer));
  await click('screen-lock-now');
  await click('screen-lock-reset');
  await click('confirm-action-submit');
  await until(`${select('peer-id')}?.value === '' && !${select('screen-lock-now')}`);
  assert.equal(await evaluate("localStorage.getItem('rd_web_vault_v1')"), null);
  assert.equal(await evaluate(select('error-action-retry')), null);
  assert.equal(await evaluate(select('error-banner')), null);
  assert.ok(!(await evaluate('document.body.innerText')).includes(resetServer));
  console.log('Reset from the lock screen removes the previous DNS error, hostname and retry action.');
  assert.deepEqual(exceptions, [], JSON.stringify(exceptions));
  console.log('Ordinary settings: optional empty key saves without connecting, while Escape cancels later edits and restores focus.');
} finally {
  socket.close();
  const closed = await fetch(`${debuggerUrl}/json/close/${tab.id}`);
  assert.ok(closed.ok, 'Chrome must allow closing the test tab');
}
