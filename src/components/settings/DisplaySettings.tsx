import { SHOW_ADVANCED_MENU_ITEMS } from '../menuOptions';
import { useId } from 'react';
import {
  formatCodecLabel,
  PREFERRED_CODEC_OPTIONS,
  supportsTrueColor,
  type DisplayPrefs,
  type ImageQualityPreset,
  type PreferredCodec,
} from '../../lib/displayPrefs';
import { t } from '../../lib/i18n';
import type { CodecSupport } from '../../lib/protocol';
import { AdaptiveSelect } from '../AdaptiveSelect';
import { WindowsWallpaperPicker } from '../home/windows/WindowsWallpaperPicker';
import { SettingsDisclosure } from './SettingsDisclosure';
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
  homeStyle,
  windowsWallpaper,
  onChangeWindowsWallpaper,
  displayPrefs,
  codecSupport,
  onUpdateDisplayPrefs,
}: Pick<SettingsViewProps,
  'locale' | 'homeStyle' | 'windowsWallpaper' | 'onChangeWindowsWallpaper' | 'displayPrefs' | 'onUpdateDisplayPrefs'
> & {
  codecSupport?: CodecSupport | null;
}) {
  const id = useId();
  const qualityLabel = t(locale, 'qualityRatioLabel');
  const keepAwakeLabel = t(locale, 'optKeepScreenAwake');
  const trueColorLabel = t(locale, 'optTrueColor');
  const trueColorAvailable = supportsTrueColor(codecSupport, displayPrefs.codec);

  return (
    <div className="flex flex-col">
      <section className="rd-settings-card">
        <h3 className="rd-settings-card-title">{t(locale, 'displayVideoSectionTitle')}</h3>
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
      </section>

      <SettingsDisclosure title={t(locale, 'displayAdvancedSectionTitle')} testId="settings-display-advanced">
        {SHOW_ADVANCED_MENU_ITEMS && (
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
        )}
        <div className="settings-option-row">
          <div className="rd-settings-help-label">
            <label htmlFor={`${id}-keep-awake`}>{keepAwakeLabel}</label>
            <SettingsHelp
              locale={locale}
              label={keepAwakeLabel}
              description={t(locale, 'optKeepScreenAwakeHint')}
              descriptionId={`${id}-keep-awake-hint`}
              testId="settings-keep-awake-help"
            />
          </div>
          <input
            id={`${id}-keep-awake`}
            type="checkbox"
            role="switch"
            className="ui-switch"
            data-testid="settings-opt-keep-awake"
            aria-describedby={`${id}-keep-awake-hint`}
            checked={displayPrefs.keepScreenAwake}
            onChange={(e) => onUpdateDisplayPrefs({ keepScreenAwake: e.target.checked })}
          />
        </div>
      </SettingsDisclosure>

      {homeStyle === 'windows' && (
        <WindowsWallpaperPicker locale={locale} value={windowsWallpaper} onChange={onChangeWindowsWallpaper} />
      )}
    </div>
  );
}


