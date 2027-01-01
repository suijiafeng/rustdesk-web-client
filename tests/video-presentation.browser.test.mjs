import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { runBrowserFixture } from './browserHarness.mjs';

function videoControls(cdp) {
  const evaluate = async expression => {
    const response = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
    return response.result.value;
  };
  const until = async expression => {
    for (let i = 0; i < 150; i++) {
      if (await evaluate('Boolean(' + expression + ')')) return;
      await delay(30);
    }
    assert.fail('Timed out waiting for ' + expression);
  };
  const element = id => `document.querySelector('[data-testid="${id}"]')`;
  const click = async id => {
    await until(element(id) + ' && !' + element(id) + '.disabled');
    await evaluate(element(id) + '.click()');
  };
  return { evaluate, until, element, click };
}

test('video telemetry stays outside the desktop render tree and transformed canvases preserve coordinates', async () => {
  await runBrowserFixture('tests/fixtures/videoPresentation.tsx', { resultName: 'presentationResult' });
});

test('a failed Worker during login primes a fresh main-thread canvas before the first VP8 picture', async () => {
  await runBrowserFixture('tests/fixtures/mobileAutoKeyboard.tsx', {
    resultName: 'keyboardResult',
    inspect: async cdp => {
      const { evaluate, until, element, click } = videoControls(cdp);
      const canvas = element('canvas');
      const active = element('stage') + '.dataset.remoteActive === "true"';
      await evaluate(`(() => {
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          if (JSON.parse(data).type === 'connect') window.finishLogin = () => send.call(this, data);
          else send.call(this, data);
        };
        window.Worker = class extends Worker {
          postMessage(msg, ...args) {
            if (msg.type !== 'init') return super.postMessage(msg, ...args);
            window.retiredSurface = ${canvas};
            throw new Error('Failed to post init after canvas transfer');
          }
        };
        const context = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...args) {
          if (this === ${canvas} && type === '2d') window.primedSurface = this;
          return context.call(this, type, ...args);
        };
      })()`);
      await click('connect');
      await click('password-confirm-connect');
      await until(`window.finishLogin && window.primedSurface === ${canvas}`);
      assert.ok(await evaluate(`retiredSurface.dataset.offscreenTransferred && !retiredSurface.isConnected`));
      assert.equal(await evaluate('keyboardResult.refreshes'), 0, 'Do not request a frame before authentication');
      await evaluate('finishLogin()');
      await until('window.__rd?.state === "live"');
      assert.equal(await evaluate(active), false);
      await evaluate('paint(false)');
      await until(active);
      assert.ok(await evaluate(`${canvas} === primedSurface && primedSurface.getContext('2d').getImageData(2, 2, 1, 1).data[0] > 220`));
      assert.deepEqual(await evaluate('[keyboardResult.logins, keyboardResult.closes]'), [1, 0]);
    },
  });
});

test('ongoing WebRTC pictures cannot mask a silent gateway control socket', async () => {
  await runBrowserFixture('tests/fixtures/mobileAutoKeyboard.tsx', {
    resultName: 'keyboardResult',
    configure: async cdp => {
      await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
      await cdp('Page.enable');
      await cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'window.gatewayMediaTest = true' });
    },
    inspect: async cdp => {
      const { evaluate, click } = videoControls(cdp);
      await click('connect');
      await click('password-confirm-connect');
      for (let i = 0; i < 100 && !await evaluate('keyboardResult.upgrades'); i++) await delay(40);
      assert.equal(await evaluate('keyboardResult.upgrades'), 1);
      await evaluate('window.videoTimer = setInterval(() => paint(false), 200)');
      try {
        for (let i = 0; i < 80 && !await evaluate('keyboardResult.closes'); i++) await delay(100);
        const result = await evaluate('keyboardResult');
        assert.ok(result.rendered >= 10, JSON.stringify(result));
        assert.ok(result.probes >= 3, JSON.stringify(result));
        assert.equal(result.closes, 1, 'unanswered control probes should end the broken session');
      } finally {
        await evaluate('clearInterval(window.videoTimer)');
      }
    },
  });
});

test('congestion, display switches and peer resizes block input until the matching VP8 picture paints', async () => {
  await runBrowserFixture('tests/fixtures/mobileAutoKeyboard.tsx', {
    resultName: 'keyboardResult',
    configure: async cdp => {
      await cdp('Emulation.setDeviceMetricsOverride', { mobile: false, width: 1280, height: 800, deviceScaleFactor: 1 });
      await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    },
    inspect: async cdp => {
      const { evaluate, until, click } = videoControls(cdp);
      const active = 'document.querySelector("[data-testid=stage]").dataset.remoteActive === "true"';
      const checkBannerPosition = async hasFrame => {
        const position = await evaluate(`(() => {
          const overlay = document.querySelector('[data-testid=stage-reconnect-banner]');
          const card = overlay.querySelector('.stage-reconnect-card').getBoundingClientRect();
          const stage = overlay.getBoundingClientRect();
          return { hasFrame: overlay.dataset.hasFrame, top: card.top - stage.top,
            centerOffset: card.left + card.width / 2 - (stage.left + stage.width / 2) };
        })()`);
        assert.equal(position.hasFrame, String(hasFrame));
        assert.ok(position.top >= 0 && position.top <= 24, 'recovery prompt stays at the top');
        assert.ok(Math.abs(position.centerOffset) < 1, 'recovery prompt is horizontally centered');
      };
      const input = async () => {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await cdp('Input.dispatchMouseEvent', { type, button: 'left', x: 640, y: 400, clickCount: 1 });
        }
        for (const type of ['keyDown', 'keyUp']) {
          await cdp('Input.dispatchKeyEvent', { type, key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
        }
        return evaluate('keyboardResult');
      };
      const blocked = async width => {
        await until('!(' + active + ')');
        const before = await evaluate('keyboardResult');
        const after = await input();
        assert.equal(after.clicks, before.clicks);
        assert.equal(after.keys, before.keys);
        assert.equal(await evaluate('window.__rd.width'), width);
      };
      const paint = async (w, h, monitor) => {
        const before = await evaluate('keyboardResult');
        await evaluate(`paint(false, ${w}, ${h}, ${monitor})`);
        await until(`keyboardResult.rendered > ${before.rendered} && ${active}`);
        const after = await input();
        assert.equal(after.clicks, before.clicks + 1);
        assert.ok(after.keys > before.keys);
        assert.deepEqual(after.lastClick, [w / 2, h / 2]);
      };
      const host = msg => evaluate('hostMessage(' + JSON.stringify(msg) + ')');
      const timings = 'Array.from(document.querySelectorAll(".diag-startup dd"), e => parseInt(e.textContent) || (e.textContent === "0 ms" ? 0 : null))';
      const openDetails = async () => {
        if (await evaluate('!!document.querySelector(".diag-startup")')) return;
        await evaluate('document.querySelector("[data-testid=session-handle]")?.click()');
        await until('document.querySelector("[data-testid=live-connection-badge]")');
        await evaluate('document.querySelector("[data-testid=live-connection-badge]").click()');
        await until('document.querySelector(".diag-startup")');
      };
      await click('connect');
      await click('password-confirm-connect');
      await until('window.__rd?.state === "live"');
      await blocked(640);
      await checkBannerPosition(false);
      await evaluate('paint(false, 640, 480, 0, undefined, 4500)');
      await delay(150);
      assert.equal(await evaluate('keyboardResult.rendered'), 0, 'a stale first key is not its own time baseline');
      await blocked(640);
      await paint(640, 480, 0);
      await openDetails();
      const original = await evaluate(timings);
      assert.ok(original.length === 3 && original.every(Number.isFinite) &&
        original[0] + 100 <= original[1] && original[1] <= original[2], JSON.stringify(original));
      await delay(1500);
      assert.equal(await evaluate(active), true, 'idle screen');
      // A late key and its first dependent frame are useful only as references.
      const recoverWithDelta = async (width, height) => {
        const baseline = await evaluate('keyboardResult');
        await evaluate(`paint(false, ${width}, ${height}, 0, undefined, 2200)`);
        await blocked(width);
        // Both references must exceed the 2 s paint budget, even on a fast decoder.
        await evaluate(`paint(true, ${width}, ${height}, 0, undefined, 2100, false)`);
        await delay(150);
        await blocked(width);
        assert.equal(await evaluate('keyboardResult.rendered'), baseline.rendered);
        await evaluate(`paint(false, ${width}, ${height}, 0, undefined, 0, false)`);
        assert.equal(await evaluate('keyboardResult.deltas'), baseline.deltas + 2, 'both follow-up frames must be VP8 deltas');
        await until(`keyboardResult.rendered === ${baseline.rendered + 1} && ${active}`);
      };
      await recoverWithDelta(640, 480);

      const refreshes = await evaluate('keyboardResult.refreshes');
      await host({ type: 'videoStats', gatewayVideo: { queuedBytes: 1048576, droppedFrames: 10, recovering: true } });
      await blocked(640);
      assert.equal(await evaluate('keyboardResult.refreshes'), refreshes);
      const frozen = await evaluate('keyboardResult.rendered');
      // The frame can paint now, but its remaining 500 ms expire before the queue drains.
      await evaluate('paint(false, 640, 480, 0, undefined, 1500)');
      await until('keyboardResult.rendered > ' + frozen);
      await blocked(640);
      await delay(700);
      await host({ type: 'videoStats', gatewayVideo: { queuedBytes: 0, droppedFrames: 10, recovering: false } });
      await delay(300);
      await blocked(640);
      await paint(640, 480, 0);
      await host({ type: 'peer', currentDisplay: 0, platform: 'Windows', hostname: 'Test',
        displays: [{ x: 0, y: 0, width: 800, height: 600, online: true }] });
      await blocked(640);
      await evaluate('paint(false, 640, 480, 0)');
      await delay(150);
      assert.equal(await evaluate(active), false, 'late keyframe of the old size');
      const rendered = await evaluate('keyboardResult.rendered');
      await evaluate('paint(false, 640, 480, 0, { width: 800, height: 600 })');
      await delay(150);
      assert.equal(await evaluate('keyboardResult.rendered'), rendered, 'stale pixels with an updated header');
      await blocked(640);
      await paint(800, 600, 0);
      // The new size has already painted when the next key arrives late.
      await recoverWithDelta(800, 600);
      await host({ type: 'display', display: 1, width: 960, height: 720 });
      await blocked(800);
      await evaluate('paint(false, 800, 600, 0)');
      await delay(150);
      assert.equal(await evaluate(active), false, 'late keyframe of monitor zero');
      await paint(960, 720, 1);
      // A stream can keep producing output while falling further behind.
      // One old key after the freeze must not release controls either.
      const count = await evaluate('keyboardResult.rendered');
      await evaluate('paint(false, 960, 720, 1, undefined, 2600)');
      await blocked(960);
      await evaluate('paint(false, 960, 720, 1, undefined, 4500)');
      await delay(150);
      assert.equal(await evaluate('keyboardResult.rendered'), count);
      await blocked(960);
      await paint(960, 720, 1);
      await host({ type: 'display', display: 1, width: 1024, height: 768 });
      await blocked(960);
      await delay(2500);
      await paint(960, 720, 1);
      const beforePause = await evaluate('keyboardResult.refreshes');
      await evaluate(`(() => {
        const original = Date.now;
        window.dispatchEvent(new Event('blur'));
        Date.now = () => original() + 180001;
        window.dispatchEvent(new Event('blur'));
        window.dispatchEvent(new Event('focus'));
        Date.now = original;
      })()`);
      await blocked(960);
      await until('keyboardResult.refreshes >= ' + (beforePause + 2));
      await blocked(960);
      await paint(960, 720, 1);

      const recovering = { type: 'videoStats', gatewayVideo: { queuedBytes: 0, droppedFrames: 11, recovering: true } };
      const retry = 'document.querySelector("[data-testid=auto-reconnect-now]")';
      await host(recovering);
      await blocked(960);
      // blocked() waits past the 2s stall budget; refresh inbound liveness so the
      // following 2.5s wait tests video-recovery UX rather than the 4.5s silent-link timeout.
      await host(recovering);
      assert.equal(await evaluate('document.querySelector("[data-testid=stage-reconnect-banner]")'), null);
      assert.equal(await evaluate(retry), null);
      await delay(2500);
      await host(recovering); // The socket still receives messages even though video has stopped.
      await until(retry);
      await checkBannerPosition(true);
      assert.equal(await evaluate('window.__rd.state'), 'live');
      assert.deepEqual(await evaluate(timings), original, 'monitor switches and refreshes retain the initial timings');
      assert.deepEqual(await evaluate('[keyboardResult.logins, keyboardResult.closes]'), [1, 0]);
      await evaluate(`(() => { const button = ${retry}; button.click(); button.click(); })()`);
      await until('keyboardResult.logins === 2 && window.__rd.state === "live"');
      await blocked(960);
      assert.equal(await evaluate(retry), null, 'a new login gets its own video recovery interval');
      await openDetails();
      const [login, frame, ready] = await evaluate(timings);
      assert.ok(Number.isFinite(login));
      assert.equal(frame, null, 'a retained picture cannot count as the new first frame');
      assert.equal(ready, null);
      await host(recovering);
      await evaluate('paint(false, 960, 720, 0)');
      await until(`${timings}[1] !== null`);
      assert.equal((await evaluate(timings))[2], null, 'a preview can paint before the link is ready');
      await delay(100);
      await host({ type: 'videoStats', gatewayVideo: { queuedBytes: 0, droppedFrames: 11, recovering: false } });
      await until(active);
      const retried = await evaluate(timings);
      assert.ok(retried[0] === login && login <= retried[1] && retried[1] + 90 <= retried[2], JSON.stringify(retried));
      await paint(960, 720, 0);
      assert.deepEqual(await evaluate('[keyboardResult.logins, keyboardResult.closes]'), [2, 1]);
    },
  });
});

test('switching a paused desktop to touch restores capture before input and keeps warnings visible', async () => {
  await runBrowserFixture('tests/fixtures/mobileAutoKeyboard.tsx', {
    resultName: 'keyboardResult',
    inspect: async cdp => {
      const { evaluate, until, element, click } = videoControls(cdp);

      await click('connect');
      await click('password-confirm-connect');
      await until('window.__rd?.state === "live"');
      await evaluate('paint(false, 640, 480, 0)');
      await until(element('session-handle'));
      const active = element('stage') + '.dataset.remoteActive === "true"';
      await until(active);
      await evaluate(`(() => {
        const now = Date.now;
        window.dispatchEvent(new Event('blur'));
        Date.now = () => now() + 180001;
        window.dispatchEvent(new Event('blur'));
        Date.now = now;
      })()`);
      await until(element('desktop-paused'));
      assert.deepEqual(await evaluate('keyboardResult.captures'), [null]);
      const refreshes = await evaluate('keyboardResult.refreshes');
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
      await cdp('Emulation.setDeviceMetricsOverride', { mobile: true, width: 390, height: 780, deviceScaleFactor: 1 });
      await until(element('desktop-paused') + ' === null');
      assert.deepEqual(await evaluate('keyboardResult.captures'), [null, 0]);
      assert.ok(await evaluate('keyboardResult.refreshes') > refreshes);
      assert.equal(await evaluate(active), false);
      await evaluate('paint(false, 640, 480, 0)');
      await until(active);
      await until(element('mobile-dock-expand'));
      await evaluate('hostMessage({ type: "error", code: "CODEC_FAILED", stage: "codec", detail: "" })');
      const tip = element('session-tip') + '?.textContent';
      await until(`/WebCodecs/.test(${tip})`);

      await evaluate(`(() => {
        hostMessage({ type: 'resolutions', display: 0, sizes: [{width: 1024, height: 768}] });
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          if (JSON.parse(data).type !== 'resolution') return send.call(this, data);
          hostMessage({ type: 'error', message: 'The active display does not offer that resolution.' });
        };
      })()`);
      await click('mobile-dock-expand');
      await click('dock-display');
      await click('resolution-select');
      const option = 'document.querySelector(\'[role=option]:not([aria-disabled])\')';
      await until(option);
      await evaluate(option + '.click()');
      await until(`/unexpected error|意外错误/i.test(${tip})`);
    },
  });
});


for (const mediaWebRtc of [false, true]) {
  test('manual screen refresh observes new pictures without reconnecting over ' + (mediaWebRtc ? 'WebRTC media' : 'WebSocket'), async () => {
    await runBrowserFixture('tests/fixtures/mobileAutoKeyboard.tsx', {
      resultName: 'keyboardResult',
      configure: async cdp => {
        await cdp('Emulation.setDeviceMetricsOverride', { mobile: false, width: 1280, height: 800, deviceScaleFactor: 1 });
        await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
        await cdp('Page.enable');
        await cdp('Page.addScriptToEvaluateOnNewDocument', {
          source: 'window.manualRefreshTest = true;' + (mediaWebRtc ? 'window.gatewayMediaTest = true;' : ''),
        });
      },
      inspect: async cdp => {
        const { evaluate, until, element, click } = videoControls(cdp);
        const openMenu = async () => {
          // The open session menu replaces both the toolbar and its handle.
          if (!await evaluate('Boolean(' + element('session-menu') + ')')) {
            if (!await evaluate('Boolean(' + element('desktop-toolbar') + ')')) await click('session-handle');
            await click('toolbar-open-menu');
          }
          await until(element('menu-tab-display'));
        };
        const openDisplay = async () => {
          await openMenu();
          await click('menu-tab-display');
          await until(element('refresh-picture'));
        };
        const refresh = element('refresh-picture');
        const tip = element('session-tip');
        const banner = element('stage-reconnect-banner');

        await click('connect');
        await click('password-confirm-connect');
        if (mediaWebRtc) await until('keyboardResult.upgrades === 1');
        await evaluate('paint(false)');
        await until('keyboardResult.rendered >= 1 && ' + element('stage') + '.dataset.remoteActive === "true"');
        const before = await evaluate('keyboardResult.refreshes');
        await delay(1500);
        assert.equal(await evaluate('keyboardResult.refreshes'), before, 'Static pictures never trigger a manual refresh');
        await openDisplay();
        const height = await evaluate(refresh + '.getBoundingClientRect().height');
        assert.ok(height >= 44);
        await evaluate(`(() => { const button = ${refresh}; button.click(); button.click(); })()`);
        await until('keyboardResult.refreshes === ' + (before + 1));
        assert.equal(await evaluate(tip), null, 'Requesting a picture needs no toast');
        assert.equal(await evaluate(banner), null, 'Requesting a picture must not start auto-reconnect or block the retained surface');

        // A late frame can be decoded after the request without proving that a
        // new picture arrived. Its gateway timestamp predates this refresh.
        const renderedBeforeOld = await evaluate('keyboardResult.rendered');
        await evaluate('paint(false, 640, 480, 0, {width:640,height:480}, 1000)');
        await until('keyboardResult.rendered > ' + renderedBeforeOld);
        await openDisplay();
        assert.ok(await evaluate(refresh + '.disabled && ' + refresh + '.getAttribute("aria-busy") === "true"'));
        assert.equal(await evaluate('keyboardResult.refreshes'), before + 1);
        const renderedBeforeNew = await evaluate('keyboardResult.rendered');
        await evaluate('paint(true)');
        await until('keyboardResult.rendered > ' + renderedBeforeNew + ' && !' + refresh + '.disabled');
        assert.equal(await evaluate(tip), null, 'A new picture needs no toast');

        // A local view-only preference and a separate host keyboard denial must
        // not prevent a legitimate video refresh; neither grants remote input.
        await click('menu-tab-control');
        await click('session-view-only-toggle');
        await evaluate('hostMessage({type:"permissions",keyboardAllowed:false,privacyAllowed:true,clipboardAllowed:true})');
        await until(element('host-control-denied'));
        await delay(1100);
        await openDisplay();
        assert.equal(await evaluate(refresh + '.disabled'), false);
        await click('refresh-picture');
        await until('keyboardResult.refreshes === ' + (before + 2));
        // A host that never returns a new picture gets an explicit timeout,
        // never a false success or an automatic retry initiated by this button.
        await delay(5200);
        await until(tip + ' && /No new picture confirmed|未确认收到新画面/i.test(' + tip + '.textContent)');
        assert.deepEqual(await evaluate('[keyboardResult.logins, keyboardResult.closes]'), [1, 0]);
        assert.equal(await evaluate(banner), null);
        await openDisplay();
        assert.equal(await evaluate(refresh + '.disabled'), false, 'Timed-out requests may be retried');
        await click('refresh-picture');
        await until('keyboardResult.refreshes === ' + (before + 3));
        const beforeRetry = await evaluate('keyboardResult.rendered');
        await evaluate('paint(false)');
        await until('keyboardResult.rendered > ' + beforeRetry);
        await openDisplay();
        await until('!' + refresh + '.disabled');
        assert.deepEqual(await evaluate('[keyboardResult.logins, keyboardResult.closes]'), [1, 0]);

        if (!mediaWebRtc) {
          await delay(1100);
          await openDisplay();
          await evaluate('window.failManualRefresh = true');
          await click('refresh-picture');
          await until(tip + ' && /Could not send the screen refresh request|无法发送画面刷新请求/i.test(' + tip + '.textContent)');
          assert.equal(await evaluate('keyboardResult.refreshes'), before + 3);
          assert.equal(await evaluate(refresh + '.disabled'), false, 'A failed send does not strand the pending UI');
          await delay(1100);
          await click('refresh-picture');
          await until('keyboardResult.refreshes === ' + (before + 4));
          await evaluate('hostMessage({type:"status", state:"closed"})');
          await until('window.__rd.state === "idle"');
          await delay(5200);
          assert.ok(await evaluate('!(' + tip + ' && /No new picture confirmed|未确认收到新画面/i.test(' + tip + '.textContent))'),
            'Closing the session cancels its pending refresh notice');
        }
      },
    });
  });
}
