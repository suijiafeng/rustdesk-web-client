import { useState } from 'react';
import { t, type Locale } from '../../lib/i18n';
import type { ThemePreference } from '../../lib/theme';
import { AdaptiveSelect } from '../AdaptiveSelect';
import { ScrollDirectionSelect } from '../ScrollDirectionSelect';
import { ConfirmDialog } from '../RestartAction';
import type { SettingsViewProps } from './types';

const THEME_OPTIONS: ReadonlyArray<{ id: ThemePreference; key: 'themeLight' | 'themeDark' | 'themeSystem' }> = [
  { id: 'light', key: 'themeLight' },
  { id: 'dark', key: 'themeDark' },
  { id: 'system', key: 'themeSystem' },
];

type ConfirmKind = 'passwords' | 'defaults' | null;

export function GeneralSettings({
  locale,
  localePreference,
  theme,
  displayPrefs,
  touchMode = false,
  savedPasswordCount = 0,
  onChangeTheme,
  onChangeLocale,
  onUpdateDisplayPrefs,
  onToggleTouchMode,
  onClearAllSavedPasswords,
  onResetDefaults,
}: Pick<
  SettingsViewProps,
  | 'locale'
  | 'localePreference'
  | 'theme'
  | 'savedPasswordCount'
  | 'onChangeTheme'
  | 'onChangeLocale'
  | 'onClearAllSavedPasswords'
  | 'onResetDefaults'
> & Partial<Pick<
  SettingsViewProps,
  | 'displayPrefs'
  | 'touchMode'
  | 'onUpdateDisplayPrefs'
  | 'onToggleTouchMode'
>>) {
  const [confirmKind, setConfirmKind] = useState<ConfirmKind>(null);
  const [resetNotice, setResetNotice] = useState(false);
  const [clearedNotice, setClearedNotice] = useState(false);
  const confirmingPasswords = confirmKind === 'passwords';
  const confirmAction = () => {
    if (confirmingPasswords) {
      onClearAllSavedPasswords?.();
      setClearedNotice(true);
    } else if (confirmKind === 'defaults' && onResetDefaults) {
      onResetDefaults();
      setResetNotice(true);
    }
  };

  const showLocalDataSection = Boolean(onClearAllSavedPasswords || onResetDefaults);

  return (
    <div className="flex flex-col gap-5">
      <section className="rd-settings-card">
        <h3 className="rd-settings-card-title">{t(locale, 'appearanceSectionTitle')}</h3>
        <label className="settings-option-row">
          <span>{t(locale, 'themeTitle')}</span>
          <AdaptiveSelect
            label={t(locale, 'themeTitle')}
            testId="settings-theme"
            value={theme}
            options={THEME_OPTIONS.map((opt) => ({ value: opt.id, label: t(locale, opt.key) }))}
            onChange={(value) => onChangeTheme(value as ThemePreference)}
          />
        </label>
        <label className="settings-option-row">
          <span>{t(locale, 'languageLabel')}</span>
          <AdaptiveSelect
            label={t(locale, 'languageLabel')}
            testId="settings-language-select"
            value={localePreference}
            options={[
              { value: 'default', label: t(locale, 'languageDefault') },
              { value: 'zh', label: '简体中文', lang: 'zh-CN' },
              { value: 'en', label: 'English', lang: 'en' },
            ]}
            onChange={(value) => onChangeLocale(value === 'zh' || value === 'en' ? value : 'default')}
          />
        </label>
      </section>

      {displayPrefs && onUpdateDisplayPrefs && (
        <>
          <section className="rd-settings-card">
            <h3 className="rd-settings-card-title">{t(locale, 'inputMouseSectionTitle')}</h3>
            {onToggleTouchMode && (
              <label className="settings-option-row">
                <input
                  type="checkbox"
                  role="switch"
                  className="ui-switch"
                  data-testid="settings-toggle-touch-mode"
                  checked={touchMode}
                  onChange={onToggleTouchMode}
                />
                <span>{t(locale, 'touchModeOptionLabel')}</span>
              </label>
            )}

            <label className="settings-option-row">
              <span>{t(locale, 'scrollDirection')}</span>
              <ScrollDirectionSelect
                locale={locale}
                testId="settings-opt-reverse-wheel"
                reverse={displayPrefs.reverseMouseWheel}
                onChange={(reverseMouseWheel) => onUpdateDisplayPrefs({ reverseMouseWheel })}
              />
            </label>

            <label className="settings-option-row">
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                data-testid="settings-opt-swap-buttons"
                checked={displayPrefs.swapMouseButtons}
                onChange={(e) => onUpdateDisplayPrefs({ swapMouseButtons: e.target.checked })}
              />
              <span>{t(locale, 'optSwapMouseButtons')}</span>
            </label>

            <label className="settings-option-row">
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                data-testid="settings-opt-map-ctrl-cmd"
                checked={displayPrefs.mapCtrlToMacCommand}
                onChange={(e) => onUpdateDisplayPrefs({ mapCtrlToMacCommand: e.target.checked })}
              />
              <span>{t(locale, 'optMapCtrlToMacCommand')}</span>
            </label>

            <label className="settings-option-row">
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                data-testid="settings-opt-remote-ime"
                checked={displayPrefs.useRemoteIme}
                onChange={(e) => onUpdateDisplayPrefs({ useRemoteIme: e.target.checked })}
              />
              <span>{t(locale, 'optUseRemoteIme')}</span>
            </label>

            <label className="settings-option-row">
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                data-testid="settings-opt-remote-cursor"
                checked={displayPrefs.showRemoteCursor}
                onChange={(e) => onUpdateDisplayPrefs({ showRemoteCursor: e.target.checked })}
              />
              <span>{t(locale, 'optShowRemoteCursor')}</span>
            </label>

            <label className="settings-option-row">
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                data-testid="settings-opt-enlarge-cursor"
                checked={displayPrefs.enlargeCursor}
                onChange={(e) => onUpdateDisplayPrefs({ enlargeCursor: e.target.checked })}
              />
              <span>{t(locale, 'enlargeCursor')}</span>
            </label>

            <label className="settings-option-row">
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                data-testid="settings-opt-follow-cursor"
                checked={displayPrefs.followRemoteCursor}
                onChange={(e) => onUpdateDisplayPrefs({ followRemoteCursor: e.target.checked })}
              />
              <span>{t(locale, 'followRemoteCursor')}</span>
            </label>
          </section>

          <section className="rd-settings-card">
            <h3 className="rd-settings-card-title">{t(locale, 'inputKeyboardSectionTitle')}</h3>
            <label className="settings-option-row">
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                data-testid="settings-opt-auto-keyboard"
                checked={displayPrefs.autoKeyboard}
                onChange={(e) => onUpdateDisplayPrefs({ autoKeyboard: e.target.checked })}
              />
              <span>{t(locale, 'autoKeyboard')}</span>
            </label>

            <label className="settings-option-row">
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                data-testid="settings-opt-view-only"
                checked={displayPrefs.viewOnly}
                onChange={(e) => onUpdateDisplayPrefs({ viewOnly: e.target.checked })}
              />
              <span>{t(locale, 'optViewOnly')}</span>
            </label>

            <label className="settings-option-row">
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                data-testid="settings-opt-disable-clipboard"
                checked={displayPrefs.disableClipboard}
                onChange={(e) => onUpdateDisplayPrefs({ disableClipboard: e.target.checked })}
              />
              <span>{t(locale, 'optDisableClipboard')}</span>
            </label>

            <label className="settings-option-row">
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                data-testid="settings-opt-lock-after-end"
                checked={displayPrefs.lockAfterSessionEnd}
                onChange={(e) => onUpdateDisplayPrefs({ lockAfterSessionEnd: e.target.checked })}
              />
              <span>{t(locale, 'optLockAfterSessionEnd')}</span>
            </label>
          </section>
        </>
      )}

      {showLocalDataSection && (
        <section className="rd-settings-card" data-testid="settings-local-data">
          <h3 className="rd-settings-card-title">{t(locale, 'localDataSectionTitle')}</h3>

          {onClearAllSavedPasswords && (
            <div className="settings-option-row">
              <div className="min-w-0 flex-1">
                <div>{t(locale, 'savedPasswordsTitle')}</div>
                <div className="rd-settings-description text-[var(--ink-soft)]" role="status">
                  {clearedNotice ? t(locale, 'passwordsClearedNotice') : null}
                </div>
              </div>
              <button
                type="button"
                className="rd-btn shrink-0"
                data-testid="settings-clear-passwords"
                disabled={savedPasswordCount === 0}
                onClick={() => {
                  setClearedNotice(false);
                  setConfirmKind('passwords');
                }}
              >
                {t(locale, 'clearAllAction')}
              </button>
            </div>
          )}

          {onResetDefaults && (
            <div className="settings-option-row">
              <div className="min-w-0 flex-1">
                <div>{t(locale, 'resetDefaultsTitle')}</div>
                <div className="rd-settings-description text-[var(--ink-soft)]" role="status">
                  {resetNotice ? t(locale, 'defaultsResetNotice') : null}
                </div>
              </div>
              <button
                type="button"
                className="rd-btn shrink-0"
                data-testid="settings-reset-prefs"
                onClick={() => {
                  setResetNotice(false);
                  setConfirmKind('defaults');
                }}
              >
                {t(locale, 'resetDefaultsAction')}
              </button>
            </div>
          )}

          <ConfirmDialog
            open={confirmKind !== null}
            locale={locale}
            title={t(locale, confirmingPasswords ? 'confirmClearPasswordsTitle' : 'confirmResetDefaultsTitle')}
            description={t(locale, confirmingPasswords ? 'confirmClearPasswordsBody' : 'confirmResetDefaultsBody')}
            confirmLabel={t(locale, confirmingPasswords ? 'clearAllAction' : 'resetDefaultsAction')}
            danger={confirmingPasswords}
            onClose={() => setConfirmKind(null)}
            onConfirm={confirmAction}
          />
        </section>
      )}
    </div>
  );
}


