import assert from 'node:assert/strict';
import test from 'node:test';
import { toHostMessage } from '../../shared/control';
import { sessionInputError } from '../../shared/sessionInput';
import { ControlKeyValues, decodeMessage, encodeMessage, KeyboardModeValues } from '../../shared/protos';
import { allWindowsShortcut, controlFromKeyOrCode, effectiveModifierMode, hardwareKeyCode, isImeEvent, mapPhysicalKeyDown, mapVirtualChord, remoteKeyboardProfile, resolveModifierMap } from './keys';

const keyEvent = (overrides: Partial<Parameters<typeof mapPhysicalKeyDown>[0]>) => ({
  code: '', key: '', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, repeat: false, ...overrides,
});

test('macOS Option shortcuts send the physical letter instead of the composed symbol', () => {
  assert.deepEqual(mapPhysicalKeyDown(keyEvent({ code: 'KeyA', key: 'å', altKey: true })), {
    type: 'key', action: 'down', chr: 'a', modifiers: ['Alt'],
  });
  assert.deepEqual(mapPhysicalKeyDown(keyEvent({ code: 'Digit1', key: '¡', altKey: true })), {
    type: 'key', action: 'down', chr: '1', modifiers: ['Alt'],
  });
  assert.deepEqual(mapPhysicalKeyDown(keyEvent({ code: 'KeyC', key: 'C', ctrlKey: true, shiftKey: true })), {
    type: 'key', action: 'down', chr: 'c', modifiers: ['Control', 'Shift'],
  });
});

test('shortcut case conversion preserves a single key without a physical code', () => {
  const key = mapPhysicalKeyDown(keyEvent({ key: 'İ', ctrlKey: true }));
  assert.ok(key && key.type === 'key');
  assert.equal(key.chr, 'İ');
  assert.equal(sessionInputError(key), undefined);
  assert.equal(toHostMessage(key)?.key_event?.chr, 'İ'.codePointAt(0));
});

test('remote macOS uses Command for shortcuts and offers Option instead of Alt', () => {
  for (const platform of ['Mac OS', 'macOS', ' Mac OS X ', 'Darwin']) {
    assert.deepEqual(remoteKeyboardProfile(platform), {
      altLabel: 'Option',
      metaLabel: 'Command',
      shortcutModifier: 'Meta',
      showCtrlAltDel: false,
    });
  }
});

test('remote Windows uses Control for shortcuts and offers Ctrl+Alt+Del', () => {
  assert.deepEqual(remoteKeyboardProfile('Windows'), {
    altLabel: 'Alt',
    metaLabel: 'Win',
    shortcutModifier: 'Control',
    showCtrlAltDel: true,
  });
  assert.deepEqual(remoteKeyboardProfile(), { altLabel: 'Alt', metaLabel: 'Meta', shortcutModifier: 'Control', showCtrlAltDel: false });
  assert.deepEqual(remoteKeyboardProfile('unknown'), remoteKeyboardProfile());
  assert.equal(remoteKeyboardProfile('Linux').metaLabel, 'Super');
});

test('maps extended desktop control keys', () => {
  for (const key of ['Insert', 'PrintScreen', 'Pause', 'ScrollLock', 'NumLock', 'ContextMenu']) {
    assert.equal(controlFromKeyOrCode(key, key), key);
  }
});

test('swapCtrlMeta maps physical Control to remote Command and Meta to remote Control', () => {
  assert.deepEqual(mapPhysicalKeyDown(keyEvent({ code: 'ControlLeft', key: 'Control', ctrlKey: true }), { swapCtrlMeta: true }), {
    type: 'key', action: 'down', control: 'Meta', modifiers: ['Meta'],
  });
  assert.deepEqual(mapPhysicalKeyDown(keyEvent({ code: 'MetaLeft', key: 'Meta', metaKey: true }), { swapCtrlMeta: true }), {
    type: 'key', action: 'down', control: 'Control', modifiers: ['Control'],
  });
  assert.deepEqual(mapPhysicalKeyDown(keyEvent({ code: 'KeyC', key: 'c', ctrlKey: true }), { swapCtrlMeta: true }), {
    type: 'key', action: 'down', chr: 'c', modifiers: ['Meta'],
  });
});

test('useRemoteIme sends KeyboardMode.Map hardware keycodes for remote OS IMEs (macOS/Windows/Linux)', () => {
  assert.equal(hardwareKeyCode('KeyA', 'Mac OS'), 0);
  assert.equal(hardwareKeyCode('KeyK', 'macOS'), 0x28);
  assert.equal(hardwareKeyCode('KeyA', 'Windows'), 0x1e);
  assert.equal(hardwareKeyCode('KeyA', 'Linux'), 38);

  const macA = mapPhysicalKeyDown(
    keyEvent({ code: 'KeyA', key: 'Process', keyCode: 229, isComposing: true }),
    { useRemoteIme: true, remotePlatform: 'Mac OS' },
  );
  assert.deepEqual(macA, { type: 'key', action: 'down', mode: 'map', rawCode: 0, modifiers: undefined });

  const wire = toHostMessage(macA!);
  assert.ok(wire);
  const decoded = decodeMessage(encodeMessage(wire));
  assert.equal(decoded.key_event?.mode, KeyboardModeValues.Map);
  assert.equal(decoded.key_event?.chr, 0);

  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'KeyN', key: 'Process', keyCode: 229, isComposing: true }), { useRemoteIme: true }),
    { type: 'key', action: 'down', chr: 'n', modifiers: undefined },
  );
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'Comma', key: '，' }), { useRemoteIme: true }),
    { type: 'key', action: 'down', chr: ',', modifiers: undefined },
  );
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'Comma', key: '《', shiftKey: true }), { useRemoteIme: true }),
    { type: 'key', action: 'down', chr: '<', modifiers: ['Shift'] },
  );
});

test('remote IME candidate keys encode their host keycodes on both press and release', () => {
  const codes = ['KeyQ', 'Space', 'ArrowDown', 'Backspace', 'Enter', 'NumpadEnter'];
  for (const [remotePlatform, expected] of Object.entries({
    Windows: [0x10, 0x39, 0xe050, 0x0e, 0x1c, 0xe01c],
    'Mac OS': [0x0c, 0x31, 0x7d, 0x33, 0x24, 0x4c],
    Linux: [24, 65, 116, 22, 36, 104],
  })) {
    for (const [index, code] of codes.entries()) {
      const mapped = mapPhysicalKeyDown(keyEvent({ code, key: 'Process', keyCode: 229 }), {
        useRemoteIme: true, remotePlatform,
      });
      assert.ok(mapped?.type === 'key');
      for (const action of ['down', 'up'] as const) {
        const wire = toHostMessage({ ...mapped, action });
        assert.ok(wire);
        const event = decodeMessage(encodeMessage(wire)).key_event;
        assert.ok(event);
        assert.equal(event.mode, KeyboardModeValues.Map);
        assert.equal(event.union, 'chr');
        assert.equal(event.chr, expected[index], `${remotePlatform} ${code} ${action}`);
        assert.equal(event.down ?? false, action === 'down');
      }
    }
  }
});

test('control keys without a hardware code use Legacy mode, including messages from older clients', () => {
  const options = { useRemoteIme: true };
  const fallback = mapPhysicalKeyDown(keyEvent({ code: 'Space', key: ' ' }), options);
  assert.deepEqual(fallback, { type: 'key', action: 'down', control: 'Space', modifiers: undefined });
  const wire = toHostMessage({ type: 'key', action: 'down', mode: 'map', control: 'Space' });
  assert.ok(wire);
  const event = decodeMessage(encodeMessage(wire)).key_event;
  assert.ok(event);
  assert.equal(event.mode ?? KeyboardModeValues.Legacy, KeyboardModeValues.Legacy);
  assert.equal(event.union, 'control_key');
  assert.equal(event.control_key, ControlKeyValues.Space);
});

test('international keyboard events encode the physical position for the target platform', () => {
  const codes = ['IntlBackslash', 'IntlRo', 'IntlYen', 'NumpadComma', 'Convert', 'NonConvert',
    'KanaMode', 'Lang1', 'Lang2', 'Lang3', 'Lang4', 'Lang5'];
  for (const [remotePlatform, expected] of Object.entries({
    Windows: [0x56, 0x73, 0x7d, 0x7e, 0x79, 0x7b, 0x70, 0x72, 0x71, 0x78, 0x77, 0x76],
    Linux: [94, 97, 132, 129, 100, 102, 101, 130, 131, 98, 99, 93],
    macOS: [10, 94, 93, 95, null, null, null, 104, 102, null, null, null],
  })) {
    for (const [i, code] of codes.entries()) {
      const mapped = mapPhysicalKeyDown(keyEvent({ code, key: 'Process', keyCode: 229 }), { useRemoteIme: true, remotePlatform });
      if (expected[i] === null) {
        assert.equal(mapped, null);
        continue;
      }
      assert.ok(mapped?.type === 'key');
      const wire = toHostMessage(mapped);
      assert.ok(wire);
      const event = decodeMessage(encodeMessage(wire)).key_event;
      assert.deepEqual([event?.mode, event?.union, event?.chr], [KeyboardModeValues.Map, 'chr', expected[i]], code);
    }
  }
  assert.equal(isImeEvent({ code: 'Lang1', key: 'HangulMode' }), true);
  assert.equal(mapPhysicalKeyDown(keyEvent({ code: 'Convert', key: 'Convert' })), null);
});

test('virtual keyboard maps sticky modifiers, shifted symbols and saved IME keys', () => {
  const win = (parts: Parameters<typeof mapVirtualChord>[0]) => mapVirtualChord(parts, 'Windows')?.keys.map(key => key.rawCode);
  assert.deepEqual(win([{ control: 'Control' }, { chr: 'c' }]), [0x1d, 0x2e]);
  assert.deepEqual(win([{ chr: '!' }]), [0x2a, 0x02]);
  assert.deepEqual(win([{ control: 'Shift' }, { chr: '!' }]), [0x2a, 0x02]);
  assert.deepEqual(win([{ control: 'Convert' }]), [0x79]);
  assert.equal(mapVirtualChord([{ control: 'Convert' }], 'Mac OS'), null);
  assert.deepEqual(win([{ control: 'CapsLock' }]), [0x3a]);
});

test('Caps Lock has a hardware code on every remote desktop platform', () => {
  assert.equal(hardwareKeyCode('CapsLock', 'Mac OS'), 0x39);
  assert.equal(hardwareKeyCode('CapsLock', 'Windows'), 0x3a);
  assert.equal(hardwareKeyCode('CapsLock', 'Linux'), 66);
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'CapsLock', key: 'CapsLock' }), { useRemoteIme: true, remotePlatform: 'Mac OS' }),
    { type: 'key', action: 'down', mode: 'map', rawCode: 0x39, modifiers: undefined },
  );
  assert.deepEqual(mapPhysicalKeyDown(keyEvent({ code: 'CapsLock', key: 'CapsLock' })), {
    type: 'key', action: 'down', control: 'CapsLock', modifiers: undefined,
  });
});

test('mapVirtualChord maps manually entered modifier and Space combinations to hardware keys', () => {
  assert.deepEqual(mapVirtualChord([{ control: 'Control' }, { control: 'Space' }], 'Mac OS'), {
    keys: [{ mode: 'map', rawCode: 0x3b }, { mode: 'map', rawCode: 0x31 }],
    modifiers: ['Control'],
  });
  assert.deepEqual(mapVirtualChord([{ control: 'Meta' }, { control: 'Space' }], 'Windows'), {
    keys: [{ mode: 'map', rawCode: 0xe05b }, { mode: 'map', rawCode: 0x39 }],
    modifiers: ['Meta'],
  });
  assert.deepEqual(mapVirtualChord([{ control: 'Meta' }, { control: 'Space' }], 'Linux'), {
    keys: [{ mode: 'map', rawCode: 133 }, { mode: 'map', rawCode: 65 }],
    modifiers: ['Meta'],
  });
});

test('resolveModifierMap handles all four OS combinations and mapping modes', () => {
  // auto preserves existing defaults: only Win -> Mac swaps Ctrl and Command.
  assert.deepEqual(resolveModifierMap('auto', false, 'Windows'), { Control: 'Control', Alt: 'Alt', Meta: 'Meta' });
  assert.deepEqual(resolveModifierMap('auto', true, 'Mac OS'), { Control: 'Control', Alt: 'Alt', Meta: 'Meta' });
  assert.deepEqual(resolveModifierMap('auto', false, 'Mac OS'), { Control: 'Meta', Alt: 'Alt', Meta: 'Control' });
  assert.deepEqual(resolveModifierMap('auto', true, 'Windows'), { Control: 'Control', Alt: 'Alt', Meta: 'Meta' });

  // direct keeps 1:1 on every pair.
  assert.deepEqual(resolveModifierMap('direct', false, 'Mac OS'), { Control: 'Control', Alt: 'Alt', Meta: 'Meta' });
  assert.deepEqual(resolveModifierMap('direct', true, 'Windows'), { Control: 'Control', Alt: 'Alt', Meta: 'Meta' });

  // swap swaps Ctrl and Meta on both cross-OS and same-OS pairs.
  assert.deepEqual(resolveModifierMap('swap', true, 'Windows'), { Control: 'Meta', Alt: 'Alt', Meta: 'Control' });
  assert.deepEqual(resolveModifierMap('swap', false, 'Mac OS'), { Control: 'Meta', Alt: 'Alt', Meta: 'Control' });

  // physical aligns bottom-row keys across Mac/Windows (Alt <-> Command/Win) while leaving same-OS 1:1.
  assert.deepEqual(resolveModifierMap('physical', false, 'Mac OS'), { Control: 'Control', Alt: 'Meta', Meta: 'Alt' });
  assert.deepEqual(resolveModifierMap('physical', true, 'Windows'), { Control: 'Control', Alt: 'Meta', Meta: 'Alt' });
  assert.deepEqual(resolveModifierMap('physical', false, 'Windows'), { Control: 'Control', Alt: 'Alt', Meta: 'Meta' });
  assert.deepEqual(resolveModifierMap('physical', true, 'Mac OS'), { Control: 'Control', Alt: 'Alt', Meta: 'Meta' });

  // effectiveModifierMode matches the resolved rule for UI labels.
  assert.equal(effectiveModifierMode('auto', false, 'Mac OS'), 'swap');
  assert.equal(effectiveModifierMode('auto', true, 'Windows'), 'direct');
  assert.equal(effectiveModifierMode('physical', true, 'Windows'), 'physical');
  assert.equal(effectiveModifierMode('physical', true, 'Mac OS'), 'direct');
});

test('remote macOS shortcuts send Map hardware keycodes even with local IME active', () => {
  const winToMacAuto = {
    modifierMap: resolveModifierMap('auto', false, 'Mac OS'),
    remotePlatform: 'Mac OS',
  };
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'ControlLeft', key: 'Control', ctrlKey: true }), winToMacAuto),
    { type: 'key', action: 'down', mode: 'map', rawCode: 0x37, modifiers: ['Meta'] },
  );
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'KeyC', key: 'c', ctrlKey: true }), winToMacAuto),
    { type: 'key', action: 'down', mode: 'map', rawCode: 0x08, modifiers: ['Meta'] },
  );
  // Windows local Chinese IME reporting Process/229 on Ctrl+C must still send Cmd+C.
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'KeyC', key: 'Process', keyCode: 229, ctrlKey: true }), winToMacAuto),
    { type: 'key', action: 'down', mode: 'map', rawCode: 0x08, modifiers: ['Meta'] },
  );
  // Shifted number shortcut (Cmd+Shift+4) sends Digit4 hardware keycode, not '$'.
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'Digit4', key: '$', ctrlKey: true, shiftKey: true }), winToMacAuto),
    { type: 'key', action: 'down', mode: 'map', rawCode: 0x15, modifiers: ['Meta', 'Shift'] },
  );
  // Plain typing without shortcut modifiers stays in Legacy mode.
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'KeyA', key: 'a' }), winToMacAuto),
    { type: 'key', action: 'down', chr: 'a', modifiers: undefined },
  );
  // Physical alignment on Win -> Mac maps Alt+W to Command+W and keeps Ctrl+C as Control+C.
  const winToMacPhysical = {
    modifierMap: resolveModifierMap('physical', false, 'Mac OS'),
    remotePlatform: 'Mac OS',
  };
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'AltLeft', key: 'Alt', altKey: true }), winToMacPhysical),
    { type: 'key', action: 'down', mode: 'map', rawCode: 0x37, modifiers: ['Meta'] },
  );
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'KeyW', key: 'w', altKey: true }), winToMacPhysical),
    { type: 'key', action: 'down', mode: 'map', rawCode: 0x0d, modifiers: ['Meta'] },
  );
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'KeyC', key: 'c', ctrlKey: true }), winToMacPhysical),
    { type: 'key', action: 'down', mode: 'map', rawCode: 0x08, modifiers: ['Control'] },
  );
});

test('Windows remote shortcuts keep Legacy mode, survive local IME Process/229, and respect AltGraph', () => {
  const macToWinSwap = {
    modifierMap: resolveModifierMap('swap', true, 'Windows'),
    remotePlatform: 'Windows',
  };
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'MetaLeft', key: 'Meta', metaKey: true }), macToWinSwap),
    { type: 'key', action: 'down', control: 'Control', modifiers: ['Control'] },
  );
  assert.deepEqual(
    mapPhysicalKeyDown(keyEvent({ code: 'KeyC', key: 'c', metaKey: true }), macToWinSwap),
    { type: 'key', action: 'down', chr: 'c', modifiers: ['Control'] },
  );
  // Windows -> Windows with local IME Process/229 during Ctrl+C falls back to physical letter.
  assert.deepEqual(
    mapPhysicalKeyDown(
      keyEvent({ code: 'KeyC', key: 'Process', keyCode: 229, ctrlKey: true }),
      { modifierMap: resolveModifierMap('auto', false, 'Windows'), remotePlatform: 'Windows' },
    ),
    { type: 'key', action: 'down', chr: 'c', modifiers: ['Control'] },
  );
  // AltGraph character input is not remapped as a shortcut.
  assert.deepEqual(
    mapPhysicalKeyDown(
      keyEvent({ code: 'KeyQ', key: '@', ctrlKey: true, altKey: true, altGraph: true }),
      { modifierMap: resolveModifierMap('auto', false, 'Mac OS'), remotePlatform: 'Mac OS' },
    ),
    { type: 'key', action: 'down', chr: '@', modifiers: ['Control', 'Alt'] },
  );
});

test('allWindowsShortcut maps each remote OS to its window-overview shortcut', () => {
  assert.deepEqual(allWindowsShortcut('Windows'), { parts: [{ control: 'Meta' }, { control: 'Tab' }], label: 'Win+Tab' });
  assert.deepEqual(mapVirtualChord(allWindowsShortcut('Windows').parts, 'Windows')?.keys.map(k => k.rawCode), [0xe05b, 0x0f]);

  for (const platform of ['Mac OS', 'macOS', 'Darwin']) {
    assert.deepEqual(allWindowsShortcut(platform), { parts: [{ control: 'Control' }, { control: 'ArrowUp' }], label: 'Control+↑' });
    assert.deepEqual(mapVirtualChord(allWindowsShortcut(platform).parts, platform)?.keys.map(k => k.rawCode), [0x3b, 0x7e]);
  }

  assert.deepEqual(allWindowsShortcut('Linux'), { parts: [{ control: 'Meta' }], label: 'Super' });
  assert.deepEqual(mapVirtualChord(allWindowsShortcut('Linux').parts, 'Linux')?.keys.map(k => k.rawCode), [133]);

  assert.deepEqual(allWindowsShortcut(), { parts: [{ control: 'Meta' }, { control: 'Tab' }], label: 'Meta+Tab' });
  assert.deepEqual(allWindowsShortcut('unknown'), allWindowsShortcut());
});

test('F1-F12 and Numpad keys resolve hardware keycodes on macOS, Windows, and Linux', () => {
  assert.equal(hardwareKeyCode('F1', 'Mac OS'), 0x7a);
  assert.equal(hardwareKeyCode('F12', 'Mac OS'), 0x6f);
  assert.equal(hardwareKeyCode('Numpad0', 'Mac OS'), 0x52);
  assert.equal(hardwareKeyCode('F1', 'Windows'), 0x3b);
  assert.equal(hardwareKeyCode('F12', 'Windows'), 0x58);
  assert.equal(hardwareKeyCode('NumpadDivide', 'Windows'), 0xe035);
  assert.equal(hardwareKeyCode('F1', 'Linux'), 67);
  assert.equal(hardwareKeyCode('F12', 'Linux'), 96);
  assert.equal(hardwareKeyCode('NumpadAdd', 'Linux'), 86);
});
