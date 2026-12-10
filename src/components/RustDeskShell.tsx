import type { ErrorPayload } from '../../shared/errors';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import {
  Clock,
  LayoutGrid,
  List,
  Settings,
  Star,
  X,
} from 'lucide-react';
import type { AutoReconnectState } from '../hooks/useAutoReconnect';
import type { GatewayHealth } from '../hooks/useGatewayHealth';
import type { HomeStyle } from '../hooks/usePreferences';
import type { OpenFileConnection } from '../lib/fileTransferSession';
import { openFileSocket } from '../lib/openFileConnection';
import type { PeerMessage } from '../lib/protocol';
import type { SavedDevice } from '../lib/devices';
import type { DisplayPrefs } from '../lib/displayPrefs';
import type { SessionWarning } from '../lib/errors';
import { t, type Locale, type LocalePreference } from '../lib/i18n';
import type { SavedPasswordMap } from '../lib/passwords';
import type { ThemePreference } from '../lib/theme';
import type { ConnectionField, ConnectionMode, ConnectionPhase, ConnectRequest } from '../types';
import { ConnectForm, ConnectPasswordPrompt, useConnectForm } from './ConnectForm';
import { DesktopHomeLayout } from './DesktopHomeLayout';
import { WindowsHomeContext, useWindowsHome } from './WindowsHomeContext';
import { PeerList } from './PeerList';
import { countStoredDevicePasswords } from '../lib/passwords';
import type { SettingsSection } from './settings/SettingsView';

const SettingsView = lazy(() =>
  import('./settings/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const IdServerModal = lazy(() =>
  import('./settings/IdServerModal').then((m) => ({ default: m.IdServerModal }))
);
const SessionFiles = lazy(() => import('./SessionFiles'));

export type { ConnectionField, ConnectionMode, ConnectionPhase, ConnectRequest } from '../types';

type ListTab = 'recent' | 'favorites';

interface RustDeskShellProps {
  locale: Locale;
  localePreference: LocalePreference;
  isDesktop: boolean;
  theme: ThemePreference;
  homeStyle: HomeStyle;
  displayPrefs: DisplayPrefs;
  onChangeLocale: (next: LocalePreference) => void;
  onChangeTheme: (next: ThemePreference) => void;
  onChangeHomeStyle: (next: HomeStyle) => void;
  onUpdateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
  mode: ConnectionMode;
  directIpEnabled: boolean;
  webRtcOptIn: boolean;
  gatewayHealth: GatewayHealth;
  phase: ConnectionPhase;
  host: string;
  port: string;
  password: string;
  peerId: string;
  idServer: string;
  relayServer: string;
  serverKey: string;
  forceRelay: boolean;
  gatewayToken: string;
  savedGatewayToken: string;
  gatewayTokenNeedsInput: boolean;
  gatewayTokenReadFailed: boolean;
  onSaveGatewayToken: (value: string) => Promise<boolean>;
  detail: string;
  connectionError?: ErrorPayload;
  sessionWarning: SessionWarning | null;
  autoReconnect?: AutoReconnectState | null;
  onCancelAutoReconnect?: () => void;
  touchMode: boolean;
  isTouchLayout: boolean;
  devices: SavedDevice[];
  savedPasswords: SavedPasswordMap;
  onChangeMode: (mode: ConnectionMode) => void;
  onToggleDirectIp: () => void;
  onChangeWebRtcOptIn: (checked: boolean) => void;
  onChangeField: (field: ConnectionField, value: string) => void;
  onChangeForceRelay: (checked: boolean) => void;
  onClearSavedPassword: (deviceKey: string) => void;
  onClearAllSavedPasswords?: () => void;
  onResetDefaults?: () => void;
  onSelectDevice: (device: SavedDevice) => void;
  onToggleFavorite: (key: string) => void;
  onRenameDevice?: (key: string, alias: string) => void;
  onRemoveDevice: (key: string) => void;
  onToggleTouchMode: () => void;
  onConnect: (req?: ConnectRequest) => void;
  onFileAuthenticated?: (target: ConnectRequest, peer: PeerMessage) => void;
  onGatewayTokenRejected?: () => void;
  onDisconnect: () => void;
  onDismissError: () => void;
  onClose: () => void;
}

export function RustDeskShell(props: RustDeskShellProps) {
  return (
    <WindowsHomeContext.Provider value={props.homeStyle === 'windows' && props.phase !== 'live'}>
      <ShellContent {...props} />
    </WindowsHomeContext.Provider>
  );
}

function ShellContent({
  locale,
  localePreference,
  isDesktop,
  theme,
  homeStyle,
  displayPrefs,
  onChangeLocale,
  onChangeTheme,
  onChangeHomeStyle,
  onUpdateDisplayPrefs,
  mode,
  directIpEnabled,
  webRtcOptIn,
  gatewayHealth,
  phase,
  host,
  port,
  password,
  peerId,
  idServer,
  relayServer,
  serverKey,
  forceRelay,
  gatewayToken,
  savedGatewayToken,
  gatewayTokenNeedsInput,
  gatewayTokenReadFailed,
  onSaveGatewayToken,
  detail,
  connectionError,
  sessionWarning,
  autoReconnect,
  onCancelAutoReconnect,
  touchMode,
  isTouchLayout,
  devices,
  savedPasswords,
  onChangeMode,
  onToggleDirectIp,
  onChangeWebRtcOptIn,
  onChangeField,
  onChangeForceRelay,
  onClearSavedPassword,
  onClearAllSavedPasswords,
  onResetDefaults,
  onSelectDevice,
  onToggleFavorite,
  onRenameDevice,
  onRemoveDevice,
  onToggleTouchMode,
  onConnect,
  onFileAuthenticated,
  onGatewayTokenRejected,
  onDisconnect,
  onDismissError,
  onClose,
}: RustDeskShellProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general');
  const [serverDialogOpen, setServerDialogOpen] = useState(false);
  const [connectAfterServerSetup, setConnectAfterServerSetup] = useState(false);
  const [fileSession, setFileSession] = useState<OpenFileConnection | null>(null);

  const [listTab, setListTab] = useState<ListTab>('recent');
  const [viewLayout, setViewLayout] = useState<'grid' | 'list'>(() => {
    try {
      const saved = window.localStorage.getItem('rd_web_home_layout');
      if (saved === 'grid' || saved === 'list') return saved;
    } catch {
      // Ignore storage access errors
    }
    return isDesktop ? 'grid' : 'list';
  });
  const isLive = phase === 'live';
  const windowsHome = useWindowsHome();
  const activeHomeStyle = windowsHome ? 'windows' : 'classic';
  const settingsButton = useRef<HTMLButtonElement>(null);
  const effectiveLayout = isDesktop ? viewLayout : 'list';

  const filteredDevices = useMemo(
    () => (listTab === 'favorites' ? devices.filter((d) => d.favorite) : devices),
    [devices, listTab],
  );

  const openNetworkServerSetup = (continueConnection = false) => {
    setConnectAfterServerSetup(continueConnection);
    setServerDialogOpen(true);
  };

  const connectForm = useConnectForm({
    inlineLogin: windowsHome,
    locale,
    mode,
    directIpEnabled,
    phase,
    host,
    port,
    password,
    peerId,
    idServer,
    relayServer,
    serverKey,
    forceRelay,
    gatewayToken,
    gatewayTokenNeedsInput,
    detail,
    connectionError,
    sessionWarning,
    autoReconnect,
    onCancelAutoReconnect,
    devices,
    savedPasswords,
    onChangeMode,
    onChangeField,
    onClearSavedPassword,
    onSelectDevice,
    onConnect: req => {
      if (!req?.fileTransfer) { onConnect(req); return; }
      if (autoReconnect) onCancelAutoReconnect?.();
      const target = { ...req, gatewayToken: req.gatewayToken ?? gatewayToken };
      const tryWebRtc = webRtcOptIn && gatewayHealth.status === 'enabled';
      setFileSession(() => () => ({
        ...openFileSocket(target, tryWebRtc),
        onAuthenticated: (peer: PeerMessage) => onFileAuthenticated?.(req, peer),
        onCredentialError: (error: ErrorPayload) => {
          setFileSession(null);
          if (error.code === 'GATEWAY_TOKEN_INVALID') onGatewayTokenRejected?.();
          connectForm.retryFileCredentials(error);
        },
      }));
    },
    onDisconnect,
    onDismissError,
    openNetworkServerSetup,
  });

  const closeServerDialog = () => {
    setServerDialogOpen(false);
    setConnectAfterServerSetup(false);
    connectForm.cancelServerSetup();
  };

  useEffect(() => {
    if (settingsOpen || serverDialogOpen || fileSession) return;
    const onShortcut = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inInput = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable));
      const isFocusShortcut = ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') ||
        (!inInput && !event.ctrlKey && !event.metaKey && !event.altKey && event.key === '/');
      if (!isFocusShortcut) return;
      const input = document.querySelector<HTMLInputElement>('[data-testid="connection-panel"] [data-testid="peer-id"], [data-testid="connection-panel"] [data-testid="host"]');
      if (!input) return;
      event.preventDefault();
      input.focus();
      input.select();
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [settingsOpen, serverDialogOpen, fileSession]);
  const serverDialog = serverDialogOpen && (
    <Suspense fallback={null}>
      <IdServerModal
        locale={locale}
        idServer={idServer}
        relayServer={relayServer}
        serverKey={serverKey}
        forceRelay={forceRelay}
        connectionSetup={connectAfterServerSetup}
        onChangeField={onChangeField}
        onChangeForceRelay={onChangeForceRelay}
        onClose={closeServerDialog}
        onSave={settings => {
          setServerDialogOpen(false);
          setConnectAfterServerSetup(false);
          if (connectAfterServerSetup) connectForm.continueAfterServerSetup(settings);
        }}
      />
    </Suspense>
  );

  if (settingsOpen) {
    return (
      <div className={windowsHome ? "rd-windows-workspace" : "contents"} data-home-style={activeHomeStyle}>
      <Suspense fallback={<div className="rd-mobile-shell rd-settings-desktop" aria-hidden="true" />}>
        <SettingsView
          locale={locale}
          localePreference={localePreference}
          theme={theme}
          homeStyle={homeStyle}
          displayPrefs={displayPrefs}
          section={settingsSection}
          directIpEnabled={directIpEnabled}
          webRtcOptIn={webRtcOptIn}
          gatewayHealth={gatewayHealth}
          idServer={idServer}
          relayServer={relayServer}
          serverKey={serverKey}
          forceRelay={forceRelay}
          gatewayToken={savedGatewayToken}
          gatewayTokenReadFailed={gatewayTokenReadFailed}
          prioritizeGatewayToken={gatewayTokenNeedsInput || Boolean(gatewayToken || savedGatewayToken) || gatewayTokenReadFailed}
          onSaveGatewayToken={onSaveGatewayToken}
          touchMode={touchMode}
          isTouchLayout={isTouchLayout}
          savedPasswordCount={Math.max(Object.keys(savedPasswords).length, countStoredDevicePasswords())}
          modalOpen={serverDialogOpen}
          onChangeSection={setSettingsSection}
          onChangeLocale={onChangeLocale}
          onChangeTheme={onChangeTheme}
          onChangeHomeStyle={onChangeHomeStyle}
          onUpdateDisplayPrefs={onUpdateDisplayPrefs}
          onToggleDirectIp={onToggleDirectIp}
          onChangeWebRtcOptIn={onChangeWebRtcOptIn}
          onToggleTouchMode={onToggleTouchMode}
          onOpenServerDialog={() => openNetworkServerSetup()}
          onClearAllSavedPasswords={onClearAllSavedPasswords}
          onResetDefaults={onResetDefaults}
          onBack={() => {
            closeServerDialog();
            setSettingsOpen(false);
            requestAnimationFrame(() => settingsButton.current?.focus({ preventScroll: true }));
          }}
        />
      </Suspense>
      {serverDialog}
      </div>
    );
  }

  const homeContent = (
    <main className="rd-mobile-scroll rd-mobile-home-body">
        <ConnectForm model={connectForm} desktopHome={windowsHome} />
        {!windowsHome && <div className="rd-home-content">
          {/* Sub-Tab Bar */}
          <div className="rd-subtab-bar" data-testid="home-subtab-bar">
            <div className="flex items-center gap-1" role="tablist" aria-label={t(locale, 'recentSessions')}>
              <button
                type="button"
                role="tab"
                aria-selected={listTab === 'recent'}
                aria-label={t(locale, 'recentSessions')}
                data-testid="mobile-subtab-recent"
                className={`rd-subtab-btn${listTab === 'recent' ? ' active' : ''}`}
                onClick={() => setListTab('recent')}
              >
                <Clock size={17} />
                <span>{t(locale, 'recentSessions')}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={listTab === 'favorites'}
                aria-label={t(locale, 'tabFavorites')}
                data-testid="mobile-subtab-favorites"
                className={`rd-subtab-btn${listTab === 'favorites' ? ' active' : ''}`}
                onClick={() => setListTab('favorites')}
              >
                <Star size={17} />
                <span>{t(locale, 'tabFavorites')}</span>
              </button>
            </div>

            {isDesktop && (
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  className="rd-subtab-btn"
                  data-testid="toggle-device-layout"
                  aria-label={
                    viewLayout === 'grid' ? t(locale, 'listViewAria') : t(locale, 'gridViewAria')
                  }
                  onClick={() =>
                    setViewLayout((prev) => {
                      const next = prev === 'grid' ? 'list' : 'grid';
                      try {
                        window.localStorage.setItem('rd_web_home_layout', next);
                      } catch {
                        // Ignore storage quota errors
                      }
                      return next;
                    })
                  }
                >
                  {viewLayout === 'grid' ? <LayoutGrid size={18} /> : <List size={18} />}
                </button>
              </div>
            )}
          </div>

          {/* Peer Cards Grid / List */}
          <section className="flex-1 flex flex-col px-4 md:px-0 pt-2.5 pb-4">
            <PeerList
              locale={locale}
              devices={filteredDevices}
              savedPasswords={savedPasswords}
              listTab={listTab}
              searchQuery=""
              layout={effectiveLayout}
              onSelect={connectForm.handleDeviceRowTap}
              onFileTransfer={!isLive && phase !== 'connecting' ? connectForm.handleDeviceFileTransfer : undefined}
              onToggleFavorite={onToggleFavorite}
              onRename={onRenameDevice}
              onClearSavedPassword={onClearSavedPassword}
              onRemove={onRemoveDevice}
            />
          </section>
        </div>}
    </main>
  );

  return (
    <div
      className={`rd-mobile-shell${windowsHome ? ' rd-desktop-home' : ''}`}
      data-home-style={activeHomeStyle}
      data-testid="connection-panel"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {windowsHome ? (
        <DesktopHomeLayout
          settingsButton={settingsButton}
          locale={locale}
          canSleep={phase === 'idle' && !autoReconnect && !serverDialogOpen && !fileSession && !connectForm.passwordPromptOpen}
          onFocusConnection={() => {
            const input = connectForm.activeMode === 'id' ? connectForm.peerInputRef : connectForm.hostInputRef;
            input.current?.focus();
          }}
          onOpenSettings={() => setSettingsOpen(true)}
        >
          {homeContent}
        </DesktopHomeLayout>
      ) : (
        <>
          <header className="rd-mobile-topbar" data-testid="main-topbar">
            <div className="w-16 flex items-center justify-start">
              {isLive && (
                <button
                  type="button"
                  className="rd-mobile-icon-btn"
                  aria-label={t(locale, 'close')}
                  onClick={onClose}
                >
                  <X size={20} />
                </button>
              )}
            </div>

            <h1 className="text-[18px] font-semibold text-[var(--rd-topbar-ink)] m-0 tracking-[0.01em] truncate">
              {t(locale, 'appShortTitle')}
            </h1>

            <div className="w-16 flex items-center justify-end gap-0.5">
              <button
                type="button"
                className="rd-mobile-icon-btn"
                data-testid="mobile-open-settings"
                ref={settingsButton}
                aria-label={t(locale, 'openSettings')}
                onClick={() => setSettingsOpen(true)}
              >
                <Settings size={20} />
              </button>
            </div>
          </header>
          {homeContent}
        </>
      )}

      <ConnectPasswordPrompt model={connectForm} desktopHome={windowsHome} />
      {fileSession && <Suspense fallback={null}>
        <SessionFiles locale={locale} open={fileSession} onClose={() => setFileSession(null)} />
      </Suspense>}
      {serverDialog}
    </div>
  );
}
