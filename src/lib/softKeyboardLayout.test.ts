import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FUNCTION_KEY_CHOICES, imeFunctionKeys, isCtrlAltDelChord, moveShortcut, readShortcuts, resolveSoftShortcuts, SHORTCUT_KEY_ROWS,
  shortcutFromEvent, shortcutId, shortcutPresets, writeShortcuts,
} from './softKeyboardLayout';
import { buildSoftKeyChord, mapVirtualChord } from './keys';

test('keyboard presets follow the remote platform without changing explicit chords or duplicating keys', () => {
  const fixed = { key: 'c', modifiers: ['Control'] };
  const presets = shortcutPresets([fixed], 'Windows');
  assert.deepEqual(presets.map(shortcut => shortcutId(shortcut)), ['Control:c', 'Control:v', 'Control:a', 'Control:z', 'Alt-Control:Delete']);
  const normalPresets = presets.filter(item => !isCtrlAltDelChord(item.key, item.modifiers));
  const mac = resolveSoftShortcuts([...normalPresets, fixed], 'Mac OS');
  assert.deepEqual(mac.map(shortcut => shortcutId(shortcut)), ['Meta:c', 'Meta:v', 'Meta:a', 'Meta:z', 'Control:c']);
  assert.deepEqual(resolveSoftShortcuts(mac, 'Linux'), normalPresets);
  assert.equal(shortcutId(presets[0], 'macOS'), 'Meta:c');
  assert.equal(shortcutId(fixed, 'macOS'), 'Control:c');
  assert.equal(shortcutId(shortcutPresets([], 'macOS')[0], ''), 'Control:c');
  assert.equal(shortcutId({key:'c',modifiers:['Meta']}, ''), 'Meta:c');
});

test('the original function row allows adding Tab and keeps saved keys and platform-aware presets', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const storage = new Map<string, string>();
  const localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: storage.set.bind(storage) };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  assert.deepEqual(readShortcuts().map(item => item.key), ['Control', 'Alt', 'Shift', 'Meta', 'Escape']);
  const legacy = { key: 'a', modifiers: ['Control'] };
  storage.set('rd_web_soft_shortcuts', JSON.stringify([legacy, { key: 'Tab', modifiers: [] }]));
  assert.deepEqual(readShortcuts().map(item => item.key), ['Control', 'Alt', 'Shift', 'Meta', 'Escape', 'a', 'Tab']);
  const custom = [legacy, shortcutPresets([], 'macOS')[0]];
  writeShortcuts(custom);
  assert.deepEqual(readShortcuts(), custom);
  assert.deepEqual(resolveSoftShortcuts(readShortcuts(), 'Windows').map(item => shortcutId(item)), ['Control:a', 'Control:c']);
  const explicit = { key: 'c', modifiers: ['Control'] };
  const adaptive = shortcutPresets([], 'Windows')[0];
  const chord = { key: 'F12', modifiers: ['Control', 'Shift'] };
  const fn = { key: 'F1', modifiers: [] };
  const zoom = { key: '=', modifiers: ['Meta'] };
  const valid = [adaptive, explicit, chord, fn, zoom];
  writeShortcuts([...valid, { ...chord, modifiers: ['Shift', 'Control'] },
    { key: 'F13', modifiers: [] }, { key: 'F0', modifiers: [] }, { key: 'CtrlAltDel', modifiers: [] },
    { key: 'LockScreen', modifiers: [] }, { key: 'Shift', modifiers: ['Control'] },
    { key: 'Delete', modifiers: ['Control', 'Control', 'Alt'] }, { key: 'F7', modifiers: ['Fn'] }]);
  assert.deepEqual(readShortcuts(), valid);
  assert.deepEqual(resolveSoftShortcuts(readShortcuts(), 'Mac OS').map(item => shortcutId(item)),
    ['Meta:c', 'Control:c', 'Control-Shift:F12', ':F1', 'Meta:=']);
  assert.deepEqual(resolveSoftShortcuts(readShortcuts(), 'Windows').map(item => shortcutId(item)),
    ['Control:c', 'Control-Shift:F12', ':F1', 'Meta:=']);
  assert.ok(shortcutPresets(valid, 'Windows').some(item => shortcutId(item) === ':F1'));
  writeShortcuts([]);
  assert.deepEqual(readShortcuts(), []);
});

test('custom shortcut key choices have hardware mappings on all desktop platforms', () => {
  for (const platform of ['Windows', 'Mac OS', 'Linux']) {
    for (const key of SHORTCUT_KEY_ROWS.flat()) {
      const parts = buildSoftKeyChord(['Alt', 'Shift'], key.length === 1 ? { chr: key } : { control: key });
      const result = mapVirtualChord(parts, platform);
      assert.equal(result?.keys.length, 3, `${platform}: ${key}`);
      assert.deepEqual(result?.modifiers, ['Alt', 'Shift']);
    }
  }
});

test('shortcut recording uses physical keys and leaves composition and dialog navigation alone', () => {
  const event = {
    ctrlKey: false, altKey: true, metaKey: false, shiftKey: false, code: 'KeyA', key: 'å',
    keyCode: 65, isComposing: false, getModifierState: () => false,
  };
  assert.deepEqual(shortcutFromEvent(event), { key: 'a', modifiers: ['Alt'] });
  assert.deepEqual(shortcutFromEvent({ ...event, code: 'Equal', key: '+', shiftKey: true, ctrlKey: true }),
    { key: '=', modifiers: ['Control', 'Alt', 'Shift'] });
  assert.deepEqual(shortcutFromEvent({ ...event, code: 'ArrowLeft', key: 'ArrowLeft', altKey: false, metaKey: true }),
    { key: 'ArrowLeft', modifiers: ['Meta'] });
  assert.deepEqual(shortcutFromEvent({ ...event, code: 'F12', key: 'F12', altKey: false }), { key: 'F12', modifiers: [] });
  for (const key of ['Tab', 'Escape', 'Enter', 'ArrowDown', 'Space', 'Control', 'F13']) {
    assert.equal(shortcutFromEvent({ ...event, code: key, key, altKey: false }), null, key);
  }
  for (const change of [{ isComposing: true }, { key: 'Process' }, { keyCode: 229 }, { key: 'Dead' },
    { code: 'Lang1' }, { ctrlKey: true, getModifierState: (key: string) => key === 'AltGraph' }]) {
    assert.equal(shortcutFromEvent({ ...event, ...change }), null);
  }
});

test('reordering visible keys preserves hidden IME keys, presets and explicit chords', () => {
  const preset = shortcutPresets([], 'Windows')[0];
  const literal = { key: 'c', modifiers: ['Control'] };
  const ime = { key: 'Convert', modifiers: [] };
  const tab = { key: 'Tab', modifiers: [] };
  const esc = { key: 'Escape', modifiers: [] };
  const saved = [preset, literal, ime, tab, esc];
  const next = moveShortcut(saved, 'Control:c', ':Escape', 'Windows');
  assert.deepEqual(next, [ime, tab, esc, preset, literal]);
  assert.deepEqual(resolveSoftShortcuts(next, 'macOS').map(item => shortcutId(item)),
    [':Convert', ':Tab', ':Escape', 'Meta:c', 'Control:c']);
  assert.deepEqual(moveShortcut(next, ':Escape', ':Tab'), [ime, esc, tab, preset, literal]);
  assert.deepEqual(saved, [preset, literal, ime, tab, esc]);
  assert.equal(moveShortcut(saved, ':Tab', ':Tab'), saved);
  assert.equal(moveShortcut(saved, ':Tab', ':Missing'), saved);
});

test('toolbar keys have locale-independent legends while retaining translated accessibility labels', () => {
  const keys = [...FUNCTION_KEY_CHOICES, ...imeFunctionKeys('Windows')];
  assert.ok(keys.every(key => key.label));
  for (const control of ['Space', 'Enter', 'Backspace']) {
    const key = keys.find(item => item.control === control);
    assert.equal(key?.label, control);
    assert.equal(key?.textKey, 'softKey' + control);
  }
});

test('Windows secure attention preset is optional, never a raw or approximate chord', () => {
  const cad = { key: 'Delete', modifiers: ['Control', 'Alt'] };
  assert.equal(isCtrlAltDelChord('Delete', ['Alt', 'Control']), true);
  assert.equal(isCtrlAltDelChord('Delete', ['Control', 'Alt', 'Shift']), false);
  assert.equal(isCtrlAltDelChord('Delete', ['Control', 'Control']), false);
  assert.equal(isCtrlAltDelChord('Backspace', ['Control', 'Alt']), false);
  assert.equal(shortcutPresets([cad], 'Windows').filter(item => isCtrlAltDelChord(item.key, item.modifiers)).length, 1);
  for (const platform of ['macOS', 'Linux', undefined]) {
    assert.equal(shortcutPresets([cad], platform).some(item => isCtrlAltDelChord(item.key, item.modifiers)), false);
  }
});
