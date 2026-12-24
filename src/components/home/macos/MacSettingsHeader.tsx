import { useState } from 'react';
import { Minus, Plus, X } from 'lucide-react';
import { t } from '../../../lib/i18n';
import type { SettingsHeaderProps } from '../../settings/types';

export function MacSettingsHeader({ locale, disabled, onBack }: SettingsHeaderProps) {
  const [size, setSize] = useState<'normal' | 'collapsed' | 'zoomed'>('normal');
  const collapse = t(locale, size === 'collapsed' ? 'restoreWindow' : 'collapseWindow');
  const zoom = t(locale, size === 'zoomed' ? 'restoreWindow' : 'zoomWindow');

  return (
    <header className="rd-mac-header" data-size={size}>
      <div className="rd-mac-lights">
        <button type="button" disabled={disabled} data-testid="mobile-settings-back"
          aria-label={t(locale, 'close')} title={t(locale, 'close')} onClick={onBack}>
          <X aria-hidden="true" />
        </button>
        <button type="button" disabled={disabled} aria-label={collapse} title={collapse}
          onClick={() => setSize(size === 'collapsed' ? 'normal' : 'collapsed')}>
          <Minus aria-hidden="true" />
        </button>
        <button type="button" disabled={disabled} aria-label={zoom} title={zoom}
          onClick={() => setSize(size === 'zoomed' ? 'normal' : 'zoomed')}>
          <Plus aria-hidden="true" />
        </button>
      </div>
      <h1>{t(locale, 'tabSettings')}</h1>
    </header>
  );
}
