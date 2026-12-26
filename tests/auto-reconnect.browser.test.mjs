import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runBrowserFixture } from './browserHarness.mjs';

test('desktop login deadlines follow the active socket through cancellation, slow login and retry', async () => {
  await runBrowserFixture('tests/fixtures/mobileAutoKeyboard.tsx', {
    resultName: 'keyboardResult',
    configure: cdp => cdp('Emulation.setFocusEmulationEnabled', { enabled: true }),
    inspect: async cdp => {
      const evaluate = async expression => {
        const result = await cdp('Runtime.evaluate', { expression, returnByValue: true });
        assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
        return result.result.value;
      };
      const until = async expression => {
        for (let i = 0; i < 100; i++) {
          if (await evaluate('Boolean(' + expression + ')')) return;
          await delay(30);
        }
        assert.fail('Timed out: ' + expression);
      };
      const click = async id => {
        const button = 'document.querySelector("[data-testid=' + id + ']")';
        await until(button + ' && !' + button + '.disabled');
        await evaluate(button + '.click()');
      };
      const connect = async () => {
        await click('connect');
        await click('password-confirm-connect');
      };
      await evaluate(`(() => {
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          if (JSON.parse(data).type !== 'connect') return send.call(this, data);
          window.loginSocket = this;
          if (window.failSend) throw new Error('Connection lost before login');
          window.acceptLogin = () => send.call(this, data);
        };
        const schedule = window.setTimeout, clear = window.clearTimeout;
        window.deadlines = new Map();
        window.setTimeout = (callback, ms, ...args) => {
          const id = schedule(callback, ms, ...args);
          if (ms === 30000 || ms === 120000) deadlines.set(id, { ms, callback });
          return id;
        };
        window.clearTimeout = id => { deadlines.delete(id); clear(id); };
        window.deadline = () => [...deadlines.values()].at(-1);
      })()`);
      await connect();
      await until('window.loginSocket && deadline()?.ms === 30000');
      await evaluate('window.oldDeadline = deadline().callback');
      await click('cancel-connect');
      await until('window.__rd.state === "idle" && deadlines.size === 0');
      await connect();
      await until('loginSocket.readyState === 1 && deadline()?.ms === 30000');
      await evaluate('oldDeadline()');
      assert.equal(await evaluate('loginSocket.readyState'), 1, 'a cancelled socket cannot close its successor');
      await evaluate('window.firstDeadline = deadline().callback; hostMessage({type:"status",state:"connecting"}); firstDeadline()');
      assert.deepEqual(await evaluate('[...deadlines.values()].map(d => d.ms)'), [120000]);
      await evaluate('acceptLogin()');
      await until('window.__rd.state === "live" && deadlines.size === 0');
      await evaluate('loginSocket.onerror()');
      await click('auto-reconnect-now');
      await until('deadline()?.ms === 30000 && window.__rd.state === "connecting"');
      await evaluate('deadline().callback()');
      await until('window.__rd.state === "error" && deadlines.size === 0 && loginSocket.readyState === 3');
      await click('auto-reconnect-now');
      await until('deadline()?.ms === 30000 && window.__rd.state === "connecting"');
      await evaluate('hostMessage({type:"status",state:"connecting"}); deadline().callback()');
      await until('window.__rd.state === "error" && deadlines.size === 0 && loginSocket.readyState === 3');
      await evaluate('window.failSend = true; window.previousLogin = loginSocket');
      await click('auto-reconnect-now');
      await until('loginSocket !== previousLogin && loginSocket.readyState === 3 && deadlines.size === 0');
      await evaluate(`window.WebSocket = class extends WebSocket {
        constructor() { window.failedOpen = true; throw new Error('Unable to open gateway'); }
      }`);
      await click('auto-reconnect-now');
      await until('window.failedOpen && window.__rd.state === "error" && deadlines.size === 0');
      await click('auto-reconnect-cancel');
      await until('window.__rd.state === "idle"');
    },
  });
});

test('each reconnect round is claimed once by timer or online and can be cancelled immediately', async () => {
  await runBrowserFixture('tests/fixtures/autoReconnect.tsx', {
    resultName: 'reconnectResult',
    configure: cdp => cdp('Emulation.setFocusEmulationEnabled', { enabled: true }),
    inspect: async cdp => {
      const evaluate = async expression => {
        const response = await cdp('Runtime.evaluate', { expression, returnByValue: true });
        assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
        return response.result.value;
      };
      const until = async expression => {
        for (let i = 0; i < 70; i++) {
          if (await evaluate(expression)) return;
          await delay(100);
        }
        assert.fail('Timed out: ' + expression);
      };
      const state = 'window.reconnectResult';
      const fixture = 'window.reconnectFixture';
      const requestedPeers = () => evaluate(`${state}.requests`);

      await evaluate(`${fixture}.raceNextRetry(); ${fixture}.schedule(true)`);
      await until(`${state}.secondsLeft === 2 && ${state}.maxAttempts === 5`);
      await evaluate("window.dispatchEvent(new Event('blur'))");
      assert.equal(await evaluate('document.hasFocus()'), true);
      await until(`${state}.waitingForFocus`);
      await evaluate(`${fixture}.retryNow()`);
      assert.deepEqual(await requestedPeers(), []);
      await evaluate("document.hasFocus = () => false; window.dispatchEvent(new Event('focus')); delete document.hasFocus");
      await until(`${state}.secondsLeft === null && ${state}.requests.length > 0`);
      assert.deepEqual(await requestedPeers(), ['123456789'], 'manual and online retries must not duplicate a timer retry');

      await evaluate(`${fixture}.schedule(false)`);
      await until(`${state}.secondsLeft === 4`);
      await evaluate(`${fixture}.online()`);
      await until(`${state}.secondsLeft === null && ${state}.requests.length === 2`);
      assert.deepEqual(await requestedPeers(), ['123456789', '123456789'], 'a later round still gets one retry');

      await evaluate(`${fixture}.schedule(false)`);
      await until(`${state}.secondsLeft === 8`);
      await evaluate(`${fixture}.cancelAndComeOnline()`);
      await until(`${state}.secondsLeft === null`);
      assert.deepEqual(await requestedPeers(), ['123456789', '123456789'], 'cancel must close the race before the listener is removed');

      const network = offline => cdp('Network.emulateNetworkConditions', {
        offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
      });
      await evaluate(`${fixture}.schedule(true)`);
      await until(`${state}.secondsLeft === 2`);
      // Navigator can change before the browser delivers its offline event.
      await evaluate("Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })");
      await until(`${state}.waitingForNetwork`);
      await delay(2300);
      assert.equal(await evaluate(`${state}.secondsLeft`), 2, 'Offline time must not consume the retry');
      await evaluate(`delete navigator.onLine; ${fixture}.online()`);
      await until(`${state}.requests.length === 3 && ${state}.secondsLeft === null`);

      await evaluate(`${fixture}.schedule(false)`);
      await until(`${state}.secondsLeft === 4`);
      await network(true);
      await until(`${state}.waitingForNetwork`);
      await evaluate("Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange'))");
      await network(false);
      await until(`!${state}.waitingForNetwork`);
      assert.equal((await requestedPeers()).length, 3, 'Restoring network in background must not connect');
      await evaluate("delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange'))");
      await until(`${state}.requests.length === 4 && ${state}.secondsLeft === null`);

      // Genuine offline -> online recovery replenishes retry budget back to attempt 1 (next failure -> attempt 2 = 4s)
      await evaluate(`${fixture}.schedule(false)`);
      await until(`${state}.attempt === 2 && ${state}.secondsLeft === 4`);

      // Brief live-then-drop cycles on mobile must exhaust the 5-attempt budget instead of resetting to 1/5.
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await evaluate(`${fixture}.cancelAndComeOnline()`);
      await until(`${state}.attempt === null`);
      await evaluate("window.dispatchEvent(new Event('blur'))");
      for (const [attempt, secondsLeft] of [[1, 2], [2, 4], [3, 8], [4, 12], [5, 16]]) {
        await evaluate(`${fixture}.markLive(); ${fixture}.schedule(true)`);
        await until(`${state}.attempt === ${attempt} && ${state}.secondsLeft === ${secondsLeft}`);
        assert.equal(await evaluate(`${state}.waitingForFocus`), false, 'Mobile retries only require visibility');
      }
      await evaluate(`${fixture}.markLive(); ${fixture}.schedule(true)`);
      await delay(100);
      assert.equal(await evaluate(`${state}.attempt`), null, '6th brief drop must exhaust mobile auto-reconnect');

      await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
      await evaluate("window.dispatchEvent(new Event('focus'))");
      await evaluate(`${fixture}.startVideo()`);
      await until(`${state}.canAutoRetryPicture`);
      const before = (await requestedPeers()).length;
      await evaluate(`window.dispatchEvent(new Event('blur')); ${fixture}.retryPicture(true)`);
      await until(`!${state}.canAutoRetryPicture`);
      assert.equal((await requestedPeers()).length, before);
      await evaluate("window.dispatchEvent(new Event('focus'))");
      await until(`${state}.canAutoRetryPicture`);
      for (let i = 1; i <= 2; i++) {
        await evaluate(`${fixture}.retryPicture(true)`);
        await until(`${state}.requests.length === ${before + i} && ${state}.canAutoRetryPicture === ${i < 2}`);
        await evaluate(`${fixture}.markLive()`);
      }
      await evaluate(`${fixture}.retryPicture(true)`);
      assert.equal((await requestedPeers()).length, before + 2, 'Stop offering automatic retries after two stalled pictures');
      await evaluate(`${fixture}.retryPicture(false)`);
      await until(`${state}.requests.length === ${before + 3} && ${state}.canAutoRetryPicture`);
    },
  });
});
