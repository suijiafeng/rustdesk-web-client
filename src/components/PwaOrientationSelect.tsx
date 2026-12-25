import { Info, Loader2, Smartphone } from 'lucide-react';
import { useContext, useId } from 'react';
import { switchedToPage, t, type Locale } from '../lib/i18n';
import { setPwaOrientation, usePwaState, type PwaOrientationMode } from '../lib/pwa';
import { AdaptiveSelect } from './AdaptiveSelect';
import { SessionUIContext } from './SessionContext';
import { SettingsGroup } from './settings/SettingsDisclosure';

const modeLabels = { landscape: 'pwaLandscape', portrait: 'pwaPortrait' } as const;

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
    else if (result === 'unsupported') showSessionTip('pwaOrientationUnsupported');
  }

  const label = t(locale, 'pwaOrientation');
  const valueLabel = t(locale, modeLabels[mode]);
  const triggerLabel = [label, valueLabel].join(locale === 'zh' ? '，' : ', ');
  const pending = status === 'pending';
  const row = (
    <label className={session ? 'tool-row' : 'settings-option-row'} aria-busy={pending}>
      {session && <Smartphone aria-hidden="true" />}
      <span>{label}</span>
      {status === 'unsupported' && <span hidden id={unsupportedId}>{t(locale, 'pwaOrientationUnsupported')}</span>}
      {pending || status === 'unsupported' ? (
        <button
          type="button"
          className="adaptive-select-trigger"
          data-input-scope="local"
          data-testid="pwa-orientation"
          disabled={pending}
          aria-label={triggerLabel}
          aria-describedby={pending ? undefined : unsupportedId}
          onClick={() => showSessionTip('pwaOrientationUnsupported')}
        >
          <span>{valueLabel}</span>
          {pending ? <Loader2 className="motion-safe:animate-spin" aria-hidden="true" /> : <Info aria-hidden="true" />}
        </button>
      ) : (
        <AdaptiveSelect
          label={label}
          triggerLabel={triggerLabel}
          testId="pwa-orientation"
          tone={session ? 'remote' : undefined}
          value={mode}
          allowReselect={status === 'failed' || status === 'fullscreen-required'}
          options={Object.entries(modeLabels).map(([value, key]) => ({ value, label: t(locale, key) }))}
          onChange={value => void changeOrientation(value as PwaOrientationMode)}
        />
      )}
    </label>
  );
  return session ? row : <SettingsGroup title={t(locale, 'settingsLocal')}>{row}</SettingsGroup>;
}
