import React, { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeftRight, ChevronDown, Keyboard, ListPlus } from 'lucide-react';
import { clipboardTextError, MAX_CLIPBOARD_BYTES } from '../../shared/clipboardLimits';
import type { useRemoteKeyboard } from '../hooks/useRemoteKeyboard';
import type { useSessionChrome } from '../hooks/useSessionChrome';
import type { useViewTransform } from '../hooks/useViewTransform';
import { useSoftKeyRepeat } from '../hooks/useSoftKeyRepeat';
import { keyboardBarHeight } from '../lib/keyboardViewport';
import { SoftShortcutEditor, SoftShortcutSettings, type SoftShortcut } from './SoftShortcutSettings';
import { applyKeyboardPosition, KeyboardDragHandle, type KeyboardPosition } from './KeyboardDragHandle';
import { SessionContext, SessionUIContext } from './SessionContext';
import { t } from '../lib/i18n';
import {
  buildSoftKeyChord,
  controlFromKeyOrCode,
  diffTextInput,
  isImeEvent,
  isModifier,
  isPrintableAscii,
  isRemoteMacPlatform,
  remoteKeyboardProfile,
  type SoftChordPart,
} from '../lib/keys';
import {
  DIGIT_ROW,
  FUNCTION_KEY_CHOICES,
  imeFunctionKeys,
  isCtrlAltDelChord,
  isImeFunctionKey,
  KEYBOARD_BOTTOM_ROW,
  LETTER_ROWS,
  moveShortcut,
  readShortcuts,
  resolveSoftShortcuts,
  shortcutId,
  shortcutPresets,
  STICKY_MODIFIERS,
  SYMBOL_ROWS,
  writeShortcuts,
  type VirtualKey,
} from '../lib/softKeyboardLayout';

interface SoftKeyboardBarProps {
  chrome: Pick<ReturnType<typeof useSessionChrome>,
    'softKeyboardInputRef' | 'softKeyboardMode' | 'switchSoftKeyboard' | 'hideSoftKeyboard'
  >;
  keyboard: Pick<ReturnType<typeof useRemoteKeyboard>, 'sendText' | 'sendChord' | 'shortcutSettingsRef'>;
  layout: Pick<ReturnType<typeof useViewTransform>['keyboardLayout'], 'singleRow' | 'reservedSpace' | 'waitingForIme'>;
  composingRef: React.RefObject<boolean>;
  positionRef: React.RefObject<KeyboardPosition | null>;
  viewportWidth: number;
  viewportHeight: number;
  cadPending: boolean;
  onRequestCtrlAltDel: () => void;
  onPasteText?: (text: string) => boolean;
  onSendControl: (action: 'down' | 'up', control: string) => void;
}

const KEY_FEEDBACK_MS = 140;
const SHIFT_DOUBLE_TAP_MS = 350;

export function SoftKeyboardBar({
  chrome, keyboard, layout, composingRef, positionRef, viewportWidth, viewportHeight, cadPending, onRequestCtrlAltDel, onPasteText, onSendControl,
}: SoftKeyboardBarProps) {
  const { locale, peer, displayPrefs, showCtrlAltDel } = useContext(SessionContext)!;
  const { touchKeyboard, showSessionTip: onNotify } = useContext(SessionUIContext)!;
  const { softKeyboardInputRef: inputRef, softKeyboardMode: mode, switchSoftKeyboard: onSwitchMode, hideSoftKeyboard: onHide } = chrome;
  const { sendText: onSendText, sendChord: onSendChord, shortcutSettingsRef: settingsRegion } = keyboard;
  const { singleRow, reservedSpace, waitingForIme } = layout;
  const remotePlatform = peer?.platform ?? '';
  const { useRemoteIme } = displayPrefs;
  const floating = mode === 'virtual' && !touchKeyboard;
  const barHeight = keyboardBarHeight(singleRow);
  // Keep partially expanded rows inert while the system keyboard is receding.
  const waitingForSpace = !floating && (waitingForIme ||
    reservedSpace < Math.min(80, Math.max(1, viewportHeight - barHeight)));
  const panelRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (floating && panelRef.current && positionRef.current) {
      applyKeyboardPosition(panelRef.current, positionRef.current);
    }
  }, [floating, positionRef]);
  const { altLabel, metaLabel } = remoteKeyboardProfile(remotePlatform);
  const lastSentRef = useRef('');
  const heldControls = useRef(new Map<string, 'local' | 'remote' | 'chord'>());
  const [latched, setLatched] = useState<string[]>([]);
  const [capsLocked, setCapsLocked] = useState(false);
  const lastShiftTap = useRef(0);
  const [symbolsPage, setSymbolsPage] = useState(false);
  const [shortcuts, setShortcuts] = useState(readShortcuts);
  const addedKey = useRef<string | null>(null);
  const [settings, setSettings] = useState<'keys' | 'custom' | null>(null);
  const settingsOpen = settings !== null;
  const editing = settings === 'custom';
  const focusBeforeSettings = useRef<HTMLElement | null>(null);
  const bindRepeat = useSoftKeyRepeat(mode, touchKeyboard && !latched.length && !settingsOpen && !cadPending);
  const pressedButtonRef = useRef<HTMLButtonElement | null>(null);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearKeyFeedback = () => {
    clearTimeout(feedbackTimer.current);
    feedbackTimer.current = undefined;
    if (pressedButtonRef.current) {
      delete pressedButtonRef.current.dataset.keyPressed;
      pressedButtonRef.current = null;
    }
  };

  useEffect(() => clearKeyFeedback, []);

  const showKeyFeedback = (target: EventTarget) => {
    if (!(target instanceof Element)) return;
    const button = target.closest<HTMLButtonElement>('button[data-key-feedback]');
    if (!button) return;
    if (pressedButtonRef.current && pressedButtonRef.current !== button) {
      delete pressedButtonRef.current.dataset.keyPressed;
    }
    pressedButtonRef.current = button;
    button.dataset.keyPressed = 'true';
    clearTimeout(feedbackTimer.current);
    feedbackTimer.current = setTimeout(clearKeyFeedback, KEY_FEEDBACK_MS);
  };
  const shiftActive = latched.includes('Shift');
  const modifierLabel = (control: string, label: string) =>
    control === 'Meta' ? metaLabel : control === 'Alt' ? altLabel : label;

  const controlKeyText = (key: Extract<VirtualKey, { control: string }>) => {
    if (touchKeyboard && key.textKey) {
      const compact = { CapsLock: 'Caps', PageUp: 'PgUp', PageDown: 'PgDn' }[key.control];
      if (compact) return { label: compact, aria: t(locale, key.textKey) };
    }
    if (!key.textKey) return { label: key.label, aria: undefined };
    const text = t(locale, key.textKey);
    return { label: key.label ?? text, aria: key.label ? text : undefined };
  };
  const shortcutModifiers = STICKY_MODIFIERS.map(mod => ({
    value: mod.control, label: modifierLabel(mod.control, mod.label), aria: undefined,
  }));
  const virtualPlatform = mode === 'virtual' && useRemoteIme ? remotePlatform : undefined;
  const chordPlatform = virtualPlatform ?? (isRemoteMacPlatform(remotePlatform) ? remotePlatform : undefined);
  const imeChoices = virtualPlatform ? imeFunctionKeys(virtualPlatform) : [];
  const visibleShortcuts = resolveSoftShortcuts(shortcuts, remotePlatform).filter(({ key, modifiers }) =>
    (showCtrlAltDel || !isCtrlAltDelChord(key, modifiers)) &&
    (!isImeFunctionKey(key) || imeChoices.some(choice => choice.control === key)));
  const shortcutChoices = [...shortcutModifiers, ...[...FUNCTION_KEY_CHOICES, ...imeChoices].map(key => ({
    value: key.control,
    ...controlKeyText(key),
  }))];
  const describeShortcut = (shortcut: SoftShortcut) => [
    ...shortcut.modifiers.map(control => shortcutModifiers.find(choice => choice.value === control)?.label ?? control),
    shortcutChoices.find(choice => choice.value === shortcut.key)?.label ?? shortcut.key.toUpperCase(),
  ].join('+');

  const saveShortcuts = (next: SoftShortcut[]) => {
    setShortcuts(next);
    writeShortcuts(next);
  };

  useEffect(() => {
    if (!settingsOpen) return;
    const dismiss = (event: PointerEvent) => {
      // This capture listener runs before the bar can reject a mode switch.
      // Keep the picker open until the IME has committed or cancelled locally.
      if (composingRef.current) return;
      // The grip moves the whole panel, including the current shortcut draft.
      if (event.target instanceof Element && event.target.closest('.softbar-drag-handle')) return;
      if (event.target instanceof Node && !settingsRegion.current?.contains(event.target)) setSettings(null);
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [settingsOpen, settingsRegion, composingRef]);

  const resetLocalDraft = () => {
    lastSentRef.current = '';
    if (inputRef.current) {
      inputRef.current.value = '';
    }
  };

  const releaseControls = () => {
    // Local edits and shortcuts already sent their own key-up.
    for (const [control, route] of heldControls.current) {
      if (route === 'remote') onSendControl('up', control);
    }
    heldControls.current.clear();
    if (composingRef.current) {
      composingRef.current = false;
      resetLocalDraft();
    }
  };

  const releaseOnSuspend = useEffectEvent(releaseControls);
  useLayoutEffect(() => {
    const suspend = () => {
      releaseOnSuspend();
      setLatched([]);
      lastShiftTap.current = 0;
    };
    const visibilityChanged = () => {
      if (document.visibilityState === 'hidden') suspend();
    };
    window.addEventListener('blur', suspend);
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      window.removeEventListener('blur', suspend);
      document.removeEventListener('visibilitychange', visibilityChanged);
      releaseOnSuspend();
    };
  }, [mode]);

  const focusSystemInput = () => {
    if (mode === 'system') inputRef.current?.focus({ preventScroll: true });
  };

  const closeSettings = () => {
    setSettings(null);
    if (mode === 'system') focusSystemInput();
    else focusBeforeSettings.current?.focus({ preventScroll: true });
    focusBeforeSettings.current = null;
  };

  const toggleModifier = (control: string) => {
    if (control === 'Shift' && touchKeyboard && mode === 'virtual' && !symbolsPage) {
      const now = performance.now();
      if (capsLocked || (shiftActive && latched.length === 1 && now - lastShiftTap.current <= SHIFT_DOUBLE_TAP_MS)) {
        // Uppercase letters locally without toggling the remote computer's Caps Lock.
        setCapsLocked(!capsLocked);
        setLatched(prev => prev.filter(m => m !== 'Shift'));
        lastShiftTap.current = 0;
        return;
      }
      lastShiftTap.current = now;
    }
    setLatched(prev => prev.includes(control) ? prev.filter(m => m !== control) : [...prev, control]);
    focusSystemInput();
  };

  // Windows Secure Attention Sequence is a special RustDesk control command,
  // not an injected sequence of ordinary modifier and Delete key events.
  const requestCtrlAltDel = (key: SoftChordPart, modifiers: readonly string[]) => {
    if (!showCtrlAltDel || !isCtrlAltDelChord(key.control ?? '', modifiers)) return false;
    setLatched([]);
    if (cadPending) return true;
    releaseControls();
    setSettings(null);
    onRequestCtrlAltDel();
    return true;
  };

  const tapKey = (key: SoftChordPart) => {
    if (requestCtrlAltDel(key, latched)) return;
    if (latched.length > 0 || virtualPlatform) {
      onSendChord(buildSoftKeyChord(latched, key), chordPlatform);
      setLatched([]);
    } else if (key.control) {
      onSendControl('down', key.control);
      onSendControl('up', key.control);
    } else if (key.chr) {
      onSendText(key.chr);
    }
    focusSystemInput();
  };

  const sendShortcut = (shortcut: SoftShortcut) => {
    if (shortcut.modifiers.length === 0 && isModifier(shortcut.key)) {
      toggleModifier(shortcut.key);
      return;
    }
    const key = shortcut.key.length === 1 ? { chr: shortcut.key } : { control: shortcut.key };
    if (shortcut.modifiers.length === 0) {
      tapKey(key);
      return;
    }
    if (requestCtrlAltDel(key, shortcut.modifiers)) return;
    onSendChord(buildSoftKeyChord(shortcut.modifiers, key), chordPlatform);
    setLatched([]);
    focusSystemInput();
  };

  const toggleShortcut = (shortcut: SoftShortcut) => {
    const id = shortcutId(shortcut);
    if (!visibleShortcuts.some(item => shortcutId(item) === id)) {
      addedKey.current = id;
      saveShortcuts([...shortcuts, shortcut]);
      return;
    }
    if (!shortcut.modifiers.length && isModifier(shortcut.key)) {
      setLatched(previous => previous.filter(value => value !== shortcut.key));
    }
    saveShortcuts(shortcuts.filter(item => shortcutId(item, remotePlatform) !== id));
  };

  const shortcutOptions = settingsOpen ? [
    ...shortcutChoices.map(choice => ({ key: choice.value, modifiers: [] })),
    ...shortcutPresets(visibleShortcuts, remotePlatform),
  ].map(shortcut => {
    const id = shortcutId(shortcut);
    const choice = shortcutChoices.find(item => item.value === shortcut.key);
    return {
      id,
      label: describeShortcut(shortcut),
      aria: shortcut.modifiers.length ? undefined : choice?.aria,
      selected: visibleShortcuts.some(item => shortcutId(item) === id),
      shortcut,
    };
  }) : [];

  const changeTouchKeyboard = () => {
    const next = mode === 'system' ? 'virtual' : 'system';
    setLatched([]);
    setCapsLocked(false);
    lastShiftTap.current = 0;
    if (next === 'system') setSymbolsPage(false);
    onSwitchMode(next);
    resetLocalDraft();
    composingRef.current = false;
  };

  const uppercase = (chr: string) => capsLocked && latched.length === 0 && /^[a-z]$/.test(chr);

  const tapVirtualKey = (key: VirtualKey) => {
    if ('control' in key) {
      if (isModifier(key.control)) toggleModifier(key.control);
      else tapKey({ control: key.control });
      return;
    }
    if ((shiftActive && latched.length === 1) || uppercase(key.chr)) {
      setLatched([]);
      if (virtualPlatform) onSendChord([{ chr: key.shifted }], virtualPlatform);
      else onSendText(key.shifted);
      return;
    }
    tapKey({ chr: key.chr });
  };

  const syncInputValue = (el: HTMLInputElement, fromComposition = false) => {
    if (settingsOpen) {
      el.value = lastSentRef.current;
      return;
    }
    const nextVal = el.value;
    const prevVal = lastSentRef.current;
    // Bound the diff allocation and reject an invalid replacement before sending any Backspaces.
    if (nextVal.length > prevVal.length + MAX_CLIPBOARD_BYTES) {
      el.value = prevVal;
      onNotify('clipTooLarge', true);
      return;
    }
    const diff = diffTextInput(prevVal, nextVal);
    const error = clipboardTextError(diff.insert);
    if (error) {
      el.value = prevVal;
      onNotify(error, true);
      return;
    }

    if (latched.length && (diff.insert || diff.backspaces)) {
      setLatched([]);
      // Never split a word committed by the IME or a multi-character paste into a shortcut.
      if (!fromComposition && !diff.backspaces && (isPrintableAscii(diff.insert) || diff.insert === ' ')) {
        const key = diff.insert === ' ' ? { control: 'Space' } : { chr: diff.insert.toLowerCase() };
        onSendChord(buildSoftKeyChord(latched, key), chordPlatform);
        el.value = prevVal;
        return;
      }
    }

    if (diff.backspaces === 0 && !diff.insert) {
      return;
    }

    for (let i = 0; i < diff.backspaces; i += 1) {
      onSendControl('down', 'Backspace');
      onSendControl('up', 'Backspace');
    }
    if (diff.insert) {
      onSendText(diff.insert);
    }

    if (nextVal.length >= MAX_CLIPBOARD_BYTES) resetLocalDraft();
    else lastSentRef.current = nextVal;
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (settingsOpen) {
      // Keep the native keyboard up while selecting a chord. IME input must
      // never be interpreted as a remote shortcut or committed text here.
      if (composingRef.current || isImeEvent(e.nativeEvent)) return;
      e.preventDefault();
      if (e.key === 'Escape' && !e.repeat) {
        if (editing) setSettings('keys');
        else closeSettings();
      }
      return;
    }
    if (
      composingRef.current ||
      isImeEvent({
        isComposing: e.nativeEvent.isComposing,
        key: e.key,
        keyCode: e.keyCode,
      })
    ) {
      return;
    }

    const control = controlFromKeyOrCode(e.code, e.key);
    if (!control || control === 'Space') return;

    const route = heldControls.current.get(control);
    if (e.repeat && (!route || route === 'chord')) {
      e.preventDefault();
      return;
    }
    // Native Backspace edits the local draft until it is empty, then repeats go to the host.
    if (control === 'Backspace' && !latched.length && e.currentTarget.value.length > 0 && route !== 'remote') {
      heldControls.current.set(control, 'local');
      return;
    }

    e.preventDefault();
    if (!e.repeat && latched.length > 0) {
      if (requestCtrlAltDel({ control }, latched)) return;
      heldControls.current.set(control, 'chord');
      onSendChord(buildSoftKeyChord(latched, { control }), chordPlatform);
      setLatched([]);
    } else {
      heldControls.current.set(control, 'remote');
      onSendControl('down', control);
    }

    if (control === 'Enter') {
      resetLocalDraft();
    }
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const control = controlFromKeyOrCode(e.code, e.key);
    if (!control) return;
    const route = heldControls.current.get(control);
    heldControls.current.delete(control);
    if (route === 'remote') {
      e.preventDefault();
      onSendControl('up', control);
    }
  };

  const handleCompositionStart = () => {
    composingRef.current = true;
  };

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLInputElement>) => {
    composingRef.current = false;
    syncInputValue(e.currentTarget, true);
  };

  const handleInput = (e: React.FormEvent<HTMLInputElement>) => {
    if (composingRef.current || (e.nativeEvent as InputEvent).isComposing) return;
    syncInputValue(e.currentTarget);
  };

  const hideButton = (
    <button type="button" className="softbar-icon soft-keyboard-hide" data-testid="soft-hide"
      aria-label={t(locale, 'softHide')} title={t(locale, 'softHide')} onClick={onHide}>
      <Keyboard size={touchKeyboard ? 22 : 19} aria-hidden="true" />
      <ChevronDown size={touchKeyboard ? 16 : 13} aria-hidden="true" />
    </button>
  );

  return (
    <div
      ref={panelRef}
      className="softbar"
      data-single-row={touchKeyboard && singleRow || undefined}
      data-floating={floating || undefined}
      data-session-toolbar={floating && !settingsOpen || undefined}
      data-input-scope="local"
      data-testid="softbar"
      data-keyboard-mode={mode}
      style={{
        '--softbar-stage-width': `${viewportWidth}px`,
        '--softbar-stage-height': `${viewportHeight}px`,
        '--soft-key-space': `${reservedSpace}px`,
        '--softbar-height': `${barHeight}px`,
        '--soft-shortcut-space': `${Math.max(0, viewportHeight - reservedSpace - barHeight - 8)}px`,
      } as React.CSSProperties}
      onPointerDownCapture={e => {
        if (composingRef.current) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onPointerDown={e => {
        showKeyFeedback(e.target);
        e.stopPropagation();
      }}
      onClickCapture={e => {
        // Blurring the input during composition can commit the unfinished phonetic spelling.
        if (composingRef.current) {
          e.preventDefault();
          e.stopPropagation();
          onNotify('softFinishComposition');
          return;
        }
        showKeyFeedback(e.target);
      }}
      onPointerMove={floating ? e => e.stopPropagation() : undefined}
      onMouseDown={(e) => {
        // Tapping the preview or a gap must keep keyboard focus in the picker.
        if (settingsOpen || mode === 'system' || (e.target instanceof Element && e.target.closest('button'))) {
          e.preventDefault();
        }
      }}
    >
      {floating && <KeyboardDragHandle locale={locale} panelRef={panelRef} positionRef={positionRef} />}
      <div className="soft-function-row" data-testid="soft-function-row">
        <div ref={settingsOpen ? settingsRegion : null}>
          {settingsOpen && touchKeyboard && (
            <div className="soft-settings-backdrop" aria-hidden="true" data-editing={editing || undefined}
              onMouseDown={e => e.preventDefault()} onClick={closeSettings} />
          )}
          <button type="button" className="soft-key-btn soft-function-settings" data-testid="soft-shortcut-toggle"
            aria-label={t(locale, 'softShortcutSettings')} aria-expanded={settingsOpen}
            onClick={() => {
              if (settingsOpen) return closeSettings();
              // Mouse and touch leave the remote input focused. Keyboard users
              // opening the picker from the toolbar should return to its button.
              focusBeforeSettings.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
              releaseControls();
              setLatched([]);
              setSettings('keys');
            }}>
            <ListPlus size={18} aria-hidden="true" />
          </button>
          {editing && <SoftShortcutEditor
            locale={locale}
            options={shortcutOptions}
            describe={describeShortcut}
            showCtrlAltDel={showCtrlAltDel}
            system={mode === 'system'}
            onAdd={shortcut => {
              toggleShortcut(shortcut);
              setSettings('keys');
            }}
            onBack={() => setSettings('keys')}
          />}
          {settings === 'keys' && <SoftShortcutSettings
            locale={locale}
            options={shortcutOptions}
            system={mode === 'system'}
            mobile={touchKeyboard ? {
              order: visibleShortcuts.map(item => shortcutId(item)),
              onMove: (from, to) => saveShortcuts(moveShortcut(shortcuts, from, to, remotePlatform)),
            } : undefined}
            onToggle={toggleShortcut}
            onCustomize={() => setSettings('custom')}
            onClose={closeSettings}
          />}
        </div>
        <div
          className="soft-key-strip"
          data-testid="soft-key-strip"
          role="toolbar"
          inert={editing}
          aria-label={t(locale, 'specialKeysAria')}
        >
          {visibleShortcuts.map(shortcut => {
            const label = describeShortcut(shortcut);
            const isCombo = shortcut.modifiers.length > 0;
            const modifier = isCombo ? undefined : STICKY_MODIFIERS.find(item => item.control === shortcut.key);
            const isActive = modifier ? latched.includes(modifier.control) : undefined;
            const feedbackId = `shortcut-${shortcutId(shortcut)}`;
            const choice = shortcutChoices.find(item => item.value === shortcut.key);
            return <button key={feedbackId} type="button"
              ref={button => {
                if (button && addedKey.current === shortcutId(shortcut)) {
                  const picked = settingsRegion.current?.querySelector('.soft-picked');
                  if (picked) picked.scrollLeft = picked.scrollWidth;
                  button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                  addedKey.current = null;
                }
              }}
              className="soft-key-btn"
              data-testid={modifier ? `soft-mod-${modifier.label.toLowerCase()}` : isCombo ? 'soft-shortcut' : undefined}
              data-function-key={!isCombo ? shortcut.key : undefined}
              aria-label={isCombo ? undefined : choice?.aria}
              aria-pressed={isActive}
              data-key-feedback={feedbackId}
              {...bindRepeat(isCombo ? undefined : shortcut.key, () => sendShortcut(shortcut))}>
              {label}
            </button>;
          })}
        </div>
        {floating && hideButton}
      </div>

      {touchKeyboard && <div className="soft-operation-row" data-testid="soft-operation-row">
        <button type="button" className="soft-keyboard-switch" data-testid="soft-keyboard-switch"
          onClick={changeTouchKeyboard}>
          <ArrowLeftRight size={16} aria-hidden="true" />
          <span>{t(locale, mode === 'system' ? 'softSwitchToVirtualKeyboard' : 'softSwitchToSystemKeyboard')}</span>
        </button>
        {hideButton}
      </div>}
      {mode === 'virtual' && (
        <div className="virtual-keyboard" data-testid="virtual-keyboard"
          role="group" aria-label={t(locale, 'softVirtualKeyboard')} inert={waitingForSpace || editing}
          data-keyboard-page={symbolsPage ? 'symbols' : 'letters'}>
          {[DIGIT_ROW, ...(symbolsPage ? SYMBOL_ROWS : LETTER_ROWS), KEYBOARD_BOTTOM_ROW].map((row, rowIndex) => (
            <div className="virtual-keyboard-row" key={rowIndex}>
              {row === KEYBOARD_BOTTOM_ROW && (
                <button type="button" className="soft-key-btn virtual-keyboard-page"
                  data-testid="virtual-keyboard-page" data-key-feedback="keyboard-page"
                  aria-label={t(locale, symbolsPage ? 'softLetterKeys' : 'softPunctuationKeys')}
                  onClick={() => setSymbolsPage(!symbolsPage)}>
                  {symbolsPage ? 'ABC' : '?!#'}
                </button>
              )}
              {row.map((key, keyIndex) => {
                const control = 'control' in key ? key.control : undefined;
                const lockedShift = control === 'Shift' && capsLocked && !symbolsPage;
                const { label, aria } = lockedShift
                  ? { label: '⇪', aria: t(locale, 'softKeyCapsLock') }
                  : 'control' in key
                  ? controlKeyText(key)
                  : { label: shiftActive || uppercase(key.chr) ? key.shifted : key.chr, aria: undefined };
                const alternate = 'chr' in key && (row === DIGIT_ROW || symbolsPage) && key.shifted !== key.chr
                  ? (shiftActive ? key.chr : key.shifted) : undefined;
                const modifierActive = control && isModifier(control) ? lockedShift || latched.includes(control) : undefined;
                const feedbackId = 'chr' in key
                  ? (/[a-z]/.test(key.chr) ? `letter-${key.chr}` : `symbol-${key.chr}`)
                  : `virtual-${control}-${rowIndex}-${keyIndex}`;
                return <button type="button" className={`soft-key-btn${modifierActive ? ' active' : ''}`}
                  key={feedbackId}
                  style={{ '--virtual-key-width': key.width ?? 1 } as React.CSSProperties}
                  data-key={control}
                  aria-label={aria ?? label}
                  aria-pressed={modifierActive}
                  data-key-feedback={feedbackId}
                  {...bindRepeat(control, () => tapVirtualKey(key))}>
                  {alternate !== undefined && <span className="virtual-key-alternate" aria-hidden="true">{alternate}</span>}
                  <span>{label}</span>
                </button>;
              })}
            </div>
          ))}
        </div>
      )}
      {mode === 'system' && <input
        ref={inputRef}
        type="text"
        className="soft-key-capture"
        data-testid="soft-input"
        data-session-notice={settingsOpen || undefined}
        aria-label={t(locale, 'softPlaceholder')}
        tabIndex={-1}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onBlur={releaseControls}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onInput={handleInput}
        onPaste={e => {
          if (settingsOpen) {
            e.preventDefault();
            return;
          }
          const text = e.clipboardData.getData('text/plain');
          if (!text) return;
          if (!onPasteText) {
            const error = clipboardTextError(text);
            if (error) {
              e.preventDefault();
              onNotify(error, true);
              return;
            }
            if (!/[\r\n]/.test(text)) return;
          }
          e.preventDefault();
          setLatched([]);
          if (onPasteText && !onPasteText(text)) return;
          onSendText(text);
          resetLocalDraft();
        }}
      />}
    </div>
  );
}
