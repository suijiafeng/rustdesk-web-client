import { Smartphone } from 'lucide-react';
import { useContext, useId } from 'react';
import { switchedToPage, t, type Locale } from '../lib/i18n';
import { setPwaOrientation, usePwaState, type PwaOrientationMode } from '../lib/pwa';
import { AdaptiveSelect } from './AdaptiveSelect';
import { SessionUIContext } from './SessionContext';
import { SettingsGroup } from './settings/SettingsDisclosure';

const modeLabels = { landscape: 'pwaLandscape', portrait: 'pwaPortrait', system: 'pwaFollowSystem' } as const;

export function PwaOrientationSelect({ locale, session = false }: { locale: Locale; session?: boolean }) {
  const { orientation } = usePwaState();
  const { showSessionTip } = useContext(SessionUIContext)!;
  const unsupportedId = useId();
  if (!orientation) return null;

  const { mode, status } = orientation;
  async function changeOrientation(next: PwaOrientationMode) {
    const result = await setPwaOrientation(next);
    if (result === 'ready') showSessionTip(switchedToPage(modeLabels[next]));
    else if (result === 'failed') showSessionTip('pwaOrientationFailed');
    else if (result === 'unsaved') showSessionTip('pwaOrientationUnsaved');
    else if (result === 'unsupported') showSessionTip('pwaOrientationUnsupported');
  }

  const label = t(locale, 'pwaOrientation');
  const row = (
    <label className={session ? 'tool-row' : 'settings-option-row'} aria-busy={status === 'pending'}>
      {session && <Smartphone aria-hidden="true" />}
      <span>{label}</span>
      {status === 'unsupported' && <span hidden id={unsupportedId}>{t(locale, 'pwaOrientationUnsupported')}</span>}
      <AdaptiveSelect
        label={label}
        testId="pwa-orientation"
        tone={session ? 'remote' : undefined}
        descriptionId={status === 'unsupported' ? unsupportedId : undefined}
        value={mode}
        allowReselect={status === 'failed' || status === 'unsaved' || status === 'fullscreen-required'}
        options={Object.entries(modeLabels).map(([value, key]) => ({ value, label: t(locale, key) }))}
        disabled={status === 'pending' || status === 'unsupported'}
        onChange={value => void changeOrientation(value as PwaOrientationMode)}
      />
    </label>
  );
  return session ? row : <SettingsGroup title={t(locale, 'settingsLocal')}>{row}</SettingsGroup>;
}
