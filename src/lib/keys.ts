import {
  CODE_TO_ASCII,
  CODE_TO_CONTROL,
  DIGIT_SHIFT_SYMBOLS,
  IME_CODE_BY_KEY,
  KEY_TO_CONTROL,
  LINUX_KEYCODES,
  MAC_KEYCODES,
  WIN_SCANCODES,
} from './hardwareKeycodes';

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

function charFromCode(code: string, shiftKey = false): string | null {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return shiftKey ? letter[1] : letter[1].toLowerCase();
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit) return shiftKey ? DIGIT_SHIFT_SYMBOLS[Number(digit[1])] : digit[1];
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
