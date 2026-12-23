import assert from 'node:assert/strict';
import test from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

test('editing and confirming a target cannot accidentally submit or cancel a connection', async () => {
  await runBrowserFixture('tests/fixtures/homeInput.tsx', {
    resultName: 'homeInput',
    configure: cdp => cdp('Emulation.setFocusEmulationEnabled', { enabled: true }),
    inspect: async cdp => {
      const evaluate = async expression => {
        const reply = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
        return reply.result.value;
      };
      const input = 'document.querySelector("[data-testid=peer-id]")';
      const key = async (key, repeat = false) => {
        const params = { key, code: key, windowsVirtualKeyCode: { Backspace: 8, Delete: 46, Enter: 13, Escape: 27 }[key] };
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...params, autoRepeat: repeat, text: key === 'Enter' ? '\r' : undefined });
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
      };
      const enterText = async (text, field = input) => {
        await evaluate(`${field}.focus(); ${field}.select()`);
        await cdp('Input.insertText', { text });
      };
      for (const windows of [false, true]) {
        await evaluate(`homeInput.reset(${windows})`);
        assert.equal(await evaluate(input + '.inputMode'), 'text', 'Allow names and alphanumeric IDs');
        for (const invalid of ['unknown device', 'abc@host', 'x'.repeat(65)]) {
          await enterText(invalid);
          await key('Enter');
          assert.equal(await evaluate(input + '.getAttribute("aria-invalid")'), 'true');
          assert.equal(await evaluate('homeInput.requests.length'), 0);
          assert.equal(await evaluate('!!document.querySelector("[data-testid=password-modal]")'), false);
        }
        await enterText('123456789');
        assert.equal(await evaluate('!!document.querySelector("[data-testid=peer-autocomplete]")'), windows);
        await evaluate(`${input}.setSelectionRange(2, 2)`);
        await key('Backspace');
        await cdp('Input.insertText', { text: '9' });
        assert.equal(await evaluate(input + '.value'), '193 456 789');
        await evaluate(`${input}.setSelectionRange(4, 4)`);
        await key('Backspace');
        assert.equal(await evaluate(input + '.selectionStart'), 3);
        await key('Delete');
        assert.equal(await evaluate(input + '.selectionStart'), 4);
        await evaluate('document.querySelector(".rd-hero-box button[type=button]").focus(); document.querySelector(".rd-hero-box button[type=button]").click()');
        assert.equal(await evaluate('document.activeElement === ' + input), true);
        await cdp('Input.insertText', { text: '123456780' });
        assert.ok(await evaluate('!!document.querySelector("[data-testid=peer-autocomplete]")'), 'A cross-server match remains visible');
        await enterText('Desk');
        await cdp('Input.insertText', { text: ' ' });
        await cdp('Input.insertText', { text: 'One' });
        await key('Enter');
        assert.equal(await evaluate(input + '.value'), '123 456 789');
        await key('Enter', true);
        assert.equal(await evaluate('homeInput.requests.length'), 0);
        assert.equal(await evaluate('!!document.querySelector("[data-testid=password-modal]")'), false);
      }
      await evaluate('homeInput.reset(true)');
      const password = 'document.querySelector("[data-testid=desktop-password]")';
      await enterText('valid-device');
      await enterText('p'.repeat(1025), password);
      await key('Enter');
      assert.equal(await evaluate('homeInput.requests.length'), 0);
      assert.equal(await evaluate(password + '.getAttribute("aria-invalid")'), 'true');
      await enterText('  valid password  ', password);
      await key('Enter');
      assert.equal(await evaluate('homeInput.requests[0].password'), '  valid password  ');

      await evaluate('homeInput.reset(true)');
      await enterText('Office');
      await enterText('fictional', password);
      await key('Enter');
      assert.equal(await evaluate('homeInput.requests.length'), 0, 'Moving focus to the password must not turn a name into an ID');
      assert.equal(await evaluate(input + '.value'), '123 456 789');
      assert.equal(await evaluate(password + '.value'), '', 'Changing targets cannot carry over a typed password');
      await enterText('Office');
      await key('Escape');
      await key('Enter');
      assert.deepEqual(await evaluate('homeInput.requests.map(request => request.peerId)'), ['Office'],
        'Escape dismisses the suggestion to allow an intentional custom ID');

      await evaluate('homeInput.reset(true)');
      await evaluate('document.querySelector("[data-testid=mode-direct]").click()');
      const host = 'document.querySelector("[data-testid=host]")';
      await enterText('Lab PC', host);
      await key('Enter');
      assert.equal(await evaluate(host + '.value'), '192.0.2.8');
      assert.equal(await evaluate('document.querySelector("[data-testid=port]").value'), '21125');
      assert.equal(await evaluate('document.activeElement.dataset.testid'), 'desktop-password');
      assert.equal(await evaluate('homeInput.requests.length'), 0);

      await evaluate('homeInput.reset(true)');
      await enterText('Desk');
      const click = detail => evaluate(`document.querySelector('.rd-desktop-password-row button').dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: ${detail}, clientX: 50, clientY: 50 }))`);
      await click(1);
      await click(2);
      assert.deepEqual(await evaluate('homeInput.requests.map(request => request.peerId)'), ['Desk'],
        'A custom ID with partial matches must not select an arbitrary device');
      assert.ok(await evaluate('!!document.querySelector("[data-testid=cancel-connect]")'), 'Second click cannot cancel');
      await click(1);
      assert.ok(await evaluate('!!document.querySelector("[data-testid=connect]")'), 'A separate click can cancel');

      await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      for (const [width, digits] of [[320, 12], [320, 16], [354, 16], [390, 16]]) {
        await cdp('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: true });
        await evaluate('homeInput.reset(false, true)');
        await enterText('1234567890123456'.slice(0, digits));
        const { scrollWidth, clientWidth, fontSize } = await evaluate(`((field) => ({
          scrollWidth: field.scrollWidth, clientWidth: field.clientWidth, fontSize: parseFloat(getComputedStyle(field).fontSize),
        }))(${input})`);
        const label = `${digits}-digit ID at ${width}px`;
        assert.ok(scrollWidth <= clientWidth, `${label} needs ${scrollWidth}px but has ${clientWidth}px`);
        assert.ok(fontSize >= 16, `${label} uses ${fontSize}px text, minimum is 16px`);
        await enterText('bad@id');
        await key('Enter');
        await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        assert.equal(await evaluate('getComputedStyle(document.querySelector(".rd-hero-box")).animationName'), 'none');
      }
      await cdp('Emulation.setEmulatedMedia', { features: [] });

      const pane = 'document.querySelector(".rd-mobile-home-body")';
      const visible = selector => evaluate(`(() => {
        const box = document.querySelector('${selector}').getBoundingClientRect();
        const bounds = ${pane}.getBoundingClientRect();
        return box.top >= bounds.top && box.bottom <= bounds.bottom;
      })()`);
      for (const mobile of [false, true]) {
        await cdp('Emulation.setDeviceMetricsOverride', { width: mobile ? 375 : 1280, height: 640, deviceScaleFactor: 1, mobile });
        await evaluate(`homeInput.reset(false, ${mobile})`);
        const scroll = await evaluate(`${pane}.scrollTop = ${pane}.scrollHeight; ${pane}.scrollTop`);
        assert.ok(scroll > 200);
        const button = row => `document.querySelector('[data-testid=device-list] li:${row} button')`;
        const last = button('last-child');
        const saved = button('nth-last-child(2)');
        await evaluate(`${last}.focus(); ${last}.click()`);
        assert.ok(await evaluate('!!document.querySelector("[data-testid=password-modal]")'));
        assert.equal(await evaluate(pane + '.scrollTop'), scroll, 'Do not scroll behind a password dialog');
        await evaluate('document.querySelector("[data-testid=password-confirm-connect]").click()');
        assert.ok(await visible('[data-testid=cancel-connect]'));
        await evaluate('document.querySelector("[data-testid=cancel-connect]").click()');
        assert.equal(await evaluate(pane + '.scrollTop'), scroll);
        assert.equal(await evaluate('document.activeElement === ' + last), true);
        await evaluate(`${saved}.click()`);
        assert.ok(await visible('[data-testid=cancel-connect]'), 'A saved password skips the dialog');
        await evaluate(`${pane}.scrollTop = ${pane}.scrollHeight; document.querySelector("#fail-request").click()`);
        assert.ok(await visible('[data-testid=error-banner]'));
        await evaluate('document.querySelector("[data-testid=error-dismiss]").click()');
        assert.equal(await evaluate(pane + '.scrollTop'), scroll);
        assert.equal(await evaluate('document.activeElement === ' + saved), true);
        await evaluate(`${pane}.scrollTop = 24; ${button('nth-child(4)')}.click()`);
        assert.ok(await visible('[data-testid=cancel-connect]'));
        assert.equal(await evaluate(pane + '.scrollTop'), 24, 'Keep the current scroll position if feedback is visible');
      }
    },
  });
});
