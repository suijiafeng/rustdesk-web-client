import assert from 'node:assert/strict';
import test from 'node:test';
import { controlFromKeyOrCode, remoteImeSwitchChord, remoteKeyboardProfile } from './keys';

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

test('maps extended desktop control keys and platform IME switch chords', () => {
  for (const key of ['Insert', 'PrintScreen', 'Pause', 'ScrollLock', 'NumLock', 'ContextMenu']) {
    assert.equal(controlFromKeyOrCode(key, key), key);
  }
  assert.deepEqual(remoteImeSwitchChord('Windows'), [{ control: 'Meta' }, { control: 'Space' }]);
  assert.deepEqual(remoteImeSwitchChord('macOS'), [{ control: 'Control' }, { control: 'Space' }]);
  assert.deepEqual(remoteImeSwitchChord('Linux'), [{ control: 'Control' }, { control: 'Space' }]);
});
