import { ArrowLeft, Check, GripVertical, Plus, X } from 'lucide-react';
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from 'react';
import { useShortcutDrag } from '../hooks/useShortcutDrag';
import { t, type Locale } from '../lib/i18n';
import {
  FUNCTION_KEY_CHOICES, isCtrlAltDelChord, isImeFunctionKey, SHORTCUT_KEY_ROWS,
  shortcutFromEvent, shortcutId, STICKY_MODIFIERS, type SoftShortcut,
} from '../lib/softKeyboardLayout';

export type { SoftShortcut };

interface ShortcutOption {
  id: string;
  label: string;
  aria?: string;
  selected: boolean;
  shortcut: SoftShortcut;
}

interface MobileOrder {
  order: string[];
  onMove: (from: string, to: string) => void;
}

function useShortcutFocus(system: boolean) {
  const ref = useRef<HTMLButtonElement>(null);
  // A toggle can remove the focused key, or make the Add button unavailable.
  // Let the phone's native input retain focus while its keyboard is up.
  useLayoutEffect(() => {
    if (system) return;
    const active = document.activeElement;
    // Chromium can defer the blur of a newly disabled button until paint.
    if (active === document.body || (active instanceof HTMLButtonElement && active.disabled)) {
      // The header may have scrolled out of a short picker.
      ref.current?.focus();
    }
  });
  return { ref, autoFocus: !system };
}

// Keep Tab in the picker: moving focus back to the remote capture would send
// the user's next keystroke to the host while the editor still looks active.
function handleNavigation(event: KeyboardEvent<HTMLElement>, back: () => void) {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return true;
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    return true;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) back();
    return true;
  }
  if (event.key !== 'Tab') return false;
  if (event.ctrlKey || event.altKey || event.metaKey) return true;
  const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled');
  const first = buttons[0];
  const last = buttons[buttons.length - 1];
  if (event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
  return true;
}

function SelectedKeys({ locale, mobile, options, onRemove }: {
  locale: Locale;
  mobile: MobileOrder;
  options: readonly ShortcutOption[];
  onRemove: (shortcut: SoftShortcut) => void;
}) {
  const startDrag = useShortcutDrag(mobile.onMove);
  const byId = new Map(options.map(option => [option.id, option]));
  return (
    <div className="soft-picked" role="group" aria-label={t(locale, 'softSelectedKeys')}
      data-testid="soft-picked" onPointerDown={startDrag} onContextMenu={event => event.preventDefault()}>
      {!mobile.order.length && <span>{t(locale, 'softAddHint')}</span>}
      {mobile.order.map((id, index) => {
        const option = byId.get(id);
        if (!option) return null;
        const { label, aria, shortcut } = option;
        return (
          <div key={id} data-picked-key={id}>
            <button type="button" className="soft-shortcut-chip" data-shortcut-option={id}
              aria-label={aria} aria-pressed="true"
              onKeyDown={event => {
                const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
                if (!step) return;
                event.preventDefault();
                event.stopPropagation();
                const target = mobile.order[index + step];
                if (target) mobile.onMove(id, target);
              }}>{label}</button>
            <button type="button" className="soft-remove-key" data-remove-key={id}
              aria-label={t(locale, 'softRemoveKey').replace('{key}', aria ?? label)}
              onClick={() => onRemove(shortcut)}>
              <X size={10} strokeWidth={3} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function SoftShortcutEditor({ locale, options, describe, showCtrlAltDel, system, onAdd, onBack }: {
  locale: Locale;
  options: readonly ShortcutOption[];
  describe: (shortcut: SoftShortcut) => string;
  showCtrlAltDel: boolean;
  system: boolean;
  onAdd: (shortcut: SoftShortcut) => void;
  onBack: () => void;
}) {
  const [draft, setDraft] = useState<SoftShortcut>({ key: '', modifiers: [] });
  const initialFocus = useShortcutFocus(system);
  const { key, modifiers } = draft;
  const id = shortcutId(draft);
  const duplicate = options.some(option => option.selected && option.id === id);
  const unavailable = !showCtrlAltDel && isCtrlAltDelChord(key, modifiers);
  const preview = key || modifiers.length ? describe({ key: key || '…', modifiers }) :
    t(locale, system ? 'softPickShortcut' : 'softRecordShortcut');
  const toggleModifier = (value: string) => {
    setDraft(previous => ({
      key: previous.key,
      modifiers: STICKY_MODIFIERS.map(mod => mod.control)
        .filter(control => previous.modifiers.includes(control) !== (control === value)),
    }));
  };
  const keyButton = (value: string, aria?: string) => (
    <button key={value} type="button" data-shortcut-key={value} aria-label={aria} aria-pressed={key === value}
      onClick={() => setDraft(previous => ({ ...previous, key: value }))}>
      {describe({ key: value, modifiers: [] })}
    </button>
  );
  return (
    <section className="soft-shortcut-settings soft-shortcut-editor" role="dialog"
      aria-label={t(locale, 'softCustomShortcut')} data-testid="soft-shortcut-editor" data-session-notice
      onKeyDown={event => {
        if (handleNavigation(event, onBack)) return;
        const shortcut = shortcutFromEvent(event.nativeEvent);
        if (!shortcut) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) setDraft(shortcut);
      }}>
      <div className="soft-editor-heading">
        <button type="button" className="softbar-icon" data-testid="soft-custom-back"
          {...initialFocus} aria-label={t(locale, 'back')} onClick={onBack}>
          <ArrowLeft size={17} aria-hidden="true" />
        </button>
        <output aria-live="polite" data-testid="soft-custom-preview">{preview}</output>
        <button type="button" className="softbar-icon" data-testid="soft-custom-add"
          disabled={!key || duplicate || unavailable} onClick={() => onAdd(draft)}>
          {t(locale, unavailable ? 'softWindowsOnly' : duplicate ? 'softShortcutAdded' : 'softAddShortcut')}
        </button>
      </div>
      <div className="soft-editor-list">
        <div className="soft-editor-modifiers" role="group" aria-label={t(locale, 'modifierMapping')}>
          {STICKY_MODIFIERS.map(({ control }) => (
            <button key={control} type="button" aria-pressed={modifiers.includes(control)}
              data-shortcut-modifier={control} onClick={() => toggleModifier(control)}>
              {describe({ key: control, modifiers: [] })}
            </button>
          ))}
        </div>
        {SHORTCUT_KEY_ROWS.map(row => (
          <div className="soft-editor-keys" key={row[0]}>{row.map(value => keyButton(value))}</div>
        ))}
        <div className="soft-editor-keys soft-editor-special" role="group" aria-label={t(locale, 'specialKeysAria')}>
          {FUNCTION_KEY_CHOICES.map(({ control, textKey }) => keyButton(control, textKey && t(locale, textKey)))}
        </div>
      </div>
    </section>
  );
}

export function SoftShortcutSettings({ locale, options: allOptions, mobile, system, onToggle, onCustomize, onClose }: {
  locale: Locale;
  options: readonly ShortcutOption[];
  mobile?: MobileOrder;
  system: boolean;
  onToggle: (shortcut: SoftShortcut) => void;
  onCustomize: () => void;
  onClose: () => void;
}) {
  const initialFocus = useShortcutFocus(system);
  const options = mobile ? allOptions.filter(option => !option.selected) : allOptions;
  const languageKeys = options.filter(option => isImeFunctionKey(option.shortcut.key));
  const groups = languageKeys.length ? [
    { title: t(locale, 'softLanguageKeys'), options: languageKeys },
    { title: t(locale, 'softOtherFunctionKeys'), options: options.filter(option => !isImeFunctionKey(option.shortcut.key)) },
  ] : [{ title: '', options }];
  return (
    <section className="soft-shortcut-settings" role="dialog" aria-label={t(locale, 'softShortcutSettings')}
      data-testid="soft-shortcut-settings"
      data-session-notice
      onKeyDown={event => handleNavigation(event, onClose)}>
      {mobile ? <>
        <header>
          <span><GripVertical size={15} aria-hidden="true" />{t(locale, 'softSortKeys')}</span>
          <button type="button" className="softbar-icon" {...initialFocus} onClick={onClose}>{t(locale, 'softKeysDone')}</button>
        </header>
        <SelectedKeys locale={locale} mobile={mobile} options={allOptions} onRemove={onToggle} />
      </> : <header>
        <strong>{t(locale, 'softShortcutSettings')}</strong>
        <button type="button" className="softbar-icon" {...initialFocus} aria-label={t(locale, 'close')} onClick={onClose}>
          <X size={17} aria-hidden="true" />
        </button>
      </header>}
      {groups.map(group => (
        <fieldset key={group.title} className="soft-shortcut-group">
          {group.title && <legend>{group.title}</legend>}
          <div className="soft-shortcut-options">
            {group.options !== languageKeys && (
              <button type="button" className="soft-shortcut-chip soft-custom-trigger" data-testid="soft-custom-open"
                onClick={onCustomize}>
                <Plus size={14} aria-hidden="true" />{t(locale, 'softCustomShortcut')}
              </button>
            )}
            {group.options.map(({ id, label, aria, selected, shortcut }) => (
              <button key={id} type="button" className="soft-shortcut-chip" data-shortcut-option={id}
                aria-label={aria} aria-pressed={selected} onClick={() => onToggle(shortcut)}>
                <span>{label}</span>{selected && <Check size={13} aria-hidden="true" />}
              </button>
            ))}
          </div>
        </fieldset>
      ))}
    </section>
  );
}
