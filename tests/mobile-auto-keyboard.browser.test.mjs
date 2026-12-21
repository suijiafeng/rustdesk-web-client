import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runBrowserFixture } from './browserHarness.mjs';

test('a single mobile tap opens a keyboard after a remote blink and respects native keyboard visibility', async () => {
  await runBrowserFixture('tests/fixtures/mobileAutoKeyboard.tsx', {
    resultName: 'keyboardResult',
    configure: async cdp => {
      await cdp('Emulation.setDeviceMetricsOverride', { mobile: true, width: 390, height: 800, deviceScaleFactor: 1 });
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
    },
    inspect: async cdp => {
      const evaluate = async expression => {
        const response = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
        return response.result.value;
      };
      const element = id => `document.querySelector('[data-testid="${id}"]')`;
      const waitFor = async expression => {
        for (let i = 0; i < 120; i++) {
          if (await evaluate(`Boolean(${expression})`)) return;
          await delay(25);
        }
        assert.fail('Timed out waiting for ' + expression);
      };
      const click = async id => {
        await waitFor(element(id) + ' && !' + element(id) + '.disabled');
        await evaluate(element(id) + '.click()');
      };
      const paint = async visible => {
        const before = await evaluate('window.keyboardResult.rendered');
        await evaluate('window.paint(' + visible + ')');
        await waitFor('window.keyboardResult.rendered > ' + before);
      };
      const tapField = async () => {
        const clicks = await evaluate('window.keyboardResult.clicks');
        await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 110, y: 360 }] });
        await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await waitFor('window.keyboardResult.clicks > ' + clicks);
        await paint(false);
        await delay(300);
        await paint(true);
        // Measure the blink from the rendered frame, even when decoding runs late.
        await delay(300);
        assert.equal(await evaluate('Boolean(' + element('softbar') + ')'), false);
        await paint(false);
        await waitFor('document.activeElement === ' + element('soft-input'));
      };
      await click('connect');
      await click('password-confirm-connect');
      await waitFor('window.__rd?.state === "live"');
      await paint(false);
      await waitFor(element('capsule-keyboard'));
      await waitFor(element('canvas') + '.dataset.offscreenTransferred');

      await tapField();
      await waitFor(element('virtual-keyboard') + ' && !' + element('virtual-keyboard') + '.inert');
      await click('soft-hide');
      await click('capsule-keyboard');
      await delay(1050);
      assert.equal(await evaluate(element('softbar') + '.dataset.keyboardMode'), 'system',
        'Fallback must not overwrite the preferred mode or affect manual opening');
      await click('soft-hide');
      await waitFor(element('capsule-keyboard'));

      await tapField();
      await evaluate(element('soft-input') + '.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))');
      await delay(1050);
      assert.equal(await evaluate(element('softbar') + '.dataset.keyboardMode'), 'system',
        'Composition must cancel fallback even when the input method does not resize the viewport');
      await evaluate(element('soft-input') + '.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))');
      await click('soft-hide');
      await waitFor(element('capsule-keyboard'));

      await tapField();
      await evaluate(`Object.defineProperty(visualViewport, 'height', { value: 510 });
        visualViewport.dispatchEvent(new Event('resize'))`);
      await delay(1050);
      assert.equal(await evaluate(element('softbar') + '.dataset.keyboardMode'), 'system',
        'A visible native keyboard must never be replaced');
    },
  });
});
