import type React from 'react';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ArrowLeft, Info, Link2, Monitor, SlidersHorizontal } from 'lucide-react';
import type { HomeStyle } from '../../lib/homeStyles';
import { t } from '../../lib/i18n';
import { hasOpenModalOrListbox, isLocalEditableTarget } from '../../lib/inputScope';
import { useHomeStyle } from '../HomeStyleContext';
import { MacSettingsHeader } from '../home/macos/MacSettingsHeader';
import { WindowsSettingsTitleBar } from '../home/windows/WindowsSettingsTitleBar';
import { AboutSettings, useProbedCodecSupport } from './AboutSettings';
import { DisplaySettings } from './DisplaySettings';
import { GeneralSettings } from './GeneralSettings';
import { SettingsGroups, type SettingsGroupId } from './SettingsDisclosure';
import { LegacySettings } from './LegacySettings';
import { GatewayDialog } from './GatewayDialog';
import { NetworkSettings } from './NetworkSettings';
import type { SettingsHeaderProps, SettingsSection, SettingsViewProps } from './types';

export type { SettingsHeaderProps, SettingsSection } from './types';

function SettingsBackHeader({ locale, disabled, onBack, mobile }: SettingsHeaderProps & { mobile?: boolean }) {
  return (
    <header className={mobile ? 'rd-mobile-topbar' : 'rd-settings-sidebar-header'}>
      <button
        type="button"
        className={mobile ? 'rd-mobile-icon-btn' : 'rd-mobile-icon-btn dark'}
        data-testid="mobile-settings-back"
        aria-label={t(locale, 'back')}
        disabled={disabled}
        onClick={onBack}
      >
        <ArrowLeft size={20} aria-hidden="true" />
      </button>
      <h1 className="rd-settings-sidebar-title">{t(locale, 'tabSettings')}</h1>
    </header>
  );
}

const settingsHeaders: Record<HomeStyle, {
  Header: React.ComponentType<SettingsHeaderProps>;
  position: 'top' | 'sidebar';
}> = {
  classic: { Header: SettingsBackHeader, position: 'sidebar' },
  windows: { Header: WindowsSettingsTitleBar, position: 'top' },
  macos: { Header: MacSettingsHeader, position: 'sidebar' },
};

export function SettingsView(props: SettingsViewProps) {
  const { locale, section, modalOpen = false, onChangeSection, onOpenServerDialog, onBack } = props;
  const homeStyle = useHomeStyle();
  const { Header, position } = settingsHeaders[homeStyle];
  const codecSupport = useProbedCodecSupport();
  const [gatewayAction, setGatewayAction] = useState<'login' | 'logout' | null>(
    props.initialAction === 'login' ? 'login' : null,
  );
  const [importing, setImporting] = useState(false);

  const gatewayButton = useRef<HTMLButtonElement>(null);
  const pane = useRef<HTMLElement>(null);
  const positions = useRef<Partial<Record<SettingsSection, number>>>({});
  const [expanded, setExpanded] = useState<Partial<Record<SettingsSection, SettingsGroupId>>>({});
  if (expanded.general === 'style' && !props.desktopWallpaper) {
    setExpanded(prev => ({ ...prev, general: undefined }));
  }

  function toggleGroup(group: SettingsGroupId) {
    const closing = expanded[section] === group;
    const details = pane.current?.querySelector<HTMLDetailsElement>(`details[data-group="${group}"]`);
    const summary = details?.querySelector('summary');
    if (closing) summary?.focus({ preventScroll: true });
    setExpanded(prev => ({ ...prev, [section]: closing ? undefined : group }));
    requestAnimationFrame(() => {
      if (!details?.isConnected) return;
      const fits = details.offsetHeight + 32 <= (pane.current?.clientHeight ?? 0);
      (fits ? details : summary)?.scrollIntoView({ block: 'nearest' });
    });
  }

  function navigate(destination: SettingsSection | 'back') {
    if (importing || gatewayAction) return;
    if (destination === section) {
      pane.current?.scrollTo(0, 0);
      return;
    }
    if (destination === 'back') {
      onBack();
      return;
    }
    positions.current[section] = pane.current?.scrollTop;
    onChangeSection(destination);
    requestAnimationFrame(() => {
      const main = pane.current;
      if (main?.dataset.section === destination) main.scrollTop = positions.current[destination] ?? 0;
    });
  }

  function handleNavKey(event: React.KeyboardEvent<HTMLElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const items = Array.from(event.currentTarget.querySelectorAll('button'));
    const index = items.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    const next = {
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (index + items.length - 1) % items.length,
      ArrowRight: !props.isDesktop ? (index + 1) % items.length : undefined,
      ArrowLeft: !props.isDesktop ? (index + items.length - 1) % items.length : undefined,
      Home: 0,
      End: items.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    items[next].focus();
    items[next].click();
  }

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.repeat || event.isComposing || event.defaultPrevented) return;
    if (hasOpenModalOrListbox(document)) return;
    if (isLocalEditableTarget(document.activeElement, { textOnly: true })) return;
    event.preventDefault();
    const group = expanded[section];
    if (group) {
      const openDetails = pane.current?.querySelector<HTMLDetailsElement>(`details[data-group="${group}"][open]`);
      if (openDetails) toggleGroup(group);
      else {
        setExpanded(prev => ({ ...prev, [section]: undefined }));
        navigate('back');
      }
    } else navigate('back');
  });

  useEffect(() => {
    if (modalOpen || gatewayAction) return;
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen, gatewayAction]);

  const navItems: ReadonlyArray<{
    id: SettingsSection;
    label: string;
    icon: React.ReactNode;
  }> = [
    { id: 'general', label: t(locale, 'settingsGeneral'), icon: <SlidersHorizontal size={17} className="shrink-0" /> },
    { id: 'network', label: t(locale, 'settingsNetwork'), icon: <Link2 size={17} className="shrink-0" /> },
    { id: 'display', label: t(locale, 'settingsDisplay'), icon: <Monitor size={17} className="shrink-0" /> },
    { id: 'about', label: t(locale, 'settingsAbout'), icon: <Info size={17} className="shrink-0" /> },
  ];

  const activeNav = navItems.find((item) => item.id === section) ?? navItems[0];
  const headerProps = { locale, disabled: importing, onBack: () => navigate('back') };
  const header = props.isDesktop ? <Header {...headerProps} /> : <SettingsBackHeader {...headerProps} mobile />;

  const panel = (
    <div
      className="rd-mobile-shell rd-settings-desktop"
      inert={importing || Boolean(gatewayAction)}
      aria-busy={importing}
      data-testid="connection-panel"
      data-input-scope="local"
      data-input-dialog
      onPointerDown={(e) => e.stopPropagation()}
    >
      {position === 'top' && header}
      <aside className="rd-settings-sidebar" data-testid="settings-sidebar">
        {position === 'sidebar' && header}

        <nav onKeyDown={handleNavKey} aria-label={t(locale, 'tabSettings')}>
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              autoFocus={props.isDesktop && section === item.id}
              data-testid={`settings-tab-${item.id}`}
              aria-current={section === item.id ? 'page' : undefined}
              className={`rd-sidebar-item${section === item.id ? ' active' : ''}`}
              onClick={() => navigate(item.id)}
            >
              {props.isDesktop && item.icon}
              <span className="truncate">{item.label}</span>
            </button>
          ))}
        </nav>
      </aside>

      <main className="rd-settings-main" ref={pane} key={section} data-section={section} data-grouped>
        <div className="rd-settings-content-inner">
          <h2 className={props.isDesktop ? 'rd-settings-section-heading' : 'sr-only'}>{activeNav.label}</h2>
          <SettingsGroups.Provider value={{ expanded: expanded[section], toggle: toggleGroup }}>
            <LegacySettings
              initialAction={props.initialAction}
              locale={locale}
              section={section}
              migration={props.migration}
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
                onChangeHomeStyle={props.onChangeHomeStyle}
                desktopWallpaper={props.desktopWallpaper}
                onChangeDesktopWallpaper={props.onChangeDesktopWallpaper}
                displayPrefs={props.displayPrefs}
                savedPasswordCount={props.savedPasswordCount}
                vaultStatus={props.vaultStatus}
                vaultAutoLockMinutes={props.vaultAutoLockMinutes}
                onChangeVaultAutoLock={props.onChangeVaultAutoLock}
                onOpenVaultModal={props.onOpenVaultModal}
                onLockVault={props.onLockVault}
                onResetVault={props.onResetVault ? () => {
                  if (expanded.general) setExpanded(prev => ({ ...prev, general: undefined }));
                  props.onResetVault?.();
                } : undefined}
                onChangeTheme={props.onChangeTheme}
                onChangeLocale={props.onChangeLocale}
                onUpdateDisplayPrefs={props.onUpdateDisplayPrefs}
                onClearAllSavedPasswords={props.onClearAllSavedPasswords}
                onResetDefaults={props.onResetDefaults}
              />
            )}

            {section === 'network' && (
              <NetworkSettings
                locale={props.locale}
                idServer={props.idServer}
                hasServerSettings={props.hasServerSettings}
                forceRelay={props.forceRelay}
                directIpEnabled={props.directIpEnabled}
                webRtcMode={props.webRtcMode}
                directWssUrl={props.directWssUrl}
                gatewayHealth={props.gatewayHealth}
                authRequired={props.authRequired}
                gatewayAuthenticated={props.gatewayAuthenticated}
                gatewayButton={gatewayButton}
                onOpenGatewayDialog={setGatewayAction}
                onOpenServerDialog={onOpenServerDialog}
                onToggleDirectIp={props.onToggleDirectIp}
                onChangeWebRtcMode={props.onChangeWebRtcMode}
              />
            )}

            {section === 'display' && (
              <DisplaySettings
                locale={props.locale}
                displayPrefs={props.displayPrefs}
                codecSupport={codecSupport}
                isTouchLayout={props.isTouchLayout}
                onUpdateDisplayPrefs={props.onUpdateDisplayPrefs}
              />
            )}

            {section === 'about' && (
              <AboutSettings locale={props.locale} codecSupport={codecSupport} />
            )}
          </SettingsGroups.Provider>
        </div>
      </main>
    </div>
  );

  return (
    <>
      {panel}
      {gatewayAction && (
        <GatewayDialog
          locale={locale}
          isTouchLayout={props.isTouchLayout}
          action={gatewayAction}
          persistentSessionDays={props.gatewayHealth.persistentSessionDays}
          hasSavedToken={Boolean(props.migration?.hasGatewayToken)}
          onAuthenticateGateway={props.onAuthenticateGateway}
          onLogoutGateway={props.onLogoutGateway}
          onClose={() => {
            setGatewayAction(null);
            requestAnimationFrame(() => gatewayButton.current?.focus({ preventScroll: true }));
          }}
        />
      )}
    </>
  );
}
