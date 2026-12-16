import { Settings, X } from 'lucide-react';
import { t } from '../../../lib/i18n';
import type { SettingsHeaderProps } from '../../settings/SettingsView';

export function WindowsSettingsTitleBar({ locale, disabled, onBack }: SettingsHeaderProps) {
  return (
    <header className="rd-windows-titlebar">
      <Settings size={16} aria-hidden="true" />
      <h1>{t(locale, 'tabSettings')}</h1>
      <button type="button" data-testid="mobile-settings-back" aria-label={t(locale, 'close')}
        title={t(locale, 'close')} disabled={disabled} onClick={onBack}>
        <X size={18} aria-hidden="true" />
      </button>
    </header>
  );
}
