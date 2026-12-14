import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readShortcuts, resolveSoftShortcuts, shortcutId, shortcutPresets, writeShortcuts,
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

test('Tab is included by default while saved function keys and platform-aware presets round trip', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const storage = new Map<string, string>();
  const localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: storage.set.bind(storage) };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  assert.deepEqual(readShortcuts().map(item => item.key), ['Control', 'Alt', 'Shift', 'Meta', 'Escape', 'Tab']);
  const legacy = { key: 'a', modifiers: ['Control'] };
  storage.set('rd_web_soft_shortcuts', JSON.stringify([legacy, { key: 'Tab', modifiers: [] }]));
  assert.deepEqual(readShortcuts().map(item => item.key), ['Control', 'Alt', 'Shift', 'Meta', 'Escape', 'Tab', 'a']);
  const custom = [legacy, shortcutPresets([], 'macOS')[0]];
  writeShortcuts(custom);
  assert.deepEqual(readShortcuts(), custom);
  assert.deepEqual(resolveSoftShortcuts(readShortcuts(), 'Windows').map(item => shortcutId(item)), ['Control:a', 'Control:c']);
  writeShortcuts([]);
  assert.deepEqual(readShortcuts(), []);
});
