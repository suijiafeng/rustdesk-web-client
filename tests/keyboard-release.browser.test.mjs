// Run: node --test --test-timeout=60000 tests/keyboard-release.browser.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

test('physical keys are released on blur, hidden tabs and loss of remote input without orphan releases', async () => {
  await runBrowserFixture('tests/fixtures/keyboardRelease.tsx', {
    resultName: 'keyboardResult', configure: cdp => cdp('Emulation.setFocusEmulationEnabled', { enabled: true }),
    inspect: async cdp => {
      const evaluate = async expression => {
        const response = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
        return response.result.value;
      };
      const act = expression => evaluate(`window.keyboardFixture.${expression}`);
      const messages = () => act('messages');
      const keys = async () => (await messages()).filter(message => message.type === 'key')
        .map(message => `${message.action}:${message.control ?? (message.rawCode !== undefined ? `raw:${message.rawCode}` : message.chr)}`);
      const reset = async () => {
        await act('blur()');
        await act('hidden(false)');
        await act('setState({ menu:false, dialog:false, viewOnly:false, phase:"live", shortcutModifier:"Control", swapCtrlMeta:false, modifierMap:undefined, remotePlatform:undefined, useRemoteIme:false })');
        await evaluate('document.querySelector("input").focus()');
        await act('clear()');
      };
      const key = (type, code, key, modifiers = 0, autoRepeat = false) => cdp('Input.dispatchKeyEvent', {
        type, code, key, modifiers, autoRepeat,
      });
      const down = (code, value, modifiers, repeat) => key('keyDown', code, value, modifiers, repeat);
      const up = (code, value, modifiers) => key('keyUp', code, value, modifiers);

      await reset();
      await down('ShiftLeft', 'Shift', 8);
      await down('KeyA', 'A', 8);
      await up('ShiftLeft', 'Shift');
      await up('KeyA', 'a');
      assert.deepEqual(await keys(), ['down:Shift', 'down:A', 'up:Shift', 'up:A']);

      await reset();
      await down('ControlLeft', 'Control', 2);
      await down('ControlRight', 'Control', 2);
      await up('ControlLeft', 'Control', 2);
      assert.deepEqual(await keys(), ['down:Control', 'down:Control'], 'One physical side must keep the shared remote control held');
      await up('ControlRight', 'Control');
      assert.deepEqual(await keys(), ['down:Control', 'down:Control', 'up:Control']);

      await reset();
      await down('ShiftLeft', 'Shift', 8);
      await down('KeyA', 'A', 8);
      await up('ShiftLeft', 'Shift');
      await down('KeyA', 'a', 0, true);
      await down('KeyA', 'a', 0, true);
      await act('blur()');
      const repeated = await keys();
      assert.deepEqual(repeated, ['down:Shift', 'down:A', 'up:Shift', 'up:A', 'down:a', 'down:a', 'up:a']);
      await up('KeyA', 'a');
      assert.deepEqual(await keys(), repeated, 'A delayed keyup after blur must not release a second time');

      await reset();
      await down('KeyA', 'a');
      await down('ShiftRight', 'Shift', 8);
      await act('blur()');
      assert.deepEqual(await keys(), ['down:a', 'down:Shift', 'up:a', 'up:Shift'], 'Cleanup releases characters first even when modifiers were pressed later');

      await reset();
      await down('KeyA', 'a', 2);
      await act('blur()');
      assert.deepEqual(await messages(), [
        { type: 'key', action: 'down', chr: 'a', modifiers: ['Control'] },
        { type: 'key', action: 'up', chr: 'a' },
      ], 'Implicit per-event modifiers must not invent held modifier keys');

      for (const cleanup of ['blur()', 'hidden(true)']) {
        await reset();
        await down('ControlLeft', 'Control', 2);
        await down('ControlRight', 'Control', 2);
        await down('KeyC', 'c', 2);
        await down('ArrowUp', 'ArrowUp', 2);
        await act(cleanup);
        const released = await keys();
        assert.deepEqual(released.slice(-3), ['up:ArrowUp', 'up:c', 'up:Control']);
        await up('ArrowUp', 'ArrowUp', 2);
        await up('KeyC', 'c', 2);
        await up('ControlLeft', 'Control', 2);
        await up('ControlRight', 'Control');
        assert.deepEqual(await keys(), released);
      }
      await act('hidden(false)');

      for (const patch of [{ menu: true }, { dialog: true }, { viewOnly: true }, { phase: 'error' }]) {
        await reset();
        await down('AltLeft', 'Alt', 1);
        await down('KeyX', 'x', 1);
        await act(`setState(${JSON.stringify(patch)})`);
        // Allow React to flush the eligibility effect before a late native keyup.
        await evaluate('new Promise(resolve => setTimeout(resolve, 0))');
        assert.deepEqual((await keys()).slice(-2), ['up:x', 'up:Alt'], JSON.stringify(patch));
        const released = await keys();
        await up('KeyX', 'x', 1);
        await up('AltLeft', 'Alt');
        assert.deepEqual(await keys(), released);
      }

      await reset();
      await down('MetaLeft', 'Meta', 4);
      await down('KeyC', 'c', 4);
      await evaluate('document.querySelector("button").focus()');
      assert.deepEqual((await keys()).slice(-2), ['up:c', 'up:Meta'], 'Local chrome focus must release remote keys');
      const localFocus = await keys();
      await up('KeyC', 'c', 4);
      await up('MetaLeft', 'Meta');
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      assert.equal(await act('localClicks()'), 1);
      assert.deepEqual(await keys(), localFocus, 'Activating local controls must not leak keys to the host');

      await reset();
      await down('CapsLock', 'CapsLock');
      await up('CapsLock', 'CapsLock');
      assert.deepEqual(await keys(), ['down:CapsLock', 'up:CapsLock'], 'A normal Caps Lock press sends exactly one tap');
      await act('clear()');
      await down('CapsLock', 'CapsLock');
      await down('CapsLock', 'CapsLock', 0, true);
      assert.deepEqual(await keys(), ['down:CapsLock', 'up:CapsLock'], 'macOS lock: a lone keydown still sends a full tap');
      await act('clear()');
      await up('CapsLock', 'CapsLock');
      assert.deepEqual(await keys(), [], 'The keyup that pairs with an earlier keydown must not toggle again');
      await up('CapsLock', 'CapsLock');
      assert.deepEqual(await keys(), ['down:CapsLock', 'up:CapsLock'], 'macOS unlock: a lone keyup sends a full tap');

      // Remote input methods switch on a short hardware Caps Lock press.
      for (const [platform, capsLock] of [['Mac OS', 0x39], ['Windows', 0x3a], ['Linux', 66]]) {
        await reset();
        await act(`setState({ useRemoteIme:true, remotePlatform:${JSON.stringify(platform)} })`);
        await down('CapsLock', 'CapsLock');
        await down('CapsLock', 'CapsLock', 0, true);
        await up('CapsLock', 'CapsLock');
        const tap = [`down:raw:${capsLock}`, `up:raw:${capsLock}`];
        assert.deepEqual(await keys(), tap, `${platform}: one press sends one hardware Caps Lock tap`);
        await up('CapsLock', 'CapsLock');
        assert.deepEqual(await keys(), [...tap, ...tap], `${platform}: a lone keyup also sends a hardware tap`);
      }
      await reset();
      await act('setState({ useRemoteIme:true, remotePlatform:"Android" })');
      await down('CapsLock', 'CapsLock');
      await up('CapsLock', 'CapsLock');
      assert.deepEqual(await keys(), ['down:CapsLock', 'up:CapsLock'], 'Hosts without hardware codes keep the legacy Caps Lock tap');

      await reset();
      await down('MetaLeft', 'Meta', 4);
      await down('KeyC', 'c', 4);
      await up('MetaLeft', 'Meta');
      assert.deepEqual(await keys(), ['down:Meta', 'down:c', 'up:c', 'up:Meta'],
        'macOS never sends keyup for Cmd+key, so releasing Command must release the held key first');
      await up('KeyC', 'c');
      assert.deepEqual(await keys(), ['down:Meta', 'down:c', 'up:c', 'up:Meta'], 'A late keyup must not release twice');

      await reset();
      await down('ShiftRight', 'Shift', 8);
      await act('ime("compositionstart")');
      await act('key("keydown", { code:"KeyN", key:"Process", keyCode:229, isComposing:true })');
      await up('ShiftRight', 'Shift');
      await act('ime("compositionend", "你好")');
      await act('key("keydown", { code:"Enter", key:"Enter" })');
      await act('key("keyup", { code:"KeyN", key:"n" })');
      assert.deepEqual(await keys(), ['down:Shift', 'up:Shift'],
        'Enter immediately after compositionend must be absorbed instead of submitting on the host');
      assert.deepEqual((await messages()).filter(message => message.type === 'text'), [{ type: 'text', text: '你好' }]);

      // Stale composing state while capture input is blurred must self-heal on normal keydown.
      await reset();
      await evaluate('document.querySelector("input").blur()');
      await act('composing(true)');
      await down('KeyA', 'a');
      await up('KeyA', 'a');
      assert.deepEqual(await keys(), ['down:a', 'up:a'], 'Stale composing state outside capture input must not deadlock typing');

      // A lost compositionend must not swallow later keys while the capture input keeps focus.
      for (const useRemoteIme of [false, true]) {
        await reset();
        await act(`setState({ useRemoteIme:${useRemoteIme}, remotePlatform:"Windows" })`);
        await act('ime("compositionstart")');
        await act('key("keydown", { code:"KeyN", key:"Process", keyCode:229, isComposing:true })');
        assert.deepEqual(await messages(), [], 'Keys inside a live composition stay with the local input method');
        await down('KeyA', 'a');
        await up('KeyA', 'a');
        assert.deepEqual(await keys(), useRemoteIme ? ['down:raw:30', 'up:raw:30'] : ['down:a', 'up:a'],
          `Stale composing state inside the capture input must not deadlock typing (remote IME ${useRemoteIme})`);
      }

      // Fast Ctrl+V where Control is released before clipboard sync completes must still send Ctrl+V, never a bare "v".
      await reset();
      await down('ControlLeft', 'Control', 2);
      await down('KeyV', 'v', 2);
      await up('KeyV', 'v', 2);
      await up('ControlLeft', 'Control');
      await act('finishPasteSync()');
      await evaluate('new Promise(resolve => setTimeout(resolve, 0))');
      assert.deepEqual(await keys(), ['down:Control', 'up:Control', 'down:Control', 'down:v', 'up:v', 'up:Control'],
        'Fast Ctrl+V release during clipboard sync must send a complete Ctrl+V chord instead of a bare v');

      await reset();
      await down('ControlLeft', 'Control', 2);
      await evaluate(`(() => {
        const fixture = window.keyboardFixture;
        for (let i = 0; i < 2; i++) {
          fixture.key('keydown', { code: 'KeyV', key: 'v', ctrlKey: true });
          fixture.key('keyup', { code: 'KeyV', key: 'v', ctrlKey: true });
        }
        fixture.finishPasteSync();
      })()`);
      await up('ControlLeft', 'Control');
      assert.deepEqual(await keys(), ['down:Control', 'down:v', 'up:v', 'down:v', 'up:v', 'up:Control'],
        'Two quick paste shortcuts during one clipboard read must both reach the host');

      const startPaste = async () => {
        await down('ControlLeft', 'Control', 2);
        await down('KeyV', 'v', 2);
        await up('KeyV', 'v', 2);
      };
      await reset();
      await startPaste();
      await up('ControlLeft', 'Control');
      await down('ShiftLeft', 'Shift', 8);
      await down('Tab', 'Tab', 8);
      await up('Tab', 'Tab', 8);
      await up('ShiftLeft', 'Shift');
      await act('ime("compositionstart")');
      await act('ime("compositionend", "下一栏")');
      await evaluate('new Promise(resolve => setTimeout(resolve, 160))');
      await down('Enter', 'Enter');
      await up('Enter', 'Enter');
      assert.deepEqual(await keys(), ['down:Control', 'up:Control'], 'A slow clipboard read must not time out into a stale paste');
      assert.equal((await messages()).length, 2, 'IME text must not overtake paste and Tab');
      assert.equal(await act('finishPasteSync()'), true, 'An uninterrupted read can upload the clipboard');
      assert.deepEqual((await messages()).map(m => m.text ?? m.action + ':' + (m.control ?? m.chr)), [
        'down:Control', 'up:Control', 'down:Control', 'down:v', 'up:v', 'up:Control',
        'down:Shift', 'down:Tab', 'up:Tab', 'up:Shift', '下一栏', 'down:Enter', 'up:Enter',
      ], 'Paste, field navigation, composition and submission keep their original order');

      await reset();
      await startPaste();
      await down('KeyS', 's', 2);
      await up('KeyS', 's', 2);
      await up('ControlLeft', 'Control');
      await act('finishPasteSync()');
      assert.deepEqual(await keys(), ['down:Control', 'down:v', 'up:v', 'down:s', 'up:s', 'up:Control'],
        'Ctrl+V then Ctrl+S with Control held must keep both shortcuts intact');

      await reset();
      await down('ControlLeft', 'Control', 2);
      await down('KeyV', 'v', 2);
      await down('KeyV', 'v', 2, true);
      await act('finishPasteSync(false)');
      await down('KeyV', 'v', 2, true);
      await up('KeyV', 'v', 2);
      await up('ControlLeft', 'Control');
      assert.deepEqual(await keys(), ['down:Control', 'up:Control'], 'A failed read must suppress paste and its repeats');

      await reset();
      await startPaste();
      await up('ControlLeft', 'Control');
      await down('KeyX', 'x');
      await up('KeyX', 'x');
      await act('finishPasteSync(false)');
      assert.deepEqual(await keys(), ['down:Control', 'up:Control', 'down:x', 'up:x'],
        'A rejected paste must not discard independent typing');

      for (const cancel of ['blur()', 'hidden(true)', 'setState({ menu: true })', 'setState({ viewOnly: true })']) {
        await reset();
        await startPaste();
        await down('KeyS', 's', 2);
        await act(cancel);
        await act('hidden(false)');
        await act('setState({ menu: false, viewOnly: false })');
        assert.equal(await act('finishPasteSync()'), false, cancel + ' must invalidate the clipboard read');
        await up('KeyS', 's', 2);
        await up('ControlLeft', 'Control');
        assert.deepEqual(await keys(), ['down:Control', 'up:Control'], cancel + ' must cancel pending paste and queued input');
      }

      await reset();
      await startPaste();
      await down('KeyS', 's', 2);
      await up('ControlLeft', 'Control');
      await evaluate(`document.querySelector('input').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
      assert.equal(await evaluate("document.activeElement === document.querySelector('input')"), true);
      assert.equal(await act('finishPasteSync()'), false, 'A remote click without blur must invalidate a pending clipboard read');
      await down('KeyS', 's', 0, true);
      await up('KeyS', 's');
      assert.deepEqual(await keys(), ['down:Control', 'up:Control'], 'A click drops queued keys and repeats before the target changes');
      await startPaste();
      await up('ControlLeft', 'Control');
      await act('finishPasteSync()');
      assert.deepEqual((await keys()).slice(-4), ['down:Control', 'down:v', 'up:v', 'up:Control'],
        'A new paste at the new target works normally');

      await reset();
      await act('setState({ menu: true })');
      await down('Escape', 'Escape');
      await down('Escape', 'Escape', 0, true);
      await up('Escape', 'Escape');
      assert.deepEqual(await keys(), [], 'Holding Escape to close the menu must not send repeats to the host');
      await down('Escape', 'Escape');
      await up('Escape', 'Escape');
      assert.deepEqual(await keys(), ['down:Escape', 'up:Escape'], 'The next Escape must work on the host');

      // Windows -> macOS Ctrl-to-Command mapping: Ctrl+C sends Meta+c and Ctrl+V syncs clipboard then sends Meta+v.
      await reset();
      await act('setState({ shortcutModifier:"Meta", swapCtrlMeta:true })');
      await down('ControlLeft', 'Control', 2);
      await down('KeyC', 'c', 2);
      await up('KeyC', 'c', 2);
      await up('ControlLeft', 'Control');
      assert.deepEqual(await keys(), ['down:Meta', 'down:c', 'up:c', 'up:Meta'],
        'With swapCtrlMeta enabled on remote macOS, Ctrl+C must send Command+C');
      await act('clear()');
      await down('ControlLeft', 'Control', 2);
      await down('KeyV', 'v', 2);
      await up('KeyV', 'v', 2);
      await up('ControlLeft', 'Control');
      await act('finishPasteSync()');
      await evaluate('new Promise(resolve => setTimeout(resolve, 0))');
      assert.deepEqual(await keys(), ['down:Meta', 'up:Meta', 'down:Meta', 'down:v', 'up:v', 'up:Meta'],
        'With swapCtrlMeta enabled on remote macOS, Ctrl+V must trigger clipboard sync and send Command+V');

      // Remote macOS shortcuts use Map hardware keycodes (even without useRemoteIme), survive local IME Process/229,
      // support physical Alt->Command alignment, and release held modifiers if the mapping changes mid-session.
      await reset();
      await act('setState({ remotePlatform:"Mac OS", shortcutModifier:"Meta", modifierMap:{ Control:"Meta", Alt:"Alt", Meta:"Control" } })');
      await down('ControlLeft', 'Control', 2);
      await act('key("keydown", { code:"KeyC", key:"Process", keyCode:229, ctrlKey:true })');
      await up('KeyC', 'c', 2);
      await up('ControlLeft', 'Control');
      assert.deepEqual(await keys(), ['down:raw:55', 'down:raw:8', 'up:raw:8', 'up:raw:55'],
        'Win -> Mac Ctrl+C must send macOS Map hardware keycodes even when local IME reports Process/229');
      await act('clear()');
      await down('ControlLeft', 'Control', 2);
      await down('KeyV', 'v', 2);
      await up('KeyV', 'v', 2);
      await up('ControlLeft', 'Control');
      await act('finishPasteSync()');
      await evaluate('new Promise(resolve => setTimeout(resolve, 0))');
      assert.deepEqual(await keys(), ['down:raw:55', 'up:raw:55', 'down:raw:55', 'down:raw:9', 'up:raw:9', 'up:raw:55'],
        'Fast Ctrl+V on remote macOS must send Map hardware keycodes after clipboard sync');
      await act('clear()');
      await act('setState({ modifierMap:{ Control:"Control", Alt:"Meta", Meta:"Alt" } })');
      await down('AltLeft', 'Alt', 1);
      await down('KeyV', 'v', 1);
      await up('KeyV', 'v', 1);
      await up('AltLeft', 'Alt');
      await act('finishPasteSync()');
      await evaluate('new Promise(resolve => setTimeout(resolve, 0))');
      assert.deepEqual(await keys(), ['down:raw:55', 'up:raw:55', 'down:raw:55', 'down:raw:9', 'up:raw:9', 'up:raw:55'],
        'Physical Alt->Command mapping on remote macOS must sync clipboard and send Command+V on Alt+V');
      await act('clear()');
      await down('AltLeft', 'Alt', 1);
      await act('setState({ modifierMap:{ Control:"Control", Alt:"Alt", Meta:"Meta" } })');
      assert.deepEqual(await keys(), ['down:raw:55', 'up:raw:55'],
        'Changing modifier mapping while a modifier is held must release it cleanly');

      // Ordinary physical keys still use the remote IME and keyboard layout.
      await reset();
      await act('setState({ useRemoteIme:true, remotePlatform:"Mac OS" })');
      await down('KeyA', 'a');
      await up('KeyA', 'a');
      for (const [code, value] of [['KeyK', 'k'], ['KeyI', 'i'], ['Space', ' '], ['Enter', 'Enter']]) {
        await down(code, value);
        await up(code, value);
      }
      assert.deepEqual(await keys(), [
        'down:raw:0', 'up:raw:0', 'down:raw:40', 'up:raw:40', 'down:raw:34', 'up:raw:34',
        'down:raw:49', 'up:raw:49', 'down:raw:36', 'up:raw:36',
      ], 'Japanese romaji A K I followed by conversion and confirmation sends the A key exactly once');

      await act('clear()');
      await act('key("keydown", { code:"KeyN", key:"Process", keyCode:229 })');
      await act('ime("compositionstart")');
      await act('key("keydown", { code:"KeyI", key:"Process", keyCode:229, isComposing:true })');
      await act('key("keyup", { code:"KeyI", key:"i", isComposing:true })');
      assert.deepEqual(await messages(), [], 'Local preedit keys must not also reach the remote IME');
      await act('ime("compositionend", "你好")');
      await down('Enter', 'Enter');
      await up('Enter', 'Enter');
      assert.deepEqual(await messages(), [{ type: 'text', text: '你好' }]);

      await reset();
      await act('setState({ useRemoteIme:true, remotePlatform:"Windows" })');
      await down('Convert', 'Process');
      await up('Convert', 'Convert');
      await down('IntlYen', '¥');
      await up('IntlYen', '¥');
      await down('Lang1', 'HangulMode');
      await act('blur()');
      await act('key("keyup", { code:"Unidentified", key:"HangulMode" })');
      await act('key("keyup", { code:"", key:"HanjaMode" })');
      assert.deepEqual(await keys(), [
        'down:raw:121', 'up:raw:121', 'down:raw:125', 'up:raw:125',
        'down:raw:114', 'up:raw:114', 'down:raw:113', 'up:raw:113',
      ], 'Each language key toggles once, including release-only keys and releases after blur');
      await act('setState({ viewOnly:true })');
      await act('clear()');
      await act('key("keyup", { code:"", key:"HangulMode" })');
      assert.deepEqual(await messages(), []);

      // Wubi uses Space to commit the candidate produced by Q.
      for (const [platform, q, space] of [['Windows', 0x10, 0x39], ['Mac OS', 0x0c, 0x31], ['Linux', 24, 65]]) {
        await reset();
        await act(`setState({ useRemoteIme:true, remotePlatform:${JSON.stringify(platform)} })`);
        await down('KeyQ', 'q');
        await up('KeyQ', 'q');
        await down('Space', ' ');
        await up('Space', ' ');
        assert.deepEqual(await messages(), [
          { type: 'key', action: 'down', mode: 'map', rawCode: q },
          { type: 'key', action: 'up', mode: 'map', rawCode: q },
          { type: 'key', action: 'down', mode: 'map', rawCode: space },
          { type: 'key', action: 'up', mode: 'map', rawCode: space },
        ], platform);
      }

      await reset();
      await act('setState({ useRemoteIme:true, remotePlatform:"Mac OS", swapCtrlMeta:true })');
      await down('ControlLeft', 'Control', 2);
      await down('ControlRight', 'Control', 2);
      await up('ControlLeft', 'Control', 2);
      await down('KeyC', 'c', 2);
      await act('blur()');
      assert.deepEqual(await keys(), [
        'down:raw:55', 'down:raw:54', 'up:raw:55', 'down:raw:8', 'up:raw:8', 'up:raw:54',
      ], 'Physical Command keys keep their side and release after held characters on blur');

      await reset();
      await down('ControlLeft', 'Control', 2);
      await down('AltLeft', 'Alt', 3);
      await down('ShiftLeft', 'Shift', 11);
      await down('KeyF', 'F', 11);
      await down('KeyF', 'F', 11, true);
      assert.equal(await act('fullscreenToggles()'), 1, 'Ctrl+Alt+Shift+F must toggle fullscreen once and ignore key repeat');
      const afterFullscreenShortcut = await keys();
      assert.equal(afterFullscreenShortcut.some(entry => entry.endsWith(':F') || entry.endsWith(':f')), false,
        'Fullscreen shortcut must not leak F to the remote host');
      assert.deepEqual(afterFullscreenShortcut.slice(-3), ['up:Shift', 'up:Alt', 'up:Control'],
        'Fullscreen shortcut must release held modifiers on the remote host');
      await up('KeyF', 'F', 11);
      await up('ShiftLeft', 'Shift', 3);
      await up('AltLeft', 'Alt', 2);
      await up('ControlLeft', 'Control');
      assert.deepEqual(await keys(), afterFullscreenShortcut);

      for (const patch of [{ viewOnly: true }, { menu: true }]) {
        await reset();
        await act(`setState(${JSON.stringify(patch)})`);
        await down('KeyF', 'F', 11);
        await up('KeyF', 'F', 11);
        assert.equal(await act('fullscreenToggles()'), 1, `Fullscreen shortcut should work in ${JSON.stringify(patch)}`);
      }
      for (const patch of [{ dialog: true }, { phase: 'idle' }]) {
        await reset();
        await act(`setState(${JSON.stringify(patch)})`);
        await down('KeyF', 'F', 11);
        await up('KeyF', 'F', 11);
        assert.equal(await act('fullscreenToggles()'), 0, `Fullscreen shortcut must not fire in ${JSON.stringify(patch)}`);
      }

      // Native file paste on the remote desktop cancels remote KeyV and releases held modifiers.
      const isMacHost = await evaluate('/Mac/i.test(navigator.platform || navigator.userAgent)');
      const localPasteMod = isMacHost
        ? { code: 'MetaLeft', key: 'Meta', bit: 4, label: 'Meta', shortcutModifier: 'Meta' }
        : { code: 'ControlLeft', key: 'Control', bit: 2, label: 'Control', shortcutModifier: 'Control' };

      const beginNativePaste = async syncPaste => {
        await reset();
        await act(`setState({ filePaste: true, syncPaste: ${syncPaste}, shortcutModifier: ${JSON.stringify(localPasteMod.shortcutModifier)} })`);
        await down(localPasteMod.code, localPasteMod.key, localPasteMod.bit);
        await down('KeyV', 'v', localPasteMod.bit);
      };
      const endNativePaste = async () => {
        await up('KeyV', 'v', localPasteMod.bit);
        await up(localPasteMod.code, localPasteMod.key);
      };
      const modifierDown = `down:${localPasteMod.label}`;
      const modifierUp = `up:${localPasteMod.label}`;
      for (const sync of [false, true]) {
        await beginNativePaste(sync);
        await evaluate('new Promise(resolve => setTimeout(resolve, 40))');
        assert.deepEqual(await keys(), [modifierDown], 'A slow native paste must not send V before the browser identifies files');
        assert.equal(await act('finishPasteSync()'), undefined, 'Do not read local contents before classifying the paste');
        const file = await act('paste(["report.pdf"])');
        await endNativePaste();
        assert.equal(file.defaultPrevented, true, 'Pasting a file must prevent default browser insertion');
        assert.deepEqual(file.pastedFiles, ['report.pdf']);
        assert.deepEqual(await keys(), [modifierDown, modifierUp], 'Pasting a file must release the modifier without sending V');

        await beginNativePaste(sync);
        const text = await act('paste([])');
        assert.equal(text.defaultPrevented, true, 'Text must not be inserted into the capture input');
        if (sync) assert.equal(await act('finishPasteSync()'), true);
        await endNativePaste();
        assert.deepEqual(await keys(), [modifierDown, 'down:v', 'up:v', modifierUp], 'Text paste must still send V exactly once');

        await beginNativePaste(sync);
        await up('KeyV', 'v', localPasteMod.bit);
        if (sync) assert.equal(await act('finishPasteSync()'), true);
        await up(localPasteMod.code, localPasteMod.key);
        assert.deepEqual(await keys(), [modifierDown, 'down:v', 'up:v', modifierUp], 'Key release handles a missing native paste');

        if (isMacHost) {
          await beginNativePaste(sync);
          await up(localPasteMod.code, localPasteMod.key);
          if (sync) assert.equal(await act('finishPasteSync()'), true);
          assert.deepEqual(await keys(), sync
            ? [modifierDown, modifierUp, modifierDown, 'down:v', 'up:v', modifierUp]
            : [modifierDown, 'down:v', 'up:v', modifierUp], 'Command release handles a missing V-up');
        }

        await beginNativePaste(sync);
        await act('blur()');
        await endNativePaste();
        assert.equal(await act('finishPasteSync()'), undefined);
        assert.deepEqual(await keys(), [modifierDown, modifierUp], 'Blur cancels native paste and key release cannot replay it');
      }

      await beginNativePaste(true);
      await act('paste([])');
      await up('KeyV', 'v', localPasteMod.bit);
      await down('KeyV', 'v', localPasteMod.bit);
      assert.equal(await act('finishPasteSync()'), true);
      assert.deepEqual(await keys(), [modifierDown], 'A shared read cannot decide the next native paste');
      await act('paste([])');
      await endNativePaste();
      assert.deepEqual(await keys(), [modifierDown, 'down:v', 'up:v', 'down:v', 'up:v', modifierUp],
        'Two consecutive native text pastes retain both shortcuts in order');

      await reset();
      await act('setState({ filePaste: false, syncPaste: true, shortcutModifier: "Control" })');
      await act('key("keydown", { code:"", key:"Backspace" })');
      await act('key("keyup", { code:"", key:"Backspace" })');
      assert.deepEqual(await keys(), ['down:Backspace', 'up:Backspace']);
      await act('clear()');
      await down('ControlLeft', 'Control', 2);
      await down('KeyZ', 'z', 2);
      await act('unmount()');
      assert.deepEqual((await keys()).slice(-2), ['up:z', 'up:Control']);
      const unmounted = await keys();
      await up('KeyZ', 'z', 2);
      await up('ControlLeft', 'Control');
      assert.deepEqual(await keys(), unmounted);
      assert.deepEqual(await evaluate('window.keyboardResult.violations'), []);
    },
  });
});
