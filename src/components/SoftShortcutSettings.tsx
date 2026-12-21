import { Check, GripVertical, X } from 'lucide-react';
import { useShortcutDrag } from '../hooks/useShortcutDrag';
import { t, type Locale } from '../lib/i18n';
import { isImeFunctionKey, type SoftShortcut } from '../lib/softKeyboardLayout';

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

export function SoftShortcutSettings({ locale, options: allOptions, mobile, onToggle, onClose }: {
  locale: Locale;
  options: readonly ShortcutOption[];
  mobile?: MobileOrder;
  onToggle: (shortcut: SoftShortcut) => void;
  onClose: () => void;
}) {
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
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}>
      {mobile ? <>
        <header>
          <span><GripVertical size={15} aria-hidden="true" />{t(locale, 'softSortKeys')}</span>
          <button type="button" className="softbar-icon" onClick={onClose}>{t(locale, 'softKeysDone')}</button>
        </header>
        <SelectedKeys locale={locale} mobile={mobile} options={allOptions} onRemove={onToggle} />
      </> : <header>
        <strong>{t(locale, 'softShortcutSettings')}</strong>
        <button type="button" className="softbar-icon" aria-label={t(locale, 'close')} onClick={onClose}>
          <X size={17} aria-hidden="true" />
        </button>
      </header>}
      {groups.map(group => (
        <fieldset key={group.title} className="soft-shortcut-group">
          {group.title && <legend>{group.title}</legend>}
          <div className="soft-shortcut-options">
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
