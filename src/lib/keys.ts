const CODE_TO_CONTROL: Record<string, string> = {
  Escape: 'Escape',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Space: 'Space',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Insert: 'Insert',
  PrintScreen: 'PrintScreen',
  Pause: 'Pause',
  ScrollLock: 'ScrollLock',
  NumLock: 'NumLock',
  ContextMenu: 'ContextMenu',
  AudioVolumeMute: 'AudioVolumeMute',
  AudioVolumeUp: 'AudioVolumeUp',
  AudioVolumeDown: 'AudioVolumeDown',
  CapsLock: 'CapsLock',
  ControlLeft: 'Control',
  ControlRight: 'Control',
  AltLeft: 'Alt',
  AltRight: 'Alt',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
  MetaLeft: 'Meta',
  MetaRight: 'Meta',
  F1: 'F1',
  F2: 'F2',
  F3: 'F3',
  F4: 'F4',
  F5: 'F5',
  F6: 'F6',
  F7: 'F7',
  F8: 'F8',
  F9: 'F9',
  F10: 'F10',
  F11: 'F11',
  F12: 'F12',
};

const KEY_TO_CONTROL: Record<string, string> = {
  Escape: 'Escape',
  Esc: 'Escape',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Del: 'Delete',
  Enter: 'Enter',
  ' ': 'Space',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Insert: 'Insert',
  PrintScreen: 'PrintScreen',
  Pause: 'Pause',
  ScrollLock: 'ScrollLock',
  NumLock: 'NumLock',
  ContextMenu: 'ContextMenu',
  AudioVolumeMute: 'AudioVolumeMute',
  AudioVolumeUp: 'AudioVolumeUp',
  AudioVolumeDown: 'AudioVolumeDown',
  CapsLock: 'CapsLock',
  Control: 'Control',
  Alt: 'Alt',
  Shift: 'Shift',
  Meta: 'Meta',
  F1: 'F1',
  F2: 'F2',
  F3: 'F3',
  F4: 'F4',
  F5: 'F5',
  F6: 'F6',
  F7: 'F7',
  F8: 'F8',
  F9: 'F9',
  F10: 'F10',
  F11: 'F11',
  F12: 'F12',
};

const MODIFIERS = new Set(['Control', 'Alt', 'Shift', 'Meta']);

export type ModifierMapping = 'auto' | 'direct' | 'swap' | 'physical';
export type ModifierKey = 'Control' | 'Alt' | 'Meta';
export type ModifierMap = Record<ModifierKey, ModifierKey>;

const IDENTITY_MODIFIER_MAP: ModifierMap = { Control: 'Control', Alt: 'Alt', Meta: 'Meta' };
const SWAP_CTRL_META_MAP: ModifierMap = { Control: 'Meta', Alt: 'Alt', Meta: 'Control' };
const PHYSICAL_CROSS_OS_MAP: ModifierMap = { Control: 'Control', Alt: 'Meta', Meta: 'Alt' };

export function isRemoteMacPlatform(platform?: string): boolean {
  const os = platform?.trim().toLowerCase();
  return os === 'mac os' || os === 'macos' || os === 'mac os x' || os === 'darwin';
}

export type EffectiveModifierMode = 'direct' | 'swap' | 'physical';

export function effectiveModifierMode(
  mapping: ModifierMapping,
  localMac: boolean,
  remotePlatform?: string,
): EffectiveModifierMode {
  if (mapping === 'direct') return 'direct';
  if (mapping === 'swap') return 'swap';
  const remoteMac = isRemoteMacPlatform(remotePlatform);
  if (mapping === 'physical') {
    return remotePlatform?.trim() && localMac !== remoteMac ? 'physical' : 'direct';
  }
  return !localMac && remoteMac ? 'swap' : 'direct';
}

export function resolveModifierMap(
  mapping: ModifierMapping,
  localMac: boolean,
  remotePlatform?: string,
): ModifierMap {
  const mode = effectiveModifierMode(mapping, localMac, remotePlatform);
  if (mode === 'swap') return SWAP_CTRL_META_MAP;
  if (mode === 'physical') return PHYSICAL_CROSS_OS_MAP;
  return IDENTITY_MODIFIER_MAP;
}

export function remoteKeyboardProfile(platform?: string) {
  const os = platform?.trim().toLowerCase();
  const mac = isRemoteMacPlatform(platform);
  return {
    altLabel: mac ? 'Option' : 'Alt',
    metaLabel: mac ? 'Command' : os === 'linux' ? 'Super' : 'Win',
    shortcutModifier: mac ? 'Meta' : 'Control',
    showCtrlAltDel: os === 'windows',
  } as const;
}

/**
 * Resolves a RustDesk control key name from physical `code` first, falling back to `key`
 * (important for mobile soft keyboards where `event.code` is often empty or 'Unidentified').
 */
export function controlFromKeyOrCode(code: string, key?: string): string | null {
  const byCode = CODE_TO_CONTROL[code];
  if (byCode) return byCode;
  if (key) {
    return KEY_TO_CONTROL[key] ?? null;
  }
  return null;
}

export function isModifier(name: string): boolean {
  return MODIFIERS.has(name);
}

interface ImeKeyEvent {
  isComposing?: boolean;
  code?: string;
  key?: string;
  keyCode?: number;
}

export const IME_CONFIRM_WINDOW_MS = 80;

export function isImeCompositionEvent(ev: ImeKeyEvent): boolean {
  return ev.isComposing === true || ev.key === 'Process' || ev.key === 'Dead' || ev.keyCode === 229;
}

export function isImeLanguageKey(ev: ImeKeyEvent): boolean {
  return Boolean(
    (ev.key && Object.hasOwn(IME_CODE_BY_KEY, ev.key)) ||
    (ev.code && /^(?:Lang[1-5]|Convert|NonConvert|KanaMode)$/.test(ev.code)),
  );
}

export function isImeEvent(ev: ImeKeyEvent): boolean {
  return isImeCompositionEvent(ev) || isImeLanguageKey(ev);
}

export function isPrintableAscii(ch: string): boolean {
  if (ch.length !== 1) return false;
  const cp = ch.charCodeAt(0);
  return cp >= 0x21 && cp <= 0x7e;
}

export interface KeyMappingOptions {
  swapCtrlMeta?: boolean;
  modifierMap?: ModifierMap;
  useRemoteIme?: boolean;
  remotePlatform?: string;
}

function effectiveModifierMap(options?: KeyMappingOptions): ModifierMap | undefined {
  if (options?.modifierMap) return options.modifierMap;
  if (options?.swapCtrlMeta) return SWAP_CTRL_META_MAP;
  return undefined;
}

export function activeModifiers(
  ev: {
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    metaKey: boolean;
    altGraph?: boolean;
  },
  options?: KeyMappingOptions,
): string[] {
  const map = ev.altGraph ? undefined : effectiveModifierMap(options);
  const mods: string[] = [];
  if (ev.ctrlKey) mods.push(map ? map.Control : 'Control');
  if (ev.altKey) mods.push(map ? map.Alt : 'Alt');
  if (ev.shiftKey) mods.push('Shift');
  if (ev.metaKey) mods.push(map ? map.Meta : 'Meta');
  return mods;
}

export interface KeyboardEventLike {
  code: string;
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  repeat: boolean;
  isComposing?: boolean;
  keyCode?: number;
  altGraph?: boolean;
}

export type MappedKeyMessage =
  | {
      type: 'key';
      action: 'down' | 'up';
      mode?: 'legacy' | 'map';
      control?: string;
      chr?: string;
      rawCode?: number;
      modifiers?: string[];
    }
  | { type: 'text'; text: string };

const MAC_KEYCODES: Record<string, number> = {
  KeyA: 0x00, KeyS: 0x01, KeyD: 0x02, KeyF: 0x03, KeyH: 0x04, KeyG: 0x05,
  KeyZ: 0x06, KeyX: 0x07, KeyC: 0x08, KeyV: 0x09, KeyB: 0x0b, KeyQ: 0x0c,
  KeyW: 0x0d, KeyE: 0x0e, KeyR: 0x0f, KeyY: 0x10, KeyT: 0x11,
  Digit1: 0x12, Digit2: 0x13, Digit3: 0x14, Digit4: 0x15, Digit6: 0x16,
  Digit5: 0x17, Equal: 0x18, Digit9: 0x19, Digit7: 0x1a, Minus: 0x1b,
  Digit8: 0x1c, Digit0: 0x1d, BracketRight: 0x1e, KeyO: 0x1f, KeyU: 0x20,
  BracketLeft: 0x21, KeyI: 0x22, KeyP: 0x23, KeyL: 0x25, KeyJ: 0x26,
  Quote: 0x27, KeyK: 0x28, Semicolon: 0x29, Backslash: 0x2a, Comma: 0x2b,
  Slash: 0x2c, KeyN: 0x2d, KeyM: 0x2e, Period: 0x2f, Backquote: 0x32,
  Space: 0x31, Enter: 0x24, NumpadEnter: 0x4c, Tab: 0x30, Escape: 0x35,
  Backspace: 0x33, Delete: 0x75, Home: 0x73, End: 0x77, PageUp: 0x74, PageDown: 0x79,
  ArrowLeft: 0x7b, ArrowRight: 0x7c, ArrowDown: 0x7d, ArrowUp: 0x7e,
  ShiftLeft: 0x38, ShiftRight: 0x3c, ControlLeft: 0x3b, ControlRight: 0x3e,
  AltLeft: 0x3a, AltRight: 0x3d, MetaLeft: 0x37, MetaRight: 0x36,
  IntlBackslash: 0x0a, IntlYen: 0x5d, IntlRo: 0x5e, NumpadComma: 0x5f,
  Lang1: 0x68, Lang2: 0x66, // JIS Kana and Eisu
  CapsLock: 0x39,
  F1: 0x7a, F2: 0x78, F3: 0x63, F4: 0x76, F5: 0x60, F6: 0x61,
  F7: 0x62, F8: 0x64, F9: 0x65, F10: 0x6d, F11: 0x67, F12: 0x6f,
  Numpad0: 0x52, Numpad1: 0x53, Numpad2: 0x54, Numpad3: 0x55, Numpad4: 0x56,
  Numpad5: 0x57, Numpad6: 0x58, Numpad7: 0x59, Numpad8: 0x5b, Numpad9: 0x5c,
  NumpadDecimal: 0x41, NumpadMultiply: 0x43, NumpadAdd: 0x45,
  NumpadDivide: 0x4b, NumpadSubtract: 0x4e, NumpadEqual: 0x51,
};

const WIN_SCANCODES: Record<string, number> = {
  Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06,
  Digit6: 0x07, Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b,
  Minus: 0x0c, Equal: 0x0d,
  KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15,
  KeyU: 0x16, KeyI: 0x17, KeyO: 0x18, KeyP: 0x19, BracketLeft: 0x1a, BracketRight: 0x1b,
  KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22, KeyH: 0x23,
  KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26, Semicolon: 0x27, Quote: 0x28,
  Backquote: 0x29, Backslash: 0x2b,
  KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31,
  KeyM: 0x32, Comma: 0x33, Period: 0x34, Slash: 0x35,
  Space: 0x39, Enter: 0x1c, NumpadEnter: 0xe01c, Tab: 0x0f, Escape: 0x01,
  Backspace: 0x0e, Delete: 0xe053, Home: 0xe047, End: 0xe04f, PageUp: 0xe049, PageDown: 0xe051,
  ArrowLeft: 0xe04b, ArrowRight: 0xe04d, ArrowDown: 0xe050, ArrowUp: 0xe048,
  ShiftLeft: 0x2a, ShiftRight: 0x36, ControlLeft: 0x1d, ControlRight: 0xe01d,
  AltLeft: 0x38, AltRight: 0xe038, MetaLeft: 0xe05b, MetaRight: 0xe05c,
  IntlBackslash: 0x56, IntlYen: 0x7d, IntlRo: 0x73, NumpadComma: 0x7e,
  Convert: 0x79, NonConvert: 0x7b, KanaMode: 0x70,
  Lang1: 0x72, Lang2: 0x71, Lang3: 0x78, Lang4: 0x77, Lang5: 0x76,
  CapsLock: 0x3a,
  F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40,
  F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44, F11: 0x57, F12: 0x58,
  Numpad0: 0x52, Numpad1: 0x4f, Numpad2: 0x50, Numpad3: 0x51, Numpad4: 0x4b,
  Numpad5: 0x4c, Numpad6: 0x4d, Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49,
  NumpadDecimal: 0x53, NumpadMultiply: 0x37, NumpadAdd: 0x4e,
  NumpadDivide: 0xe035, NumpadSubtract: 0x4a,
};

const LINUX_KEYCODES: Record<string, number> = {
  Digit1: 10, Digit2: 11, Digit3: 12, Digit4: 13, Digit5: 14,
  Digit6: 15, Digit7: 16, Digit8: 17, Digit9: 18, Digit0: 19,
  Minus: 20, Equal: 21,
  KeyQ: 24, KeyW: 25, KeyE: 26, KeyR: 27, KeyT: 28, KeyY: 29,
  KeyU: 30, KeyI: 31, KeyO: 32, KeyP: 33, BracketLeft: 34, BracketRight: 35,
  KeyA: 38, KeyS: 39, KeyD: 40, KeyF: 41, KeyG: 42, KeyH: 43,
  KeyJ: 44, KeyK: 45, KeyL: 46, Semicolon: 47, Quote: 48,
  Backquote: 49, Backslash: 51,
  KeyZ: 52, KeyX: 53, KeyC: 54, KeyV: 55, KeyB: 56, KeyN: 57,
  KeyM: 58, Comma: 59, Period: 60, Slash: 61,
  Space: 65, Enter: 36, NumpadEnter: 104, Tab: 23, Escape: 9,
  Backspace: 22, Delete: 119, Home: 110, End: 115, PageUp: 112, PageDown: 117,
  ArrowLeft: 113, ArrowRight: 114, ArrowDown: 116, ArrowUp: 111,
  ShiftLeft: 50, ShiftRight: 62, ControlLeft: 37, ControlRight: 105,
  AltLeft: 64, AltRight: 108, MetaLeft: 133, MetaRight: 134,
  IntlBackslash: 94, IntlYen: 132, IntlRo: 97, NumpadComma: 129,
  Convert: 100, NonConvert: 102, KanaMode: 101,
  Lang1: 130, Lang2: 131, Lang3: 98, Lang4: 99, Lang5: 93,
  CapsLock: 66,
  F1: 67, F2: 68, F3: 69, F4: 70, F5: 71, F6: 72,
  F7: 73, F8: 74, F9: 75, F10: 76, F11: 95, F12: 96,
  Numpad0: 90, Numpad1: 87, Numpad2: 88, Numpad3: 89, Numpad4: 83,
  Numpad5: 84, Numpad6: 85, Numpad7: 79, Numpad8: 80, Numpad9: 81,
  NumpadDecimal: 91, NumpadMultiply: 63, NumpadAdd: 86,
  NumpadDivide: 106, NumpadSubtract: 82,
};

// Some browsers expose the IME key name without a physical code.
const IME_CODE_BY_KEY: Record<string, string> = {
  Convert: 'Convert', NonConvert: 'NonConvert', KanaMode: 'KanaMode', HiraganaKatakana: 'KanaMode',
  HangulMode: 'Lang1', HanjaMode: 'Lang2', Eisu: 'Lang2',
  Katakana: 'Lang3', Hiragana: 'Lang4', ZenkakuHankaku: 'Lang5',
};

export function physicalCodeForEvent(ev: Pick<KeyboardEventLike, 'code' | 'key'>): string {
  if (ev.code && ev.code !== 'Unidentified') return IME_CODE_BY_KEY[ev.code] ?? ev.code;
  return IME_CODE_BY_KEY[ev.key] ?? '';
}

export function mapModifierName(name: string, modifierMap?: ModifierMap): string {
  if (!modifierMap) return name;
  if (name === 'Control' || name === 'Alt' || name === 'Meta') return modifierMap[name];
  const match = /^(Control|Alt|Meta)(Left|Right)$/.exec(name);
  if (match) return `${modifierMap[match[1] as ModifierKey]}${match[2]}`;
  return name;
}

export function remoteControlForKey(
  ev: KeyboardEventLike,
  swapOrOptions?: boolean | KeyMappingOptions,
): string | null {
  const map = typeof swapOrOptions === 'boolean'
    ? (swapOrOptions ? SWAP_CTRL_META_MAP : undefined)
    : effectiveModifierMap(swapOrOptions);
  return controlFromKeyOrCode(mapModifierName(ev.code, map), mapModifierName(ev.key, map));
}

/**
 * Resolves the target OS hardware keycode for RustDesk KeyboardMode.Map so the
 * remote OS processes physical key events through its own active IME/layout
 * (e.g. macOS Japanese Romaji, Chinese Pinyin, French AZERTY) instead of
 * injecting literal Unicode characters via Legacy mode.
 */
export function hardwareKeyCode(code: string, remotePlatform?: string): number | null {
  const os = remotePlatform?.trim().toLowerCase();
  if (!os) return null;
  if (isRemoteMacPlatform(os)) {
    return MAC_KEYCODES[code] ?? null;
  }
  if (os === 'windows') {
    return WIN_SCANCODES[code] ?? null;
  }
  if (os === 'linux') {
    return LINUX_KEYCODES[code] ?? null;
  }
  return null;
}

const CODE_TO_ASCII: Record<string, [string, string]> = {
  Minus: ['-', '_'],
  Equal: ['=', '+'],
  BracketLeft: ['[', '{'],
  BracketRight: [']', '}'],
  Backslash: ['\\', '|'],
  Semicolon: [';', ':'],
  Quote: ["'", '"'],
  Backquote: ['`', '~'],
  Comma: [',', '<'],
  Period: ['.', '>'],
  Slash: ['/', '?'],
};

const DIGIT_SHIFT = ')!@#$%^&*(';

/**
 * Layout-independent character for a physical letter/digit/punctuation key. Used when a modifier
 * (notably macOS Option) or an active local IME turns `event.key` into a non-ASCII symbol or
 * `Process` that the remote host cannot interpret as a physical keystroke.
 */
function charFromCode(code: string, shiftKey = false): string | null {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return shiftKey ? letter[1] : letter[1].toLowerCase();
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit) return shiftKey ? DIGIT_SHIFT[Number(digit[1])] : digit[1];
  const pair = CODE_TO_ASCII[code];
  return pair ? (shiftKey ? pair[1] : pair[0]) : null;
}

/**
 * Maps physical keydown events to native RustDesk Legacy key events:
 * - IME composition events return null so the hidden capture input handles CJK commits cleanly
 *   (unless `useRemoteIme` is enabled, in which case physical keycodes go straight to the host).
 * - Control keys & Space send `control` down.
 * - Printable ASCII keys send real `chr` down (supports key repeat, terminals, VMs, and Shift cleanly).
 * - Non-ASCII direct characters (e.g., direct Unicode punctuation) send `text`.
 */
export function mapPhysicalKeyDown(
  ev: KeyboardEventLike,
  options?: KeyMappingOptions,
): MappedKeyMessage | null {
  const hasShortcutModifier = !ev.altGraph && (ev.ctrlKey || ev.altKey || ev.metaKey);
  if (!options?.useRemoteIme && !hasShortcutModifier && isImeEvent(ev)) {
    return null;
  }

  const map = ev.altGraph ? undefined : effectiveModifierMap(options);
  const modifiers = activeModifiers(ev, options);
  const control = remoteControlForKey(ev, ev.altGraph ? undefined : options);
  const isShortcutModifierKey = !ev.altGraph && (control === 'Control' || control === 'Alt' || control === 'Meta');
  const useMapMode = Boolean(
    options?.useRemoteIme ||
    (isRemoteMacPlatform(options?.remotePlatform) && (hasShortcutModifier || isShortcutModifierKey)),
  );

  if (useMapMode) {
    const rawCode = hardwareKeyCode(mapModifierName(physicalCodeForEvent(ev), map), options?.remotePlatform);
    if (rawCode !== null) {
      return {
        type: 'key',
        action: 'down',
        mode: 'map',
        rawCode,
        modifiers: modifiers.length > 0 ? modifiers : undefined,
      };
    }
  }

  if (control) {
    return {
      type: 'key',
      action: 'down',
      control,
      modifiers: modifiers.length > 0 ? modifiers : undefined,
    };
  }

  if (ev.key.length === 1) {
    if (hasShortcutModifier) {
      return {
        type: 'key',
        action: 'down',
        chr: isPrintableAscii(ev.key) ? ev.key.toLowerCase() : charFromCode(ev.code) ?? ev.key.toLowerCase(),
        modifiers,
      };
    }
    if (isPrintableAscii(ev.key)) {
      return {
        type: 'key',
        action: 'down',
        chr: ev.key,
        modifiers: modifiers.length > 0 ? modifiers : undefined,
      };
    }
    if (options?.useRemoteIme) {
      const physical = charFromCode(ev.code, ev.shiftKey);
      if (physical) {
        return {
          type: 'key',
          action: 'down',
          chr: physical,
          modifiers: modifiers.length > 0 ? modifiers : undefined,
        };
      }
    }
    return { type: 'text', text: ev.key };
  }

  if (options?.useRemoteIme || hasShortcutModifier) {
    const physical = charFromCode(ev.code, hasShortcutModifier ? false : ev.shiftKey);
    if (physical) {
      return {
        type: 'key',
        action: 'down',
        chr: hasShortcutModifier ? physical.toLowerCase() : physical,
        modifiers: modifiers.length > 0 ? modifiers : undefined,
      };
    }
  }

  return null;
}

export interface TextInputDiff {
  backspaces: number;
  insert: string;
}

/**
 * Computes the minimal Backspace count + inserted text delta between two Unicode strings
 * (operating on full code points so CJK characters and emoji are never split mid-surrogate).
 */
export function diffTextInput(prev: string, next: string): TextInputDiff {
  if (prev === next) {
    return { backspaces: 0, insert: '' };
  }
  const prevChars = Array.from(prev);
  const nextChars = Array.from(next);
  const maxCommon = Math.min(prevChars.length, nextChars.length);
  let common = 0;
  while (common < maxCommon && prevChars[common] === nextChars[common]) {
    common += 1;
  }
  return {
    backspaces: prevChars.length - common,
    insert: nextChars.slice(common).join(''),
  };
}

export interface SoftChordPart {
  control?: string;
  chr?: string;
}

// The web keyboard has US QWERTY key positions. The host applies its active layout.
const VIRTUAL_CHAR_KEYS = new Map<string, { code: string; shift: boolean }>();
for (const code of Object.keys(WIN_SCANCODES)) {
  for (const shift of [false, true]) {
    const chr = charFromCode(code, shift);
    if (chr) VIRTUAL_CHAR_KEYS.set(chr, { code, shift });
  }
}

export function shiftedVirtualCharacter(chr: string): string {
  const key = VIRTUAL_CHAR_KEYS.get(chr);
  return key ? charFromCode(key.code, true) ?? chr : chr;
}

export function mapVirtualChord(parts: readonly SoftChordPart[], platform: string) {
  const modifiers: string[] = [];
  const keys: { mode: 'map'; rawCode: number }[] = [];
  for (const { control, chr } of parts) {
    const character = chr ? VIRTUAL_CHAR_KEYS.get(chr) : undefined;
    const modifier = control && isModifier(control);
    const code = control ? (modifier ? control + 'Left' : control) : character?.code;
    if (!code) return null;
    const rawCode = hardwareKeyCode(code, platform);
    if (rawCode === null) return null;
    if (character?.shift && !modifiers.includes('Shift')) {
      const shift = hardwareKeyCode('ShiftLeft', platform);
      if (shift === null) return null;
      modifiers.push('Shift');
      keys.push({ mode: 'map', rawCode: shift });
    }
    if (modifier) modifiers.push(control);
    keys.push({ mode: 'map', rawCode });
  }
  return { keys, modifiers };
}

export function remoteImeSwitchChord(platform?: string): SoftChordPart[] {
  const modifier = remoteKeyboardProfile(platform).shortcutModifier === 'Meta' ? 'Control' : 'Meta';
  return [{ control: modifier }, { control: 'Space' }];
}

/**
 * Builds an ordered key-chord sequence from latched mobile sticky modifiers
 * (e.g. ["Control"]) plus a target control key or character.
 */
export function buildSoftKeyChord(
  latchedModifiers: readonly string[],
  target: SoftChordPart,
): SoftChordPart[] {
  const mods = latchedModifiers.filter((m) => isModifier(m));
  return [...mods.map((m) => ({ control: m })), target];
}
