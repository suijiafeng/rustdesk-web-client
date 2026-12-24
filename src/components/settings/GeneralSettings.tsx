import { SHOW_ADVANCED_MENU_ITEMS } from '../menuOptions';
import { useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { t, type Locale } from '../../lib/i18n';
import type { ThemePreference } from '../../lib/theme';
import type { VaultAutoLockMinutes } from '../../lib/vault';
import { AdaptiveSelect } from '../AdaptiveSelect';
import { ModifierMappingSelect } from '../ModifierMappingSelect';
import { ScrollDirectionSelect } from '../ScrollDirectionSelect';
import { ConfirmDialog } from '../RestartAction';
import { vaultErrorText } from '../VaultModal';
import { SettingsDisclosure } from './SettingsDisclosure';
import { SettingsHelp } from './SettingsHelp';
import type { SettingsViewProps } from './types';

const THEME_OPTIONS: ReadonlyArray<{ id: ThemePreference; key: 'themeLight' | 'themeDark' | 'themeSystem' }> = [
  { id: 'light', key: 'themeLight' },
  { id: 'dark', key: 'themeDark' },
  { id: 'system', key: 'themeSystem' },
];

const AUTO_LOCK_LABELS: ReadonlyArray<{ value: VaultAutoLockMinutes; key: 'vaultAutoLock5' | 'vaultAutoLock15' | 'vaultAutoLock30' | 'vaultAutoLockOff' }> = [
  { value: 5, key: 'vaultAutoLock5' },
  { value: 15, key: 'vaultAutoLock15' },
  { value: 30, key: 'vaultAutoLock30' },
  { value: 0, key: 'vaultAutoLockOff' },
];

type ConfirmKind = 'passwords' | 'defaults' | 'resetVault' | null;

export function GeneralSettings({
  locale,
  localePreference,
  theme,
  displayPrefs,
  touchMode = false,
  isTouchLayout = false,
  savedPasswordCount = 0,
  vaultStatus,
  vaultAutoLockMinutes = 15,
  onChangeVaultAutoLock,
  onOpenVaultModal,
  onLockVault,
  onResetVault,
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
  | 'isTouchLayout'
  | 'vaultStatus'
  | 'vaultAutoLockMinutes'
  | 'onChangeVaultAutoLock'
  | 'onOpenVaultModal'
  | 'onLockVault'
  | 'onResetVault'
  | 'onUpdateDisplayPrefs'
  | 'onToggleTouchMode'
>>) {
  const id = useId();
  const keepAwakeLabel = t(locale, 'optKeepScreenAwake');
  const [confirmKind, setConfirmKind] = useState<ConfirmKind>(null);
  const [resetNotice, setResetNotice] = useState(false);
  const [clearResult, setClearResult] = useState<'pending' | 'success' | { error: string }>();
  const [resetResult, setResetResult] = useState<'success' | { error: string }>();
  const hasScreenLock = vaultStatus === 'unlocked';
  const confirmingPasswords = confirmKind === 'passwords';
  const confirmingResetVault = confirmKind === 'resetVault';
  const confirmAction = async () => {
    if (confirmingPasswords && onClearAllSavedPasswords) {
      setClearResult('pending');
      try {
        await onClearAllSavedPasswords();
        setClearResult('success');
      } catch (error) {
        setClearResult({ error: vaultErrorText(locale, error) });
      }
    } else if (confirmingResetVault && onResetVault) {
      try {
        onResetVault();
        setResetResult('success');
      } catch (error) {
        setResetResult({ error: vaultErrorText(locale, error) });
      }
    } else if (confirmKind === 'defaults' && onResetDefaults) {
      onResetDefaults();
      setResetNotice(true);
    }
  };

  const touchOptions = displayPrefs && onUpdateDisplayPrefs && (
    <>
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
      {SHOW_ADVANCED_MENU_ITEMS && (
        <>
          <label className="settings-option-row">
            <span>{t(locale, 'trackpadSensitivity')}</span>
            <input type="range" className="rd-range max-w-[38%]" min={25} max={300} step={5}
              aria-label={t(locale, 'trackpadSensitivity')} aria-valuetext={`${displayPrefs.trackpadSensitivity}%`}
              data-testid="settings-trackpad-sensitivity" value={displayPrefs.trackpadSensitivity}
              onChange={e => onUpdateDisplayPrefs({ trackpadSensitivity: e.target.valueAsNumber })} />
            <output className="tabular-nums text-end min-w-11">{displayPrefs.trackpadSensitivity}%</output>
          </label>
          <label className="settings-option-row">
            <input type="checkbox" role="switch" className="ui-switch" data-testid="settings-trackpad-acceleration"
              checked={displayPrefs.trackpadAcceleration}
              onChange={e => onUpdateDisplayPrefs({ trackpadAcceleration: e.target.checked })} />
            <span>{t(locale, 'trackpadAcceleration')}</span>
          </label>
          <label className="settings-option-row">
            <input type="checkbox" role="switch" className="ui-switch" data-testid="settings-touch-feedback"
              checked={displayPrefs.touchFeedback}
              onChange={e => onUpdateDisplayPrefs({ touchFeedback: e.target.checked })} />
            <span>{t(locale, 'touchFeedback')}</span>
          </label>
        </>
      )}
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
    </>
  );

  return (
    <div className="flex flex-col">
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

      {isTouchLayout && touchOptions && (
        <section className="rd-settings-card">
          <h3 className="rd-settings-card-title">{t(locale, 'touchKeyboardSectionTitle')}</h3>
          {touchOptions}
        </section>
      )}

      {displayPrefs && onUpdateDisplayPrefs && (
        <SettingsDisclosure title={t(locale, 'remotePreferencesSectionTitle')} testId="settings-remote-preferences">
          {SHOW_ADVANCED_MENU_ITEMS && !isTouchLayout && touchOptions}
          {SHOW_ADVANCED_MENU_ITEMS && (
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
          )}

          {isTouchLayout && (
            <label className="settings-option-row">
              <span>{t(locale, 'scrollDirection')}</span>
              <ScrollDirectionSelect
                locale={locale}
                testId="settings-opt-reverse-wheel"
                reverse={displayPrefs.reverseMouseWheel}
                onChange={(reverseMouseWheel) => onUpdateDisplayPrefs({ reverseMouseWheel })}
              />
            </label>
          )}

          {SHOW_ADVANCED_MENU_ITEMS && (
            <div className="settings-option-row">
              <span className="inline-flex items-center gap-1 min-w-0">
                <span>{t(locale, 'modifierMapping')}</span>
                <SettingsHelp
                  locale={locale}
                  label={t(locale, 'modifierMapping')}
                  description={t(locale, 'modifierMappingHelp')}
                  testId="settings-modifier-mapping-help"
                />
              </span>
              <ModifierMappingSelect
                locale={locale}
                testId="settings-opt-modifier-mapping"
                value={displayPrefs.modifierMapping}
                onChange={(modifierMapping) => onUpdateDisplayPrefs({ modifierMapping })}
              />
            </div>
          )}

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

          {SHOW_ADVANCED_MENU_ITEMS && (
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
          )}

          {SHOW_ADVANCED_MENU_ITEMS && (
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
      )}

      {(hasScreenLock || vaultStatus === 'unconfigured') && onOpenVaultModal && (
        <section className="rd-settings-card" data-testid="settings-vault-section">
          <div className="rd-settings-card-title flex flex-wrap items-center justify-between gap-x-2">
            <div className="rd-settings-help-label">
              <h3 className="m-0">{t(locale, 'vaultTitle')}</h3>
              <SettingsHelp
                locale={locale}
                label={t(locale, 'vaultTitle')}
                description={t(locale, 'vaultSetupHint')}
                testId="settings-vault-help"
                tipTestId="settings-vault-help-tip"
              />
            </div>
            {hasScreenLock && onLockVault && (
              <button type="button" className="rd-text-action" data-testid="settings-vault-lock" onClick={onLockVault}>
                {t(locale, 'vaultLockAction')}
              </button>
            )}
          </div>

          <button
            type="button"
            className="settings-option-row"
            data-testid={hasScreenLock ? 'settings-vault-change-password' : 'settings-vault-setup'}
            onClick={() => {
              setResetResult(undefined);
              onOpenVaultModal(hasScreenLock ? 'change' : 'setup');
            }}
          >
            <span>{t(locale, hasScreenLock ? 'vaultChangePasswordAction' : 'vaultSetupAction')}</span>
            <ChevronRight size={16} className="text-[var(--ink-soft)]" aria-hidden="true" />
          </button>
          {!hasScreenLock && resetResult === 'success' && (
            <p className="rd-settings-description text-[var(--ink-soft)] mt-0 mb-2" role="status">
              {t(locale, 'vaultResetNotice')}
            </p>
          )}

          {hasScreenLock && onChangeVaultAutoLock && (
            <label className="settings-option-row">
              <span>{t(locale, 'vaultAutoLockLabel')}</span>
              <AdaptiveSelect
                label={t(locale, 'vaultAutoLockLabel')}
                testId="settings-vault-autolock"
                value={String(vaultAutoLockMinutes)}
                options={AUTO_LOCK_LABELS.map((opt) => ({ value: String(opt.value), label: t(locale, opt.key) }))}
                onChange={(value) => onChangeVaultAutoLock(Number(value) as VaultAutoLockMinutes)}
              />
            </label>
          )}

          {hasScreenLock && onResetVault && (
            <div className="settings-option-row">
              <span>{t(locale, 'vaultLocalData')}</span>
              <button
                type="button"
                className="rd-text-action danger"
                data-testid="settings-vault-reset"
                onClick={() => {
                  setResetResult(undefined);
                  setConfirmKind('resetVault');
                }}
              >
                {t(locale, 'vaultResetAction')}
              </button>
            </div>
          )}
          {resetResult && resetResult !== 'success' && (
            <p className="rd-settings-description m-0 text-[var(--bad)]" role="alert">{resetResult.error}</p>
          )}
        </section>
      )}

      {((displayPrefs && onUpdateDisplayPrefs) || onClearAllSavedPasswords || onResetDefaults) && (
        <SettingsDisclosure title={t(locale, 'securityDataSectionTitle')} testId="settings-local-data">
          {displayPrefs && onUpdateDisplayPrefs && (
            <>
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
            </>
          )}

          {onClearAllSavedPasswords && (
            <div className="settings-option-row">
              <div className="min-w-0 flex-1">
                <div>{t(locale, 'savedPasswordsTitle')}</div>
                {typeof clearResult === 'object' ? (
                  <div className="rd-settings-description text-[var(--bad)]" role="alert">{clearResult.error}</div>
                ) : (
                  <div className="rd-settings-description text-[var(--ink-soft)]" role="status">
                    {clearResult === 'success' && savedPasswordCount === 0 ? t(locale, 'passwordsClearedNotice') : null}
                  </div>
                )}
              </div>
              <button
                type="button"
                className="rd-text-action"
                data-testid="settings-clear-passwords"
                aria-busy={clearResult === 'pending'}
                disabled={savedPasswordCount === 0 || clearResult === 'pending'}
                onClick={() => {
                  setClearResult(undefined);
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
                className="rd-text-action"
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
        </SettingsDisclosure>
      )}

      <ConfirmDialog
        open={confirmKind !== null}
        locale={locale}
        title={t(
          locale,
          confirmingPasswords
            ? 'confirmClearPasswordsTitle'
            : confirmingResetVault
              ? 'confirmResetVaultTitle'
              : 'confirmResetDefaultsTitle',
        )}
        description={t(
          locale,
          confirmingPasswords
            ? 'confirmClearPasswordsBody'
            : confirmingResetVault
              ? 'confirmResetVaultBody'
              : 'confirmResetDefaultsBody',
        )}
        confirmLabel={t(
          locale,
          confirmingPasswords
            ? 'clearAllAction'
            : confirmingResetVault
              ? 'vaultResetAction'
              : 'resetDefaultsAction',
        )}
        danger={confirmingPasswords || confirmingResetVault}
        onClose={() => setConfirmKind(null)}
        onConfirm={confirmAction}
      />
    </div>
  );
}


