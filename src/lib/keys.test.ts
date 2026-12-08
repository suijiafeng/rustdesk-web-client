import assert from 'node:assert/strict';
import test from 'node:test';
import { controlFromKeyOrCode, mapPhysicalKeyDown, remoteKeyboardProfile } from './keys';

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
  assert.equal(remoteKeyboardProfile().showCtrlAltDel, false);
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

test('useRemoteIme forwards raw physical ASCII keys even when local IME reports Process or CJK punctuation', () => {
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
