import { Check, X } from 'lucide-react';
import { t, type Locale } from '../lib/i18n';
import { isImeFunctionKey } from '../lib/softKeyboardLayout';

export interface SoftShortcut {
  modifiers: string[];
  key: string;
  usePrimaryModifier?: boolean;
}

interface ShortcutOption {
  id: string;
  label: string;
  aria?: string;
  selected: boolean;
  shortcut: SoftShortcut;
}

const groupTitles = ['softLanguageKeys', 'softCommonKeys', 'softShortcutKeys', 'softArrowKeys', 'softEditingKeys'] as const;

function groupFor({ key, modifiers }: SoftShortcut): typeof groupTitles[number] {
  if (isImeFunctionKey(key)) return 'softLanguageKeys';
  if (modifiers.length || key.length === 1) return 'softShortcutKeys';
  if (key.startsWith('Arrow') || ['Home', 'End', 'PageUp', 'PageDown'].includes(key)) return 'softArrowKeys';
  if (['Space', 'Enter', 'Backspace', 'CapsLock', 'Delete'].includes(key)) return 'softEditingKeys';
  return 'softCommonKeys';
}

export function SoftShortcutSettings({ locale, options, onToggle, onClose }: {
  locale: Locale;
  options: readonly ShortcutOption[];
  onToggle: (shortcut: SoftShortcut) => void;
  onClose: () => void;
}) {
  const groups = groupTitles.map(title => ({
    title,
    options: options.filter(option => groupFor(option.shortcut) === title),
  })).filter(group => group.options.length);
  return (
    <section className="soft-shortcut-settings" role="dialog" aria-label={t(locale, 'softShortcutSettings')}
      data-testid="soft-shortcut-settings"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}>
      <header>
        <strong>{t(locale, 'softShortcutSettings')}</strong>
        <button type="button" className="softbar-icon" aria-label={t(locale, 'close')} onClick={onClose}>
          <X size={17} aria-hidden="true" />
        </button>
      </header>
      {groups.map(group => (
        <fieldset key={group.title} className="soft-shortcut-group">
          <legend>{t(locale, group.title)}</legend>
          <div className="soft-shortcut-options" data-navigation={group.title === 'softArrowKeys' || undefined}>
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
