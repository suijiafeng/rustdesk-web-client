import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FUNCTION_KEY_CHOICES, imeFunctionKeys, moveShortcut, readShortcuts, resolveSoftShortcuts, shortcutId, shortcutPresets, writeShortcuts,
} from './softKeyboardLayout';

test('keyboard presets follow the remote platform without changing explicit chords or duplicating keys', () => {
  const fixed = { key: 'c', modifiers: ['Control'] };
  const presets = shortcutPresets([fixed], 'Windows');
  assert.deepEqual(presets.map(shortcut => shortcutId(shortcut)), ['Control:c', 'Control:v', 'Control:a', 'Control:z']);
  const mac = resolveSoftShortcuts([...presets, fixed], 'Mac OS');
  assert.deepEqual(mac.map(shortcut => shortcutId(shortcut)), ['Meta:c', 'Meta:v', 'Meta:a', 'Meta:z', 'Control:c']);
  assert.deepEqual(resolveSoftShortcuts(mac, 'Linux'), presets);
  assert.equal(shortcutId(presets[0], 'macOS'), 'Meta:c');
  assert.equal(shortcutId(fixed, 'macOS'), 'Control:c');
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
  writeShortcuts([]);
  assert.deepEqual(readShortcuts(), []);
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
