import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { isLocalMacPlatform, type DisplayPrefs } from '../lib/displayPrefs';
import { shouldIsolateKeyboardEvent } from '../lib/inputIsolation';
import {
  IME_CONFIRM_WINDOW_MS,
  isImeCompositionEvent,
  isImeEvent,
  isImeLanguageKey,
  isModifier,
  isPrintableAscii,
  isRemoteMacPlatform,
  activeModifiers,
  controlFromKeyOrCode,
  hardwareKeyCode,
  mapPhysicalKeyDown,
  mapVirtualChord,
  physicalCodeForEvent,
  remoteControlForKey,
  type KeyboardEventLike,
  type KeyMappingOptions,
  type ModifierMap,
  type SoftChordPart,
} from '../lib/keys';
import type { ClientMessage } from '../lib/protocol';
import type { ConnectionPhase } from '../types';

interface Options {
  send: (message: ClientMessage) => void;
  closeChrome: () => void;
  focusDesktopToolbar?: () => boolean;
  returnFromDesktopToolbar?: () => void;
  toggleFullscreen?: () => void;
  captureRef?: RefObject<HTMLInputElement | null>;
  captureComposingRef?: RefObject<boolean>;
  chromeRef: RefObject<{ menu: boolean; dialog: boolean }>;
  phaseRef: RefObject<ConnectionPhase>;
  displayPrefsRef: RefObject<DisplayPrefs>;
  remotePlatform?: string;
  shortcutModifier: 'Meta' | 'Control';
  swapCtrlMeta?: boolean;
  modifierMap?: ModifierMap;
  showCtrlAltDel: boolean;
  syncClipboardBeforePaste?: (isCurrent: () => boolean) => Promise<boolean>;
  onPasteFiles?: (clipboardData: DataTransfer | null) => boolean;
}

const toKeyEventLike = (event: KeyboardEvent): KeyboardEventLike => ({
  code: event.code,
  key: event.key,
  ctrlKey: event.ctrlKey,
  altKey: event.altKey,
  shiftKey: event.shiftKey,
  metaKey: event.metaKey,
  repeat: event.repeat,
  isComposing: event.isComposing,
  keyCode: event.keyCode,
  altGraph: typeof event.getModifierState === 'function' && event.getModifierState('AltGraph'),
});

type PressedKey = Extract<ReturnType<typeof mapPhysicalKeyDown>, { type: 'key' }> & { modifier?: string };
type KeyAction = (pasteReady: boolean) => void;
const remoteKeyId = (key: PressedKey) =>
  key.control ? `control:${key.control}` : key.rawCode !== undefined ? `raw:${key.rawCode}` : `chr:${key.chr}`;
const physicalKeyId = (event: KeyboardEvent) =>
  physicalCodeForEvent(event) || `key:${controlFromKeyOrCode('', event.key) ?? event.key.toLowerCase()}`;
const isLanguageToggle = (id: string) => id === 'Lang1' || id === 'Lang2';
const NATIVE_PASTE_WAIT_MS = 20;

function isLocalNativePasteShortcut(event: KeyboardEvent): boolean {
  if (event.code !== 'KeyV' || event.altKey || event.shiftKey) return false;
  return isLocalMacPlatform() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

interface PendingPaste {
  actions: KeyAction[];
  onlyPaste: boolean;
  awaitingNativePaste?: boolean;
  resolveNativePaste?: (allowRemotePaste: boolean) => void;
  cancelTimer?: () => void;
}

export function useRemoteKeyboard({
  send,
  closeChrome,
  focusDesktopToolbar,
  returnFromDesktopToolbar,
  toggleFullscreen,
  captureRef,
  captureComposingRef: sharedComposingRef,
  chromeRef,
  phaseRef,
  displayPrefsRef,
  remotePlatform,
  shortcutModifier,
  swapCtrlMeta = false,
  modifierMap,
  showCtrlAltDel,
  syncClipboardBeforePaste,
  onPasteFiles,
}: Options) {
  const localComposingRef = useRef(false);
  const captureComposingRef = sharedComposingRef ?? localComposingRef;
  const lastCompositionEndAtRef = useRef(0);
  const pressedKeysRef = useRef(new Map<string, PressedKey>());
  const languageKeyDowns = useRef(new Set<string>());
  const capsLockDownRef = useRef(false);
  const localEscapeHeld = useRef(false);
  const pendingPasteRef = useRef<PendingPaste | null>(null);
  const syncClipboardRef = useRef(syncClipboardBeforePaste);
  syncClipboardRef.current = syncClipboardBeforePaste;
  const onPasteFilesRef = useRef(onPasteFiles);
  onPasteFilesRef.current = onPasteFiles;

  // Keep the held-key map in sync with what the host has actually received.
  // A blur can then discard queued input and release only keys sent before the paste.
  const inOrder = useCallback((action: KeyAction, pasteOrRelease = false) => {
    const pending = pendingPasteRef.current;
    if (!pending) return action(true);
    if (!pasteOrRelease) pending.onlyPaste = false;
    pending.actions.push(action);
  }, []);

  const releaseKey = useCallback((physicalId: string, modifiers?: string[]) => {
    const pressed = pressedKeysRef.current;
    const key = pressed.get(physicalId);
    if (!key) return;
    pressed.delete(physicalId);
    // Legacy mode represents both sides of a modifier with the same control key.
    if (Array.from(pressed.values()).some(other => remoteKeyId(other) === remoteKeyId(key))) return;
    const remainingModifiers = modifiers ?? Array.from(new Set(
      Array.from(pressed.values()).flatMap(other => other.modifier ? [other.modifier] : []),
    ));
    send({
      type: 'key',
      action: 'up',
      ...(key.mode ? { mode: key.mode } : {}),
      control: key.control,
      chr: key.chr,
      ...(key.rawCode !== undefined ? { rawCode: key.rawCode } : {}),
      modifiers: remainingModifiers.length ? remainingModifiers : undefined,
    });
  }, [send]);

  const releaseRemoteKeys = useCallback(() => {
    // A delayed clipboard read must not replay a paste after control is lost and restored.
    pendingPasteRef.current?.cancelTimer?.();
    pendingPasteRef.current = null;
    // Release characters before their modifiers, and clear each tracked entry
    // before sending so a delayed browser keyup cannot emit a second release.
    const pressed = Array.from(pressedKeysRef.current.entries()).reverse();
    pressed.sort(([, left], [, right]) => Number(Boolean(left.modifier)) - Number(Boolean(right.modifier)));
    for (const [physicalId] of pressed) {
      try { releaseKey(physicalId); } catch { /* The connection may already be closed. */ }
    }
  }, [releaseKey]);

  const releasePressedKeys = useCallback(() => {
    releaseRemoteKeys();
    captureComposingRef.current = false;
    lastCompositionEndAtRef.current = 0;
    if (captureRef?.current) captureRef.current.value = '';
  }, [captureRef, captureComposingRef, releaseRemoteKeys]);

  const inputAllowed = phaseRef.current === 'live' && !displayPrefsRef.current.viewOnly &&
    !chromeRef.current.menu && !chromeRef.current.dialog;
  useEffect(() => {
    if (!inputAllowed) releasePressedKeys();
  }, [inputAllowed, releasePressedKeys]);

  useEffect(() => {
    releasePressedKeys();
  }, [modifierMap, releasePressedKeys]);

  // Forward text efficiently: single ASCII chars as native keystrokes, CJK/multi-char as batched seq
  const sendText = useCallback(
    (text: string, literal = false) => inOrder(() => {
      if (!text || displayPrefsRef.current.viewOnly) return;
      if (!literal && text === ' ') {
        send({ type: 'key', action: 'down', control: 'Space' });
        send({ type: 'key', action: 'up', control: 'Space' });
        return;
      }
      if (!literal && isPrintableAscii(text)) {
        send({ type: 'key', action: 'down', chr: text });
        send({ type: 'key', action: 'up', chr: text });
        return;
      }
      const chars = Array.from(text);
      const CHUNK = 64;
      for (let i = 0; i < chars.length; i += CHUNK) {
        send({ type: 'text', text: chars.slice(i, i + CHUNK).join('') });
      }
    }),
    [send, displayPrefsRef, inOrder],
  );

  const tapControl = useCallback(
    (control: string) => {
      if (chromeRef.current.menu || chromeRef.current.dialog || displayPrefsRef.current.viewOnly) return;
      send({ type: 'key', action: 'down', control });
      send({ type: 'key', action: 'up', control });
    },
    [send, chromeRef, displayPrefsRef],
  );

  const sendChord = useCallback(
    (parts: SoftChordPart[], virtualPlatform?: string) => {
      if (chromeRef.current.menu || chromeRef.current.dialog || displayPrefsRef.current.viewOnly) return;
      const mapped = virtualPlatform ? mapVirtualChord(parts, virtualPlatform) : null;
      const modifiers = mapped?.modifiers ?? parts
        .map((p) => p.control)
        .filter((c): c is string => Boolean(c && isModifier(c)));
      const keys = mapped?.keys ?? parts;
      for (const key of keys) {
        send({ type: 'key', action: 'down', ...key, modifiers });
      }
      for (const key of [...keys].reverse()) {
        send({ type: 'key', action: 'up', ...key, modifiers });
      }
    },
    [send, chromeRef, displayPrefsRef],
  );

  const handleQuickKey = useCallback(
    (name: 'Esc' | 'Tab' | 'Ctrl+C' | 'Ctrl+V' | 'Ctrl+Alt+Del' | 'Lock') => {
      if (name === 'Ctrl+Alt+Del' && !showCtrlAltDel) return;
      closeChrome();
      const chordPlatform = displayPrefsRef.current.useRemoteIme || isRemoteMacPlatform(remotePlatform)
        ? remotePlatform
        : undefined;
      if (name === 'Esc') tapControl('Escape');
      else if (name === 'Tab') tapControl('Tab');
      else if (name === 'Ctrl+C') sendChord([{ control: shortcutModifier }, { chr: 'c' }], chordPlatform);
      else if (name === 'Ctrl+V') sendChord([{ control: shortcutModifier }, { chr: 'v' }], chordPlatform);
      else if (name === 'Ctrl+Alt+Del') tapControl('CtrlAltDel');
      else if (name === 'Lock') tapControl('LockScreen');
    },
    [closeChrome, displayPrefsRef, remotePlatform, sendChord, shortcutModifier, showCtrlAltDel, tapControl],
  );

  // Global physical keyboard listener (capture phase + full host-browser shortcut isolation)
  useEffect(() => {
    const isInsideChromeInput = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false;
      return Boolean(
        target.closest('[data-testid="connection-panel"]') ||
          target.closest('[data-adaptive-select], [data-session-confirm], [data-session-notice], [data-session-toolbar]') ||
          target.closest('[data-testid="id-server-modal"], [data-testid="password-modal"], [role="dialog"]') ||
          target.closest('[data-testid="session-menu"]') ||
          target.closest('[data-testid="softbar"]'),
      );
    };

    const recentlyFinishedComposition = () => {
      const endedAt = lastCompositionEndAtRef.current;
      return endedAt > 0 && performance.now() - endedAt < IME_CONFIRM_WINDOW_MS;
    };

    // Remote input methods (such as macOS) switch on a short Caps Lock press, which
    // needs the host's hardware key; otherwise a legacy control key keeps the lock state.
    const tapCapsLock = () => inOrder(() => {
      const rawCode = displayPrefsRef.current.useRemoteIme ? hardwareKeyCode('CapsLock', remotePlatform) : null;
      const key = rawCode === null ? { control: 'CapsLock' } : { mode: 'map' as const, rawCode };
      send({ type: 'key', action: 'down', ...key });
      send({ type: 'key', action: 'up', ...key });
    });

    const startPaste = (
      sync: NonNullable<Options['syncClipboardBeforePaste']>,
      awaitingNativePaste = false,
    ) => {
      // Consecutive pastes share the same browser read, each with its own key events.
      if (pendingPasteRef.current) {
        if (awaitingNativePaste) pendingPasteRef.current.awaitingNativePaste = true;
        return;
      }
      const pending: PendingPaste = { actions: [], onlyPaste: true, awaitingNativePaste };
      pendingPasteRef.current = pending;
      const finish = (ready: boolean) => {
        if (pendingPasteRef.current !== pending) return;
        pending.cancelTimer?.();
        pendingPasteRef.current = null;
        if (phaseRef.current !== 'live' || displayPrefsRef.current.viewOnly ||
            chromeRef.current.menu || chromeRef.current.dialog) {
          releasePressedKeys();
          return;
        }
        for (const action of pending.actions) action(ready);
      };
      void sync(() => pendingPasteRef.current === pending).then(finish, () => finish(false));
    };

    const startNativePasteWait = (onlyPaste: boolean) => {
      if (pendingPasteRef.current) {
        pendingPasteRef.current.awaitingNativePaste = true;
        return;
      }
      let timer: number | undefined;
      const pending: PendingPaste = {
        actions: [],
        onlyPaste,
        awaitingNativePaste: true,
        cancelTimer: () => {
          if (timer !== undefined) {
            window.clearTimeout(timer);
            timer = undefined;
          }
        },
      };
      const settle = (allowRemotePaste: boolean) => {
        pending.cancelTimer?.();
        if (pendingPasteRef.current !== pending) return;
        pending.resolveNativePaste = undefined;
        pending.awaitingNativePaste = false;
        pendingPasteRef.current = null;
        if (!allowRemotePaste) {
          releaseRemoteKeys();
          return;
        }
        if (phaseRef.current !== 'live' || displayPrefsRef.current.viewOnly ||
            chromeRef.current.menu || chromeRef.current.dialog) {
          releasePressedKeys();
          return;
        }
        for (const action of pending.actions) action(true);
      };
      pending.resolveNativePaste = settle;
      pendingPasteRef.current = pending;
      timer = window.setTimeout(() => settle(true), NATIVE_PASTE_WAIT_MS);
    };

    const shouldComposeLocally = (event: KeyboardEvent) => {
      const input = captureRef?.current;
      if (!input || event.target !== input || document.activeElement !== input || isImeLanguageKey(event)) return false;
      if (captureComposingRef.current || isImeCompositionEvent(event)) return true;
      // Dedicated international keys such as IntlYen still use the remote layout.
      if (event.code.startsWith('Intl') || event.code === 'NumpadComma') return false;
      const hasShortcut = event.metaKey || ((event.ctrlKey || event.altKey) && !event.getModifierState('AltGraph'));
      return !hasShortcut && (event.key.codePointAt(0) ?? 0) > 0x7f && Array.from(event.key).length === 1;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const id = physicalKeyId(e);
      // Keep this across blur so a late keyup cannot toggle the IME a second time.
      if (isLanguageToggle(id)) languageKeyDowns.current.add(id);
      if (isInsideChromeInput(e.target) || chromeRef.current.menu || chromeRef.current.dialog || displayPrefsRef.current.viewOnly) {
        releasePressedKeys();
      }
      // Let local dialogs and the connection panel handle Escape from the inside out.
      if (chromeRef.current.dialog && document.querySelector('dialog[data-session-confirm][open], [data-testid="connection-panel"]')) {
        if (e.key === 'Escape') {
          if (e.repeat) {
            e.preventDefault();
            e.stopPropagation();
          }
          localEscapeHeld.current = true;
        }
        return;
      }
      if (e.target instanceof Element && e.target.closest('[data-adaptive-select], [data-session-confirm], [data-session-notice]')) {
        if (e.key === 'Escape') localEscapeHeld.current = true;
        return;
      }
      if (e.key === 'Escape') {
        // Key repeats and keyup target the remote canvas/input after focus moves.
        if (!e.repeat) {
          localEscapeHeld.current = Boolean(returnFromDesktopToolbar && phaseRef.current === 'live' &&
            !chromeRef.current.dialog && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey &&
            e.target instanceof Element && e.target.closest('[data-session-toolbar]'));
        }
        if (localEscapeHeld.current) {
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) returnFromDesktopToolbar?.();
          return;
        }
      }
      if (
        toggleFullscreen &&
        phaseRef.current === 'live' &&
        !chromeRef.current.dialog &&
        e.ctrlKey &&
        e.altKey &&
        e.shiftKey &&
        !e.metaKey &&
        e.code === 'KeyF' &&
        !captureComposingRef.current &&
        !isImeEvent(e)
      ) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) {
          releasePressedKeys();
          toggleFullscreen();
        }
        return;
      }
      if (chromeRef.current.menu || chromeRef.current.dialog) {
        if (phaseRef.current !== 'live') {
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          localEscapeHeld.current = true;
          closeChrome();
          return;
        }
        if (isInsideChromeInput(e.target)) {
          return;
        }
        e.preventDefault();
        return;
      }

      if (
        !shouldIsolateKeyboardEvent({
          phase: phaseRef.current,
          chromeOpen: chromeRef.current.menu || chromeRef.current.dialog,
          insideChromeInput: isInsideChromeInput(e.target),
        })
      ) {
        return;
      }

      const useRemoteIme = Boolean(displayPrefsRef.current.useRemoteIme);
      const evLike = toKeyEventLike(e);
      const hasShortcutModifier = !evLike.altGraph && (e.ctrlKey || e.altKey || e.metaKey);
      // Browsers mark every keydown inside a composition, so a plain key means the
      // composition already ended even if its compositionend event never arrived.
      if (captureComposingRef.current && !isImeEvent(e)) {
        captureComposingRef.current = false;
        if (captureRef?.current) captureRef.current.value = '';
      }

      // Locally composed text can still be committed while ordinary keys use the remote layout.
      if (useRemoteIme && shouldComposeLocally(e)) return;
      if (!useRemoteIme && (captureComposingRef.current || (!hasShortcutModifier && isImeEvent(e)))) {
        return;
      }

      // Safari and some macOS/Windows IMEs fire a non-composing Enter keydown right after
      // compositionend when confirming a candidate; absorb it so it never submits on the host.
      if (
        e.key === 'Enter' &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        recentlyFinishedComposition()
      ) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      lastCompositionEndAtRef.current = 0;

      if (e.ctrlKey && e.altKey && e.shiftKey && !e.metaKey && e.code === 'KeyM' && focusDesktopToolbar?.()) {
        e.preventDefault();
        e.stopPropagation();
        releasePressedKeys();
        return;
      }

      // Let the browser's native paste event fire for local Cmd/Ctrl+V when file paste is active.
      // Our capture-phase paste listener always cancels text insertion into the hidden capture input.
      const allowNativePaste = Boolean(
        onPasteFilesRef.current &&
          !e.repeat &&
          !displayPrefsRef.current.viewOnly &&
          isLocalNativePasteShortcut(e),
      );

      // Prevent host browser shortcuts (Ctrl+R/F/P/S/+/-, Tab, Space, Backspace, Alt, F1-F12, repeats)
      if (!allowNativePaste) e.preventDefault();
      e.stopPropagation();

      if (displayPrefsRef.current.viewOnly) {
        return;
      }

      const keyOptions: KeyMappingOptions = {
        ...(modifierMap ? { modifierMap } : swapCtrlMeta ? { swapCtrlMeta: true } : {}),
        useRemoteIme,
        remotePlatform,
      };
      const mapped = mapPhysicalKeyDown(evLike, keyOptions);
      if (mapped) {
        if (mapped.type === 'key') {
          if (mapped.control === 'CapsLock' || physicalCodeForEvent(e) === 'CapsLock') {
            // macOS Safari/Firefox report Caps Lock as a lone keydown when it turns on and a lone
            // keyup when it turns off. Sending one complete tap per toggle keeps the remote lock
            // state in step with the local keyboard on every browser.
            capsLockDownRef.current = true;
            if (!e.repeat) tapCapsLock();
            return;
          }
          const control = mapped.control ?? remoteControlForKey(evLike, keyOptions);
          const heldKey = control && isModifier(control) ? { ...mapped, modifier: control } : mapped;
          const mappedMods = activeModifiers(evLike, keyOptions);
          const isPasteShortcut =
            (mapped.chr === 'v' || e.code === 'KeyV') &&
            mappedMods.length === 1 &&
            mappedMods[0] === shortcutModifier;
          const syncPaste = isPasteShortcut ? syncClipboardRef.current : undefined;
          const deferPaste = Boolean(syncPaste || allowNativePaste);
          if (syncPaste && !e.repeat) startPaste(syncPaste, allowNativePaste);
          else if (allowNativePaste) startNativePasteWait(isPasteShortcut);
          inOrder(ready => {
            const previous = pressedKeysRef.current.get(id);
            // A held key can keep repeating after its queued keydown was cancelled.
            if ((evLike.repeat && !previous) || (deferPaste && !ready)) return;
            // Auto-repeat can change 'A' into 'a' when Shift is released first.
            if (previous && remoteKeyId(previous) !== remoteKeyId(mapped)) releaseKey(id, mappedMods);
            if (deferPaste && isPasteShortcut && !Array.from(pressedKeysRef.current.values()).some(held => held.modifier === shortcutModifier)) {
              // The user already released the physical modifier during the clipboard read.
              const platform = useRemoteIme || isRemoteMacPlatform(remotePlatform) ? remotePlatform : undefined;
              sendChord([{ control: shortcutModifier }, { chr: 'v' }], platform);
              return;
            }
            send(mapped);
            pressedKeysRef.current.set(id, heldKey);
          }, deferPaste);
        } else {
          inOrder(() => send(mapped));
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && localEscapeHeld.current) {
        localEscapeHeld.current = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const id = physicalKeyId(e);
      const releaseOnlyLanguageKey = isLanguageToggle(id) && !languageKeyDowns.current.delete(id);
      const evLike = toKeyEventLike(e);
      const mapOptions: KeyMappingOptions = {
        ...(modifierMap ? { modifierMap } : swapCtrlMeta ? { swapCtrlMeta: true } : {}),
        remotePlatform,
      };
      const mods = activeModifiers(evLike, mapOptions);
      const capsLockUp = e.code === 'CapsLock' || (!e.code && e.key === 'CapsLock');
      const capsLockWasDown = capsLockUp && capsLockDownRef.current;
      if (capsLockUp) capsLockDownRef.current = false;
      const metaUp = e.key === 'Meta' || e.code === 'MetaLeft' || e.code === 'MetaRight';
      const release = () => {
        // macOS can omit keyup for a key pressed while Command is held.
        if (metaUp) {
          for (const [heldId, held] of Array.from(pressedKeysRef.current)) {
            if (!held.modifier) releaseKey(heldId);
          }
        }
        releaseKey(id, mods);
      };
      // Release pre-existing modifiers immediately while only paste is pending.
      // Once other chords enter the queue, their downs and ups must remain paired.
      if (pendingPasteRef.current?.onlyPaste && pressedKeysRef.current.has(id)) release();
      else inOrder(release, true);
      if (
        !shouldIsolateKeyboardEvent({
          phase: phaseRef.current,
          chromeOpen: chromeRef.current.menu || chromeRef.current.dialog,
          insideChromeInput: isInsideChromeInput(e.target),
        })
      ) {
        return;
      }

      if (capsLockUp && !capsLockWasDown && !displayPrefsRef.current.viewOnly) {
        tapCapsLock();
      }

      // Windows Korean keyboards can report Han/Yeong and Hanja only on release.
      if (releaseOnlyLanguageKey && displayPrefsRef.current.useRemoteIme && !displayPrefsRef.current.viewOnly) {
        const key = mapPhysicalKeyDown(evLike, { ...mapOptions, useRemoteIme: true });
        if (key?.type === 'key' && key.mode === 'map') {
          inOrder(() => {
            send(key);
            send({ ...key, action: 'up' });
          });
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }

      if (shouldComposeLocally(e) || recentlyFinishedComposition() ||
          (!displayPrefsRef.current.useRemoteIme && (captureComposingRef.current || isImeEvent(e)))) {
        return;
      }

      // Prevent Alt/Meta keyup from focusing browser chrome menus
      e.preventDefault();
      e.stopPropagation();
    };

    const onPaste = (e: ClipboardEvent) => {
      if (
        !shouldIsolateKeyboardEvent({
          phase: phaseRef.current,
          chromeOpen: chromeRef.current.menu || chromeRef.current.dialog,
          insideChromeInput: isInsideChromeInput(e.target),
        })
      ) {
        return;
      }
      const pending = pendingPasteRef.current;
      const awaitingNative = Boolean(pending?.awaitingNativePaste);
      if (pending) pending.awaitingNativePaste = false;
      if (displayPrefsRef.current.viewOnly) {
        if (awaitingNative) {
          e.preventDefault();
          e.stopPropagation();
          pending?.resolveNativePaste?.(false);
        }
        return;
      }
      const handledFiles = onPasteFilesRef.current?.(e.clipboardData) === true;
      if (handledFiles) {
        e.preventDefault();
        e.stopPropagation();
        if (pending?.resolveNativePaste) pending.resolveNativePaste(false);
        else releaseRemoteKeys();
        return;
      }
      if (awaitingNative) {
        e.preventDefault();
        pending?.resolveNativePaste?.(true);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') releasePressedKeys();
    };
    const onFocusIn = (event: FocusEvent) => {
      if (isInsideChromeInput(event.target)) releasePressedKeys();
    };
    const onPointerDown = () => {
      // A canvas click can change the remote field without blurring the local IME.
      if (pendingPasteRef.current) releaseRemoteKeys();
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('paste', onPaste, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', releasePressedKeys);
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('paste', onPaste, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', releasePressedKeys);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('focusin', onFocusIn);
      releasePressedKeys();
    };
  }, [captureRef, captureComposingRef, closeChrome, focusDesktopToolbar, returnFromDesktopToolbar, toggleFullscreen, remotePlatform, swapCtrlMeta, modifierMap, send, sendChord, shortcutModifier, releaseKey, releasePressedKeys, releaseRemoteKeys, inOrder]);

  return {
    captureComposingRef,
    lastCompositionEndAtRef,
    sendText,
    sendChord,
    handleQuickKey,
  };
}
