import { SHOW_ADVANCED_MENU_ITEMS } from '../menuOptions';
import { useId } from 'react';
import {
  formatCodecLabel,
  frameRateOptions,
  PREFERRED_CODEC_OPTIONS,
  supportsTrueColor,
  type DisplayPrefs,
  type ImageQualityPreset,
  type PreferredCodec,
} from '../../lib/displayPrefs';
import { t } from '../../lib/i18n';
import type { CodecSupport } from '../../lib/protocol';
import { AdaptiveSelect } from '../AdaptiveSelect';
import { PwaOrientationSelect } from '../PwaOrientationSelect';
import { SettingsGroup } from './SettingsDisclosure';
import { SettingsHelp } from './SettingsHelp';
import type { SettingsViewProps } from './types';

const QUALITY_OPTIONS: ReadonlyArray<{
  id: ImageQualityPreset;
  key: 'qualityGoodImage' | 'qualityBalanced' | 'qualityOptimizeReaction' | 'qualityCustom';
}> = [
  { id: 'best', key: 'qualityGoodImage' },
  { id: 'balanced', key: 'qualityBalanced' },
  { id: 'low', key: 'qualityOptimizeReaction' },
  { id: 'custom', key: 'qualityCustom' },
];

export function DisplaySettings({
  locale,
  displayPrefs,
  codecSupport,
  isTouchLayout,
  onUpdateDisplayPrefs,
}: Pick<SettingsViewProps,
  | 'locale'
  | 'displayPrefs'
  | 'onUpdateDisplayPrefs'
> & {
  codecSupport?: CodecSupport | null;
  isTouchLayout?: boolean;
}) {
  const id = useId();
  const qualityLabel = t(locale, 'qualityRatioLabel');
  const trueColorLabel = t(locale, 'optTrueColor');
  const trueColorAvailable = supportsTrueColor(codecSupport, displayPrefs.codec);

  const videoOptions = SHOW_ADVANCED_MENU_ITEMS && (
    <>
      <label className="settings-option-row">
        <span>{t(locale, 'defaultCodec')}</span>
        <AdaptiveSelect
          label={t(locale, 'defaultCodec')}
          testId="settings-codec"
          value={displayPrefs.codec}
          options={PREFERRED_CODEC_OPTIONS.map((value) => ({
            value,
            label: formatCodecLabel(value, t(locale, 'codecAuto')),
            disabled:
              value !== 'auto' &&
              value !== displayPrefs.codec &&
              codecSupport?.[value] === false,
          }))}
          onChange={(value) => onUpdateDisplayPrefs({ codec: value as PreferredCodec })}
        />
      </label>
      <div className="settings-option-row">
        <div className="rd-settings-help-label">
          <label htmlFor={`${id}-true-color`}>{trueColorLabel}</label>
          <SettingsHelp
            locale={locale}
            label={trueColorLabel}
            description={t(locale, 'optTrueColorHint')}
            descriptionId={`${id}-true-color-hint`}
            testId="settings-true-color-help"
          />
        </div>
        <input
          id={`${id}-true-color`}
          type="checkbox"
          role="switch"
          className="ui-switch"
          data-testid="settings-opt-true-color"
          aria-describedby={`${id}-true-color-hint`}
          checked={displayPrefs.trueColor && trueColorAvailable}
          disabled={!trueColorAvailable}
          onChange={(e) => onUpdateDisplayPrefs({ trueColor: e.target.checked })}
        />
      </div>
    </>
  );

  return (
    <>
      <SettingsGroup title={t(locale, 'settingsPicture')}>
        <label className="settings-option-row">
          <span>{t(locale, 'defaultViewStyle')}</span>
          <AdaptiveSelect
            label={t(locale, 'defaultViewStyle')}
            testId="settings-view"
            value={displayPrefs.viewStyle}
            options={[
              { value: 'original', label: t(locale, 'viewStyleOriginal') },
              { value: 'fit', label: t(locale, 'viewStyleFit') },
            ]}
            onChange={(value) => onUpdateDisplayPrefs({ viewStyle: value as DisplayPrefs['viewStyle'] })}
          />
        </label>

        <label className="settings-option-row">
          <input type="checkbox" role="switch" className="ui-switch" data-testid="settings-follow-window"
            checked={displayPrefs.followWindow}
            onChange={event => onUpdateDisplayPrefs({ followWindow: event.target.checked })} />
          <span>{t(locale, 'settingsMultiDisplay')}</span>
        </label>
      </SettingsGroup>
      <SettingsGroup title={t(locale, 'displayQualitySection')}>
        <label className="settings-option-row">
          <span>{t(locale, 'defaultImageQuality')}</span>
          <AdaptiveSelect
            label={t(locale, 'defaultImageQuality')}
            testId="settings-quality"
            value={displayPrefs.qualityPreset}
            options={QUALITY_OPTIONS.map((opt) => ({ value: opt.id, label: t(locale, opt.key) }))}
            onChange={(value) => onUpdateDisplayPrefs({ qualityPreset: value as ImageQualityPreset })}
          />
        </label>

        {displayPrefs.qualityPreset === 'custom' && (
          <div className="rd-slider-group" data-testid="settings-custom-quality-controls">
            <div className="rd-slider-row">
              <div className="rd-settings-help-label">
                <label className="rd-slider-label" htmlFor={`${id}-quality-ratio`}>{qualityLabel}</label>
                <SettingsHelp
                  locale={locale}
                  label={qualityLabel}
                  description={t(locale, 'qualityRatioHint')}
                  descriptionId={`${id}-quality-hint`}
                />
              </div>
              <input
                id={`${id}-quality-ratio`}
                type="range"
                className="rd-range"
                min={20}
                max={200}
                step={2}
                data-testid="settings-custom-bitrate"
                aria-describedby={`${id}-quality-hint`}
                value={displayPrefs.customBitrate}
                onChange={(e) => onUpdateDisplayPrefs({ customBitrate: Number(e.target.value) })}
              />
              <span className="rd-slider-val font-mono-tabular">{displayPrefs.customBitrate}%</span>
            </div>
          </div>
        )}
        <label className="settings-option-row">
          <span>{t(locale, 'settingsDefaultFps')}</span>
          <AdaptiveSelect
            label={t(locale, 'settingsDefaultFps')}
            testId="settings-fps"
            value={String(displayPrefs.targetFps)}
            options={frameRateOptions(displayPrefs.targetFps)}
            onChange={value => onUpdateDisplayPrefs({ targetFps: Number(value) })}
          />
        </label>
        {videoOptions}
      </SettingsGroup>
      <SettingsGroup title={t(locale, 'localDisplaySection')}>
        {isTouchLayout && <PwaOrientationSelect locale={locale} />}
        <div className="settings-option-row">
          <div className="rd-settings-help-label">
            <label htmlFor={`${id}-keep-awake`}>{t(locale, 'optKeepScreenAwake')}</label>
            <SettingsHelp locale={locale} label={t(locale, 'optKeepScreenAwake')}
              description={t(locale, 'optKeepScreenAwakeHint')} descriptionId={`${id}-keep-awake-hint`}
              testId="settings-keep-awake-help" />
          </div>
          <input id={`${id}-keep-awake`} type="checkbox" role="switch" className="ui-switch"
            data-testid="settings-opt-keep-awake" aria-describedby={`${id}-keep-awake-hint`}
            checked={displayPrefs.keepScreenAwake}
            onChange={event => onUpdateDisplayPrefs({ keepScreenAwake: event.target.checked })} />
        </div>
      </SettingsGroup>
    </>
  );
}
