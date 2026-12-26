import { recordIssue } from './errorLog';
import type { I18nKey } from './i18n';
import { hardwareKeyCode, isModifier, remoteKeyboardProfile, shiftedVirtualCharacter } from './keys';

export interface SoftShortcut {
  modifiers: string[];
  key: string;
  usePrimaryModifier?: boolean;
}

export const STICKY_MODIFIERS = [
  { label: 'Ctrl', control: 'Control' },
  { label: 'Alt', control: 'Alt' },
  { label: 'Shift', control: 'Shift' },
  { label: 'Win', control: 'Meta' },
] as const;

type ControlKey = { control: string; width?: number } & (
  | { label: string; textKey?: I18nKey }
  | { label?: undefined; textKey: I18nKey }
);

export const FUNCTION_KEY_CHOICES: readonly ControlKey[] = [
  { label: 'Esc', control: 'Escape' },
  { label: 'Tab', control: 'Tab' },
  { control: 'Space', label: 'Space', textKey: 'softKeySpace' },
  { control: 'Enter', label: 'Enter', textKey: 'softKeyEnter' },
  { control: 'Backspace', label: 'Backspace', textKey: 'softKeyBackspace' },
  { control: 'CapsLock', label: 'Caps Lock', textKey: 'softKeyCapsLock' },
  { label: '←', control: 'ArrowLeft', textKey: 'softKeyArrowLeft' },
  { label: '↑', control: 'ArrowUp', textKey: 'softKeyArrowUp' },
  { label: '↓', control: 'ArrowDown', textKey: 'softKeyArrowDown' },
  { label: '→', control: 'ArrowRight', textKey: 'softKeyArrowRight' },
  { label: 'Home', control: 'Home' },
  { label: 'End', control: 'End' },
  { control: 'PageUp', label: 'Page Up', textKey: 'softKeyPageUp' },
  { control: 'PageDown', label: 'Page Down', textKey: 'softKeyPageDown' },
  { label: 'Del', control: 'Delete', textKey: 'softKeyDelete' },
] as const;

const IME_FUNCTION_KEYS: readonly ControlKey[] = [
  { control: 'Convert', label: '変換', textKey: 'softKeyConvert' },
  { control: 'NonConvert', label: '無変換', textKey: 'softKeyNonConvert' },
  { control: 'KanaMode', label: 'カナ/ひら' },
  { control: 'Lang1', label: '한/영', textKey: 'softKeyHangul' },
  { control: 'Lang2', label: '한자', textKey: 'softKeyHanja' },
  { control: 'Lang3', label: 'カタカナ' },
  { control: 'Lang4', label: 'ひらがな' },
  { control: 'Lang5', label: '半角/全角' },
  { control: 'IntlYen', label: '¥' },
  { control: 'IntlRo', label: 'ろ' },
  { control: 'IntlBackslash', label: 'ISO <>', textKey: 'softKeyIntlBackslash' },
  { control: 'NumpadComma', label: 'Keypad comma', textKey: 'softKeyNumpadComma' },
];

export function isImeFunctionKey(code: string): boolean {
  return IME_FUNCTION_KEYS.some(choice => choice.control === code);
}

export function imeFunctionKeys(platform: string): ControlKey[] {
  const mac = remoteKeyboardProfile(platform).shortcutModifier === 'Meta';
  return IME_FUNCTION_KEYS.filter(key => hardwareKeyCode(key.control, platform) !== null).map(key => {
    if (mac && key.control === 'Lang1') return { control: key.control, label: 'かな' };
    if (mac && key.control === 'Lang2') return { control: key.control, label: '英数' };
    return key;
  });
}

const SHORTCUT_STORAGE_KEY = 'rd_web_soft_function_keys';
const PREVIOUS_SHORTCUT_STORAGE_KEY = 'rd_web_soft_shortcuts';

export const DEFAULT_FUNCTION_KEYS: SoftShortcut[] = [
  ...STICKY_MODIFIERS.map(({ control }) => ({ key: control, modifiers: [] })),
  { key: 'Escape', modifiers: [] },
];

const PRESET_KEYS = ['c', 'v', 'a', 'z'];

export function isCtrlAltDelChord(key: string, modifiers: readonly string[]): boolean {
  return key === 'Delete' && modifiers.length === 2 && modifiers.includes('Control') && modifiers.includes('Alt');
}

// Only new presets follow the remote OS. Existing explicit Ctrl/Meta chords stay literal.
function resolveShortcut(shortcut: SoftShortcut, platform?: string): SoftShortcut {
  if (!shortcut.usePrimaryModifier || platform === undefined) return shortcut;
  return { ...shortcut, modifiers: [remoteKeyboardProfile(platform).shortcutModifier] };
}

export function shortcutId(shortcut: SoftShortcut, platform?: string): string {
  const { key, modifiers } = resolveShortcut(shortcut, platform);
  return `${[...modifiers].sort().join('-')}:${key}`;
}

export function resolveSoftShortcuts(shortcuts: readonly SoftShortcut[], platform?: string): SoftShortcut[] {
  const unique = new Map<string, SoftShortcut>();
  for (const shortcut of shortcuts) {
    const resolved = resolveShortcut(shortcut, platform);
    const id = shortcutId(resolved);
    if (!unique.has(id)) unique.set(id, resolved);
  }
  return [...unique.values()];
}

// Move the stored entries, not their platform-resolved copies. A preset and a
// literal chord can share a button on one host but be distinct on another.
export function moveShortcut(shortcuts: SoftShortcut[], from: string, to: string, platform?: string): SoftShortcut[] {
  const id = (shortcut: SoftShortcut) => shortcutId(shortcut, platform);
  const start = shortcuts.findIndex(item => id(item) === from);
  const end = shortcuts.findIndex(item => id(item) === to);
  if (start < 0 || end < 0 || start === end) return shortcuts;
  const moving = shortcuts.filter(item => id(item) === from);
  const others = shortcuts.filter(item => id(item) !== from);
  const target = others.findIndex(item => id(item) === to);
  others.splice(target + (start < end ? 1 : 0), 0, ...moving);
  return others;
}

export function shortcutPresets(visible: readonly SoftShortcut[], platform?: string): SoftShortcut[] {
  const { shortcutModifier: modifier, showCtrlAltDel } = remoteKeyboardProfile(platform);
  const presets = PRESET_KEYS.map(key => ({ key, modifiers: [modifier], usePrimaryModifier: true }));
  return resolveSoftShortcuts([
    ...presets,
    ...(showCtrlAltDel ? [{ key: 'Delete', modifiers: ['Control', 'Alt'] }] : []),
    ...visible.filter(shortcut => (shortcut.modifiers.length > 0 || shortcut.key.length === 1) &&
      (showCtrlAltDel || !isCtrlAltDelChord(shortcut.key, shortcut.modifiers))),
  ]);
}

export function readShortcuts(): SoftShortcut[] {
  try {
    const current = window.localStorage.getItem(SHORTCUT_STORAGE_KEY);
    const saved: unknown = JSON.parse(
      current ?? window.localStorage.getItem(PREVIOUS_SHORTCUT_STORAGE_KEY) ?? '[]',
    );
    if (!Array.isArray(saved)) return DEFAULT_FUNCTION_KEYS;
    const keys = saved.filter(
      (entry): entry is SoftShortcut =>
        typeof entry?.key === 'string' &&
        (FUNCTION_KEY_CHOICES.some((choice) => choice.control === entry.key) ||
          isImeFunctionKey(entry.key) ||
          isModifier(entry.key) ||
          /^[a-z0-9]$/.test(entry.key)) &&
        Array.isArray(entry.modifiers) &&
        entry.modifiers.every((value: unknown) => typeof value === 'string' && isModifier(value)) &&
        (entry.usePrimaryModifier === undefined || (entry.usePrimaryModifier === true &&
          PRESET_KEYS.includes(entry.key) && entry.modifiers.length === 1 &&
          ['Control', 'Meta'].includes(entry.modifiers[0]))) &&
        (!isModifier(entry.key) || entry.modifiers.length === 0),
    );
    return resolveSoftShortcuts(current === null ? [...DEFAULT_FUNCTION_KEYS, ...keys] : keys);
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
    return DEFAULT_FUNCTION_KEYS;
  }
}

export function writeShortcuts(next: SoftShortcut[]): void {
  try {
    window.localStorage.setItem(SHORTCUT_STORAGE_KEY, JSON.stringify(next));
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
    // The current session can continue to use its shortcuts if storage is unavailable.
  }
}

export type VirtualKey =
  | { chr: string; shifted: string; width?: number }
  | ControlKey;

function characterKeys(keys: string): VirtualKey[] {
  return [...keys].map(chr => ({ chr, shifted: shiftedVirtualCharacter(chr) }));
}

const shiftKey: ControlKey = { control: 'Shift', label: '⇧', textKey: 'softKeyShift', width: 1.5 };
const backspaceKey: ControlKey = { control: 'Backspace', label: '⌫', textKey: 'softKeyBackspace', width: 1.5 };

export const DIGIT_ROW: readonly VirtualKey[] = characterKeys('1234567890');

export const LETTER_ROWS: readonly (readonly VirtualKey[])[] = [
  characterKeys('qwertyuiop'),
  characterKeys('asdfghjkl'),
  [shiftKey, ...characterKeys('zxcvbnm'), backspaceKey],
];

export const SYMBOL_ROWS: readonly (readonly VirtualKey[])[] = [
  characterKeys(".,?!:;'\"/\\"),
  characterKeys('@#$%&*()-+'),
  [shiftKey, ...characterKeys('[]=`^<>'), backspaceKey],
];

export const KEYBOARD_BOTTOM_ROW: readonly VirtualKey[] = [
  { control: 'Space', textKey: 'softKeySpace', width: 6 },
  { control: 'Enter', textKey: 'softKeyEnter', width: 2.2 },
];
