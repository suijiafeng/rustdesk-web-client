import type React from 'react';
import { useEffect, useEffectEvent, useState } from 'react';
import { ArrowLeft, Info, Link2, Monitor, Settings } from 'lucide-react';
import type { HomeStyle } from '../../lib/homeStyles';
import { supportsPersistentSession } from '../../lib/gatewayAuth';
import { t } from '../../lib/i18n';
import { hasOpenModalOrListbox, isLocalEditableTarget } from '../../lib/inputScope';
import { useHomeStyle } from '../HomeStyleContext';
import { ConfirmDialog } from '../RestartAction';
import { MacSettingsHeader } from '../home/macos/MacSettingsHeader';
import { WindowsSettingsTitleBar } from '../home/windows/WindowsSettingsTitleBar';
import { AboutSettings, useProbedCodecSupport } from './AboutSettings';
import { DisplaySettings } from './DisplaySettings';
import { GeneralSettings } from './GeneralSettings';
import { LegacySettings } from './LegacySettings';
import { NetworkSettings, useGatewayLoginEditor } from './NetworkSettings';
import type { SettingsHeaderProps, SettingsSection, SettingsViewProps } from './types';

export type { SettingsHeaderProps, SettingsSection } from './types';

type SettingsDestination = SettingsSection | 'back' | 'cancelToken';

function ClassicSettingsSidebarHeader({ locale, disabled, onBack }: SettingsHeaderProps) {
  return (
    <div className="rd-settings-sidebar-header">
      <button
        type="button"
        className="rd-mobile-icon-btn dark rd-settings-back-btn"
        data-testid="mobile-settings-back"
        aria-label={t(locale, 'back')}
        disabled={disabled}
        onClick={onBack}
      >
        <ArrowLeft size={20} />
      </button>
      <h1 className="rd-settings-sidebar-title">{t(locale, 'tabSettings')}</h1>
    </div>
  );
}

const settingsHeaders: Record<HomeStyle, {
  Header: React.ComponentType<SettingsHeaderProps>;
  position: 'top' | 'sidebar';
  autoFocusSection: boolean;
}> = {
  classic: { Header: ClassicSettingsSidebarHeader, position: 'sidebar', autoFocusSection: false },
  windows: { Header: WindowsSettingsTitleBar, position: 'top', autoFocusSection: true },
  macos: { Header: MacSettingsHeader, position: 'sidebar', autoFocusSection: true },
};

export function SettingsView(props: SettingsViewProps) {
  const { locale, section, modalOpen = false, onChangeSection, onOpenServerDialog, onBack } = props;
  const homeStyle = useHomeStyle();
  const { Header, position, autoFocusSection } = settingsHeaders[homeStyle];
  const codecSupport = useProbedCodecSupport();
  const tokenEditor = useGatewayLoginEditor(
    props.locale,
    props.onAuthenticateGateway,
    props.initialAction === 'login',
    supportsPersistentSession(props.gatewayHealth.persistentSessionDays),
  );
  const [importing, setImporting] = useState(false);
  const [pending, setPending] = useState<SettingsDestination | null>(null);

  function navigate(destination: SettingsDestination, discard = false) {
    if (importing || destination === section) return;
    if (tokenEditor.changed && !tokenEditor.saving && !discard) {
      setPending(destination);
      return;
    }
    if (tokenEditor.draft) tokenEditor.close(destination === 'cancelToken');
    if (destination === 'back') onBack();
    else if (destination !== 'cancelToken') onChangeSection(destination);
  }

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.repeat || event.isComposing || event.defaultPrevented) return;
    if (hasOpenModalOrListbox(document)) return;
    if (!tokenEditor.draft && isLocalEditableTarget(document.activeElement, { textOnly: true })) return;
    event.preventDefault();
    navigate(tokenEditor.draft ? 'cancelToken' : 'back');
  });

  useEffect(() => {
    if (modalOpen || pending) return;
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen, pending]);

  const navItems: ReadonlyArray<{
    id: SettingsSection;
    label: string;
    icon: React.ReactNode;
  }> = [
    { id: 'general', label: t(locale, 'settingsGeneral'), icon: <Settings size={17} className="shrink-0" /> },
    { id: 'network', label: t(locale, 'settingsNetwork'), icon: <Link2 size={17} className="shrink-0" /> },
    { id: 'display', label: t(locale, 'settingsDisplay'), icon: <Monitor size={17} className="shrink-0" /> },
    { id: 'about', label: t(locale, 'settingsAbout'), icon: <Info size={17} className="shrink-0" /> },
  ];

  const activeNav = navItems.find((item) => item.id === section) ?? navItems[0];
  const header = <Header locale={locale} disabled={importing} onBack={() => navigate('back')} />;

  return (
    <div
      className="rd-mobile-shell rd-settings-desktop"
      inert={importing}
      aria-busy={importing}
      data-testid="connection-panel"
      data-input-scope="local"
      data-input-dialog
      onPointerDown={(e) => e.stopPropagation()}
    >
      {position === 'top' && header}
      <aside className="rd-settings-sidebar" data-testid="settings-sidebar">
        {position === 'sidebar' && header}

        <nav aria-label={t(locale, 'tabSettings')}>
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              autoFocus={autoFocusSection && section === item.id}
              data-testid={`settings-tab-${item.id}`}
              aria-current={section === item.id ? 'page' : undefined}
              className={`rd-sidebar-item${section === item.id ? ' active' : ''}`}
              onClick={() => navigate(item.id)}
            >
              {item.icon}
              <span className="truncate">{item.label}</span>
            </button>
          ))}
        </nav>
      </aside>

      <main className="rd-settings-main" key={section}>
        <div className="rd-settings-content-inner">
          <h2 className="rd-settings-section-heading">{activeNav.label}</h2>

          <LegacySettings
            initialAction={props.initialAction}
            locale={locale}
            section={section}
            migration={tokenEditor.draft ? undefined : props.migration}
            busy={importing}
            setBusy={setImporting}
            vaultStatus={props.vaultStatus}
            authRequired={props.authRequired}
            gatewayAuthenticated={props.gatewayAuthenticated}
            persistentSessionDays={props.gatewayHealth.persistentSessionDays}
            onOpenVaultModal={props.onOpenVaultModal}
          />
          {section === 'general' && (
            <GeneralSettings
              locale={props.locale}
              localePreference={props.localePreference}
              theme={props.theme}
              homeStyle={props.homeStyle}
              displayPrefs={props.displayPrefs}
              touchMode={props.touchMode}
              isTouchLayout={props.isTouchLayout}
              savedPasswordCount={props.savedPasswordCount}
              vaultStatus={props.vaultStatus}
              vaultAutoLockMinutes={props.vaultAutoLockMinutes}
              onChangeVaultAutoLock={props.onChangeVaultAutoLock}
              onOpenVaultModal={props.onOpenVaultModal}
              onLockVault={props.onLockVault}
              onResetVault={props.onResetVault}
              onChangeTheme={props.onChangeTheme}
              onChangeHomeStyle={props.onChangeHomeStyle}
              onChangeLocale={props.onChangeLocale}
              onUpdateDisplayPrefs={props.onUpdateDisplayPrefs}
              onToggleTouchMode={props.onToggleTouchMode}
              onClearAllSavedPasswords={props.onClearAllSavedPasswords}
              onResetDefaults={props.onResetDefaults}
            />
          )}

          {section === 'network' && (
            <NetworkSettings
              locale={props.locale}
              idServer={props.idServer}
              relayServer={props.relayServer}
              serverKey={props.serverKey}
              forceRelay={props.forceRelay}
              directIpEnabled={props.directIpEnabled}
              webRtcMode={props.webRtcMode}
              directWssUrl={props.directWssUrl}
              gatewayHealth={props.gatewayHealth}
              authRequired={props.authRequired}
              gatewayAuthenticated={props.gatewayAuthenticated}
              hasSavedToken={Boolean(props.migration?.hasGatewayToken)}
              onLogoutGateway={props.onLogoutGateway}
              tokenEditor={tokenEditor}
              onCancelToken={() => navigate('cancelToken')}
              onOpenServerDialog={onOpenServerDialog}
              onToggleDirectIp={props.onToggleDirectIp}
              onChangeWebRtcMode={props.onChangeWebRtcMode}
            />
          )}

          {section === 'display' && (
            <DisplaySettings
              locale={props.locale}
              homeStyle={homeStyle}
              windowsWallpaper={props.windowsWallpaper}
              onChangeWindowsWallpaper={props.onChangeWindowsWallpaper}
              displayPrefs={props.displayPrefs}
              codecSupport={codecSupport}
              onUpdateDisplayPrefs={props.onUpdateDisplayPrefs}
            />
          )}

          {section === 'about' && (
            <AboutSettings locale={props.locale} codecSupport={codecSupport} canApplyUpdate={props.canApplyUpdate} />
          )}
        </div>
      </main>
      {pending && (
        <ConfirmDialog
          open
          locale={locale}
          title={t(locale, 'discardTokenChangesTitle')}
          description={t(locale, 'discardTokenChangesHint')}
          confirmLabel={t(locale, 'discardChanges')}
          returnLabel={t(locale, 'continueEditing')}
          onConfirm={() => navigate(pending, true)}
          onClose={() => {
            setPending(null);
            requestAnimationFrame(() => tokenEditor.input.current?.focus());
          }}
        />
      )}
    </div>
  );
}

