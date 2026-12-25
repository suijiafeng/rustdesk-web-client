import { Smartphone } from 'lucide-react';
import { useId } from 'react';
import { t, type Locale } from '../lib/i18n';
import { setPwaOrientation, usePwaState, type PwaOrientationMode } from '../lib/pwa';
import { AdaptiveSelect } from './AdaptiveSelect';
import { SettingsGroup } from './settings/SettingsDisclosure';

export function PwaOrientationSelect({ locale, session = false }: { locale: Locale; session?: boolean }) {
  const { orientation } = usePwaState();
  const hintId = useId();
  if (!orientation) return null;

  const { mode, status } = orientation;
  const hint = status === 'unsupported' ? 'pwaOrientationUnsupported'
    : status === 'fullscreen-required' ? 'pwaOrientationFullscreen'
    : status === 'failed' ? 'pwaOrientationFailed'
    : status === 'unsaved' ? 'pwaOrientationUnsaved'
    : undefined;
  const label = t(locale, 'pwaOrientation');
  const row = (
    <label className={session ? 'tool-row' : 'settings-option-row'} aria-busy={status === 'pending'}>
      {session && <Smartphone aria-hidden="true" />}
      <span>
        {label}
        {hint && <small id={hintId} role="status"
          className={session ? 'block text-xs font-normal text-[var(--remote-muted)]' : 'block text-xs text-[var(--ink-soft)]'}>
          {t(locale, hint)}
        </small>}
      </span>
      <AdaptiveSelect
        label={label}
        testId="pwa-orientation"
        tone={session ? 'remote' : undefined}
        descriptionId={hint ? hintId : undefined}
        value={mode}
        allowReselect={status === 'failed' || status === 'unsaved' || status === 'fullscreen-required'}
        options={[
          { value: 'landscape', label: t(locale, 'pwaLandscape') },
          { value: 'portrait', label: t(locale, 'pwaPortrait') },
          { value: 'system', label: t(locale, 'pwaFollowSystem') },
        ]}
        disabled={status === 'pending' || status === 'unsupported'}
        onChange={value => void setPwaOrientation(value as PwaOrientationMode)}
      />
    </label>
  );
  return session ? row : <SettingsGroup title={t(locale, 'settingsLocal')}>{row}</SettingsGroup>;
}
