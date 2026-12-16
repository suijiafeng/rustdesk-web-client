import type React from 'react';
import { useEffect, useState } from 'react';
import { ArrowLeft, Info, Link2, Monitor, Settings, X } from 'lucide-react';
import { t } from '../../lib/i18n';
import { ConfirmDialog } from '../RestartAction';
import { useWindowsHome } from '../WindowsHomeContext';
import { AboutSettings, useProbedCodecSupport } from './AboutSettings';
import { DisplaySettings } from './DisplaySettings';
import { GeneralSettings } from './GeneralSettings';
import { LegacySettings } from './LegacySettings';
import { NetworkSettings, useGatewayLoginEditor } from './NetworkSettings';
import type { SettingsSection, SettingsViewProps } from './types';

export type { SettingsSection } from './types';

type SettingsDestination = SettingsSection | 'back' | 'cancelToken';

export function SettingsView(props: SettingsViewProps) {
  const { locale, section, modalOpen = false, onChangeSection, onOpenServerDialog, onBack } = props;
  const windowsHome = useWindowsHome();
  const codecSupport = useProbedCodecSupport();
  const tokenEditor = useGatewayLoginEditor(props.locale, props.onAuthenticateGateway);
  const [importing, setImporting] = useState(false);
  const [pending, setPending] = useState<SettingsDestination | null>(null);

  function navigate(destination: SettingsDestination, discard = false) {
    if (importing || tokenEditor.saving || destination === section) return;
    if (tokenEditor.changed && !discard) {
      setPending(destination);
      return;
    }
    if (tokenEditor.draft) tokenEditor.close(destination === 'cancelToken');
    if (destination === 'back') onBack();
    else if (destination !== 'cancelToken') onChangeSection(destination);
  }

  useEffect(() => {
    if (modalOpen || pending) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.isComposing || event.defaultPrevented) return;
      if (document.querySelector('dialog[open], [role="listbox"]')) return;
      const active = document.activeElement;
      if (!tokenEditor.draft && active?.matches('textarea, select, input:not([type=checkbox], [type=radio], [type=range])')) return;
      event.preventDefault();
      navigate(tokenEditor.draft ? 'cancelToken' : 'back');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen, pending, navigate, tokenEditor.draft]);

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

  return (
    <div
      className="rd-mobile-shell rd-settings-desktop"
      inert={importing}
      aria-busy={importing}
      data-testid="connection-panel"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {windowsHome && (
        <header className="rd-windows-titlebar">
          <Settings size={16} aria-hidden="true" />
          <h1>{t(locale, 'tabSettings')}</h1>
          <button type="button" data-testid="mobile-settings-back" aria-label={t(locale, 'close')}
            title={t(locale, 'close')} disabled={tokenEditor.saving} onClick={() => navigate('back')}>
            <X size={18} aria-hidden="true" />
          </button>
        </header>
      )}
      <aside className="rd-settings-sidebar" data-testid="settings-sidebar">
        {!windowsHome && <div className="rd-settings-sidebar-header">
          <button
            type="button"
            className="rd-mobile-icon-btn dark rd-settings-back-btn"
            data-testid="mobile-settings-back"
            aria-label={t(locale, 'back')}
            disabled={tokenEditor.saving}
            onClick={() => navigate('back')}
          >
            <ArrowLeft size={20} />
          </button>
          <h1 className="rd-settings-sidebar-title">{t(locale, 'tabSettings')}</h1>
        </div>}

        <nav className="flex flex-col py-2" aria-label={t(locale, 'tabSettings')}>
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              autoFocus={windowsHome && section === item.id}
              data-testid={`settings-tab-${item.id}`}
              aria-current={section === item.id ? 'page' : undefined}
              className={`rd-sidebar-item${section === item.id ? ' active' : ''}`}
              disabled={tokenEditor.saving}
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
            locale={locale}
            section={section}
            migration={tokenEditor.draft ? undefined : props.migration}
            busy={importing}
            setBusy={setImporting}
            vaultStatus={props.vaultStatus}
            authRequired={props.authRequired}
            gatewayAuthenticated={props.gatewayAuthenticated}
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
              webRtcOptIn={props.webRtcOptIn}
              directWssUrl={props.directWssUrl}
              gatewayHealth={props.gatewayHealth}
              authRequired={props.authRequired}
              gatewayAuthenticated={props.gatewayAuthenticated}
              onLogoutGateway={props.onLogoutGateway}
              tokenEditor={tokenEditor}
              onCancelToken={() => navigate('cancelToken')}
              onOpenServerDialog={onOpenServerDialog}
              onToggleDirectIp={props.onToggleDirectIp}
              onChangeWebRtcOptIn={props.onChangeWebRtcOptIn}
            />
          )}

          {section === 'display' && (
            <DisplaySettings
              locale={props.locale}
              displayPrefs={props.displayPrefs}
              codecSupport={codecSupport}
              onUpdateDisplayPrefs={props.onUpdateDisplayPrefs}
            />
          )}

          {section === 'about' && (
            <AboutSettings locale={props.locale} codecSupport={codecSupport} />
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

