import { useContext, useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { homeStyleLabels, parseHomeStyle } from '../../lib/homeStyles';
import { t, type Locale } from '../../lib/i18n';
import type { ThemePreference } from '../../lib/theme';
import type { VaultAutoLockMinutes } from '../../lib/vault';
import { AdaptiveSelect } from '../AdaptiveSelect';
import { ConfirmDialog } from '../RestartAction';
import { vaultErrorText } from '../VaultModal';
import { DesktopWallpaperPicker } from './DesktopWallpaperPicker';
import { MobileSettingsContext } from './MobileSettingsContext';
import { SettingsDisclosure, SettingsGroup } from './SettingsDisclosure';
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
  homeStyle,
  onChangeHomeStyle,
  desktopWallpaper,
  onChangeDesktopWallpaper,
  displayPrefs,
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
  onClearAllSavedPasswords,
  onResetDefaults,
}: Pick<
  SettingsViewProps,
  | 'locale'
  | 'localePreference'
  | 'theme'
  | 'homeStyle'
  | 'onChangeHomeStyle'
  | 'desktopWallpaper'
  | 'onChangeDesktopWallpaper'
  | 'savedPasswordCount'
  | 'onChangeTheme'
  | 'onChangeLocale'
  | 'onClearAllSavedPasswords'
  | 'onResetDefaults'
> & Partial<Pick<
  SettingsViewProps,
  | 'displayPrefs'
  | 'vaultStatus'
  | 'vaultAutoLockMinutes'
  | 'onChangeVaultAutoLock'
  | 'onOpenVaultModal'
  | 'onLockVault'
  | 'onResetVault'
  | 'onUpdateDisplayPrefs'
>>) {
  const mobileSettings = useContext(MobileSettingsContext);
  const id = useId();
  const [confirmKind, setConfirmKind] = useState<ConfirmKind>(null);
  const [resetNotice, setResetNotice] = useState(false);
  const [clearResult, setClearResult] = useState<'pending' | 'success' | { error: string }>();
  const [resetResult, setResetResult] = useState<'success' | { error: string }>();
  const hasScreenLock = vaultStatus === 'unlocked';
  const confirmingPasswords = confirmKind === 'passwords';
  const confirmingResetVault = confirmKind === 'resetVault';
  const confirmBody = confirmingPasswords ? 'confirmClearPasswordsBody'
    : confirmingResetVault ? 'confirmResetVaultBody' : 'confirmResetDefaultsBody';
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

  const appearance = (
    <SettingsGroup title={t(locale, 'appearanceSectionTitle')}>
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
      <label className="settings-option-row">
        <span>{t(locale, 'homeStyleLabel')}</span>
        <AdaptiveSelect
          label={t(locale, 'homeStyleLabel')}
          testId="settings-home-style"
          value={homeStyle}
          options={Object.entries(homeStyleLabels).map(([value, key]) => ({ value, label: t(locale, key) }))}
          onChange={(value) => onChangeHomeStyle(parseHomeStyle(value))}
        />
      </label>
      {desktopWallpaper && (
        <SettingsDisclosure group="style" testId="settings-system-style" title={t(locale, 'desktopWallpaper')}>
          <DesktopWallpaperPicker locale={locale} value={desktopWallpaper} onChange={onChangeDesktopWallpaper} />
        </SettingsDisclosure>
      )}
    </SettingsGroup>
  );

  const security = displayPrefs && onUpdateDisplayPrefs && (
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

      {mobileSettings && (
        <div className="settings-option-row">
          <div className="rd-settings-help-label">
            <label htmlFor={`${id}-privacy-mode`}>{t(locale, 'privacyMode')}</label>
            <SettingsHelp locale={locale} label={t(locale, 'privacyMode')}
              description={t(locale, 'mobilePrivacyHint')} descriptionId={`${id}-privacy-mode-hint`}
              testId="settings-privacy-mode-help" />
          </div>
          <input
            id={`${id}-privacy-mode`}
            type="checkbox"
            role="switch"
            className="ui-switch"
            data-testid="settings-opt-privacy-mode"
            aria-describedby={`${id}-privacy-mode-hint`}
            checked={displayPrefs.mobilePrivacyMode}
            onChange={(e) => onUpdateDisplayPrefs({ mobilePrivacyMode: e.target.checked })}
          />
        </div>
      )}

      <div className="settings-option-row">
        <div className="rd-settings-help-label">
          <label htmlFor={`${id}-clipboard-sync`}>{t(locale, 'clipSync')}</label>
          <SettingsHelp locale={locale} label={t(locale, 'clipSync')}
            description={t(locale, 'clipSyncScope')} descriptionId={`${id}-clipboard-sync-hint`}
            testId="settings-clipboard-sync-help" />
        </div>
        <input
          id={`${id}-clipboard-sync`}
          type="checkbox"
          role="switch"
          className="ui-switch"
          data-testid="settings-opt-sync-clipboard"
          aria-describedby={`${id}-clipboard-sync-hint`}
          checked={displayPrefs.clipboardSyncEnabled}
          onChange={(e) => onUpdateDisplayPrefs({ clipboardSyncEnabled: e.target.checked })}
        />
      </div>

    </>
  );

  const password = onOpenVaultModal && (
    <>
      <button
        type="button"
        className="settings-option-row"
        data-testid={hasScreenLock ? 'settings-vault-change-password' : 'settings-vault-setup'}
        onClick={() => {
          setResetResult(undefined);
          onOpenVaultModal(hasScreenLock ? 'change' : 'setup');
        }}
      >
        <span>{t(locale, hasScreenLock ? 'vaultChangePasswordAction' : 'vaultTitle')}</span>
        {!hasScreenLock && <span className="rd-setting-value">{t(locale, 'settingsUnset')}</span>}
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
    </>
  );
  const canResetVault = hasScreenLock && onResetVault;
  const resetVault = (
    <>
      {(canResetVault || (mobileSettings && onResetVault)) && (
        <div className="settings-option-row">
          <span>{t(locale, mobileSettings ? 'settingsLocalData' : 'vaultLocalData')}</span>
          <button
            type="button"
            className="rd-text-action danger"
            data-testid="settings-vault-reset"
            disabled={!canResetVault}
            onClick={() => {
              setResetResult(undefined);
              setConfirmKind('resetVault');
            }}
          >
            {t(locale, mobileSettings ? 'reset' : 'settingsErase')}
          </button>
        </div>
      )}
      {resetResult && resetResult !== 'success' && (
        <p className="rd-settings-description m-0 text-[var(--bad)]" role="alert">{resetResult.error}</p>
      )}
    </>
  );

  const storage = (
    <>
      {onClearAllSavedPasswords && (
        <div className="settings-option-row">
          <div className="min-w-0 flex-1">
            <div>{t(locale, 'settingsPasswords')}</div>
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
            <div>{t(locale, 'settingsPreferences')}</div>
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
    </>
  );

  const showVault = (hasScreenLock || vaultStatus === 'unconfigured') && onOpenVaultModal;
  const showData = mobileSettings ? onResetVault : onClearAllSavedPasswords || onResetDefaults;

  return (
    <div className="flex flex-col">
      {appearance}
      {displayPrefs && onUpdateDisplayPrefs && (
        <SettingsGroup title={t(locale, 'settingsSecurity')} testId="settings-security">
          {security}
        </SettingsGroup>
      )}

      {(showVault || showData) && (
        <SettingsGroup title={t(locale, 'localSecurityAndData')}>
          {showVault && (hasScreenLock ? (
            <SettingsDisclosure group="lock" title={t(locale, 'vaultTitle')} testId="settings-vault-section"
              status={t(locale, 'settingsConfigured')}>
              {password}
              {onLockVault && (
                <button type="button" className="settings-option-row" data-testid="settings-vault-lock"
                  onClick={onLockVault}>
                  {t(locale, 'vaultLockAction')}
                </button>
              )}
            </SettingsDisclosure>
          ) : password)}
          {mobileSettings ? resetVault : (showData || canResetVault) && (
            <SettingsDisclosure group="storage" title={t(locale, 'settingsStorage')} testId="settings-local-data">
              {storage}
              {resetVault}
            </SettingsDisclosure>
          )}
        </SettingsGroup>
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
        description={t(locale, mobileSettings ? `${confirmBody}Short` : confirmBody)}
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
