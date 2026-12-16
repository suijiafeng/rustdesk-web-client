import type { LegacyMigration } from '../hooks/useSavedDevices';
import type { ErrorPayload } from '../../shared/errors';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { AutoReconnectState } from '../hooks/useAutoReconnect';
import { wssForServer, type WssProfiles } from '../lib/directWss/profiles';
import type { GatewayHealth } from '../hooks/useGatewayHealth';
import type { HomeStyle } from '../hooks/usePreferences';
import type { OpenFileConnection } from '../lib/fileTransferSession';
import { openFileSocket } from '../lib/openFileConnection';
import type { PeerMessage } from '../lib/protocol';
import { formatPrimaryId, type ConnectionTarget, type SavedDevice } from '../lib/devices';
import type { DisplayPrefs } from '../lib/displayPrefs';
import type { SessionWarning } from '../lib/errors';
import type { GatewayLoginResult } from '../lib/gatewayAuth';
import { t, type Locale, type LocalePreference } from '../lib/i18n';
import type { SavedPasswordKeys, SavedPasswordMap } from '../lib/passwords';
import type { ThemePreference } from '../lib/theme';
import type { VaultAutoLockMinutes, VaultStatus } from '../lib/vault';
import type { ConnectionField, ConnectionMode, ConnectionPhase, ConnectRequest, ServerSettings } from '../types';
import { ConnectPasswordPrompt, useConnectForm } from './ConnectForm';
import { ServerChoiceDialog } from './PeerDialogs';
import { ClassicHomeView } from './home/classic/ClassicHomeView';
import type { HomeScreenSaver } from './home/windows/DesktopHomeLayout';
import { WindowsHomeContext, useWindowsHome } from './WindowsHomeContext';
import type { SettingsSection } from './settings/SettingsView';
import { VaultModal, type VaultModalMode } from './VaultModal';

const WindowsHomeView = lazy(() =>
  import('./home/windows/WindowsHomeView').then((m) => ({ default: m.WindowsHomeView }))
);

const SettingsView = lazy(() =>
  import('./settings/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const IdServerModal = lazy(() =>
  import('./settings/IdServerModal').then((m) => ({ default: m.IdServerModal }))
);
const SessionFiles = lazy(() => import('./SessionFiles'));

export type { ConnectionField, ConnectionMode, ConnectionPhase, ConnectRequest } from '../types';

interface RustDeskShellProps {
  locale: Locale;
  localePreference: LocalePreference;
  isDesktop: boolean;
  theme: ThemePreference;
  homeStyle: HomeStyle;
  screenSaver: HomeScreenSaver;
  displayPrefs: DisplayPrefs;
  onChangeLocale: (next: LocalePreference) => void;
  onChangeTheme: (next: ThemePreference) => void;
  onChangeHomeStyle: (next: HomeStyle) => void;
  onUpdateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
  mode: ConnectionMode;
  directIpEnabled: boolean;
  webRtcOptIn: boolean;
  directWssProfiles?: WssProfiles;
  gatewayHealth: GatewayHealth;
  phase: ConnectionPhase;
  liveTarget?: ConnectionTarget;
  releasedTarget?: ConnectionTarget | null;
  onDismissReleasedTarget?: () => void;
  host: string;
  port: string;
  peerId: string;
  idServer: string;
  relayServer: string;
  serverKey: string;
  forceRelay: boolean;
  authRequired?: boolean;
  gatewayAuthenticated?: boolean;
  gatewayTokenNeedsInput: boolean;
  onAuthenticateGateway?: (token: string, signal?: AbortSignal) => Promise<GatewayLoginResult>;
  onLogoutGateway?: () => Promise<boolean>;
  vaultStatus?: VaultStatus;
  migration?: LegacyMigration;
  vaultAutoLockMinutes?: VaultAutoLockMinutes;
  onChangeVaultAutoLock?: (minutes: VaultAutoLockMinutes) => void;
  onSetupVault?: (masterPassword: string) => Promise<void>;
  onUnlockVault?: (masterPassword: string) => Promise<void>;
  onLockVault?: () => void;
  onChangeVaultPassword?: (currentPassword: string, newPassword: string) => Promise<void>;
  onResetVault?: () => void;
  detail: string;
  connectionError?: ErrorPayload;
  sessionWarning: SessionWarning | null;
  autoReconnect?: AutoReconnectState | null;
  onCancelAutoReconnect?: () => void;
  touchMode: boolean;
  isTouchLayout: boolean;
  devices: SavedDevice[];
  savedPasswordKeys: SavedPasswordKeys | SavedPasswordMap;
  resolveDevicePassword: (deviceKey: string) => Promise<string>;
  onChangeMode: (mode: ConnectionMode) => void;
  onToggleDirectIp: () => void;
  onChangeWebRtcOptIn: (checked: boolean) => void;
  onSaveServerSettings: (settings: ServerSettings) => void;
  onChangeField: (field: ConnectionField, value: string) => void;
  onClearSavedPassword: (deviceKey: string) => void;
  onClearAllSavedPasswords?: () => void;
  onResetDefaults?: () => void;
  onToggleFavorite: (key: string) => void;
  onRenameDevice?: (key: string, alias: string) => void;
  onRemoveDevice: (key: string) => void;
  onToggleTouchMode: () => void;
  onConnect: (req?: ConnectRequest) => void;
  onSwitchBlockedByFiles?: () => void;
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
  screenSaver,
  displayPrefs,
  onChangeLocale,
  onChangeTheme,
  onChangeHomeStyle,
  onUpdateDisplayPrefs,
  mode,
  directIpEnabled,
  webRtcOptIn,
  directWssProfiles,
  gatewayHealth,
  phase,
  liveTarget,
  releasedTarget,
  onDismissReleasedTarget,
  host,
  port,
  peerId,
  idServer,
  relayServer,
  serverKey,
  forceRelay,
  authRequired = false,
  gatewayAuthenticated = true,
  gatewayTokenNeedsInput,
  onAuthenticateGateway,
  onLogoutGateway,
  migration,
  vaultStatus = 'unconfigured',
  vaultAutoLockMinutes = 15,
  onChangeVaultAutoLock,
  onSetupVault,
  onUnlockVault,
  onLockVault,
  onChangeVaultPassword,
  onResetVault,
  detail,
  connectionError,
  sessionWarning,
  autoReconnect,
  onCancelAutoReconnect,
  touchMode,
  isTouchLayout,
  devices,
  savedPasswordKeys,
  resolveDevicePassword,
  onChangeMode,
  onToggleDirectIp,
  onChangeWebRtcOptIn,
  onSaveServerSettings,
  onChangeField,
  onClearSavedPassword,
  onClearAllSavedPasswords,
  onResetDefaults,
  onToggleFavorite,
  onRenameDevice,
  onRemoveDevice,
  onToggleTouchMode,
  onConnect,
  onSwitchBlockedByFiles,
  onFileAuthenticated,
  onGatewayTokenRejected,
  onDisconnect,
  onDismissError,
  onClose,
}: RustDeskShellProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general');
  const [serverSetup, setServerSetup] = useState<'settings' | 'connect' | null>(null);
  const serverDialogOpen = serverSetup !== null;
  const [vaultModalMode, setVaultModalMode] = useState<VaultModalMode | null>(null);
  const vaultModalOpener = useRef<Element | null>(null);
  const [fileSession, setFileSession] = useState<OpenFileConnection | null>(null);

  const openVaultModal = (nextMode: VaultModalMode) => {
    vaultModalOpener.current = document.activeElement;
    setVaultModalMode(nextMode);
  };

  const windowsHome = useWindowsHome();
  const activeHomeStyle = windowsHome ? 'windows' : 'classic';
  const settingsButton = useRef<HTMLButtonElement>(null);

  const openNetworkServerSetup = (continueConnection = false) => {
    setServerSetup(continueConnection ? 'connect' : 'settings');
  };

  const directWssUrl = wssForServer(directWssProfiles, { idServer, serverKey });
  const connectForm = useConnectForm({
    directWssProfiles,
    inlineLogin: windowsHome,
    locale,
    mode,
    directIpEnabled,
    phase,
    liveTarget,
    onClose,
    host,
    port,
    peerId,
    idServer,
    relayServer,
    serverKey,
    forceRelay,
    gatewayTokenNeedsInput,
    onAuthenticateGateway,
    detail,
    connectionError,
    sessionWarning,
    autoReconnect,
    onCancelAutoReconnect,
    devices,
    savedPasswordKeys,
    resolveDevicePassword,
    onChangeMode,
    onChangeField,
    onClearSavedPassword,
    onSwitchBlockedByFiles,
    onConnect: req => {
      if (!req?.fileTransfer) { onConnect(req); return; }
      if (autoReconnect) onCancelAutoReconnect?.();
      const target = { ...req };
      setFileSession(() => () => ({
        ...openFileSocket(target, {
          preferWebRtc: webRtcOptIn,
          gatewayWebRtcEnabled: gatewayHealth.webRtcEnabled ?? gatewayHealth.status === 'enabled',
          gatewayTokenNeedsInput,
        }),
        onAuthenticated: (peer: PeerMessage) => onFileAuthenticated?.(req, peer),
        onCredentialError: (error: ErrorPayload) => {
          setFileSession(null);
          if (error.code === 'GATEWAY_TOKEN_INVALID') onGatewayTokenRejected?.();
          connectForm.retryFileCredentials(req, error);
        },
      }));
    },
    onDisconnect,
    onDismissError,
    openNetworkServerSetup,
  });

  const closeServerDialog = () => {
    setServerSetup(null);
    connectForm.cancelServerSetup();
  };

  const resumeConnection = useRef(connectForm.continueAfterServerSetup);
  resumeConnection.current = connectForm.continueAfterServerSetup;
  const saveServer = (settings: ServerSettings) => {
    if (serverSetup === 'settings') {
      connectForm.releaseServerOverride();
      onSaveServerSettings(settings);
      setServerSetup(null);
      return;
    }
    // Both credential lookup and the gateway must see the newly committed WSS route.
    flushSync(() => {
      onSaveServerSettings(settings);
      setServerSetup(null);
    });
    resumeConnection.current();
  };

  useEffect(() => {
    if (settingsOpen || serverDialogOpen || vaultModalMode || fileSession) return;
    const onShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
      if (event.key === 'Escape' && phase === 'live') {
        event.preventDefault();
        onClose();
        return;
      }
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
  }, [settingsOpen, serverDialogOpen, vaultModalMode, fileSession, phase, onClose]);
  const serverDialog = serverDialogOpen && (
    <Suspense fallback={null}>
      <IdServerModal
        locale={locale}
        idServer={idServer}
        relayServer={relayServer}
        serverKey={serverKey}
        forceRelay={forceRelay}
        directWssProfiles={directWssProfiles}
        connectionSetup={serverSetup === 'connect'}
        onClose={closeServerDialog}
        onSave={saveServer}
      />
    </Suspense>
  );

  const vaultModal = vaultModalMode && onSetupVault && onUnlockVault && onChangeVaultPassword && onResetVault && (
    <VaultModal
      locale={locale}
      mode={vaultModalMode}
      opener={vaultModalOpener.current}
      onSetup={vaultModalMode === 'migrate' && migration ? migration.migrateData : onSetupVault}
      onUnlock={onUnlockVault}
      onChangePassword={onChangeVaultPassword}
      onResetVault={() => {
        connectForm.clearDraft();
        onResetVault();
      }}
      onClose={() => setVaultModalMode(null)}
    />
  );

  const savedPasswordCount = savedPasswordKeys instanceof Set
    ? savedPasswordKeys.size
    : Object.keys(savedPasswordKeys).length;

  const canSleep = phase === 'idle' && !autoReconnect && !releasedTarget && !serverDialogOpen && !vaultModalMode && !fileSession &&
    !connectForm.passwordPromptOpen && !connectForm.serverChoice;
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
          directWssUrl={directWssUrl}
          gatewayHealth={gatewayHealth}
          idServer={idServer}
          relayServer={relayServer}
          serverKey={serverKey}
          forceRelay={forceRelay}
          authRequired={authRequired}
          gatewayAuthenticated={gatewayAuthenticated}
          onAuthenticateGateway={onAuthenticateGateway ?? (async () => ({ ok: false, authenticated: false }))}
          onLogoutGateway={onLogoutGateway ?? (async () => false)}
          migration={migration}
          vaultStatus={vaultStatus}
          vaultAutoLockMinutes={vaultAutoLockMinutes}
          onChangeVaultAutoLock={onChangeVaultAutoLock ?? (() => {})}
          onOpenVaultModal={openVaultModal}
          onLockVault={() => {
            connectForm.clearDraft();
            onLockVault?.();
          }}
          onResetVault={() => {
            connectForm.clearDraft();
            onResetVault?.();
          }}
          touchMode={touchMode}
          isTouchLayout={isTouchLayout}
          savedPasswordCount={savedPasswordCount}
          modalOpen={serverDialogOpen || Boolean(vaultModalMode)}
          onChangeSection={setSettingsSection}
          onChangeLocale={onChangeLocale}
          onChangeTheme={onChangeTheme}
          onChangeHomeStyle={onChangeHomeStyle}
          onUpdateDisplayPrefs={onUpdateDisplayPrefs}
          onToggleDirectIp={() => {
            if (directIpEnabled && connectForm.activeMode === 'direct') connectForm.clearDraft();
            onToggleDirectIp();
          }}
          onChangeWebRtcOptIn={onChangeWebRtcOptIn}
          onToggleTouchMode={onToggleTouchMode}
          onOpenServerDialog={() => openNetworkServerSetup()}
          onClearAllSavedPasswords={onClearAllSavedPasswords}
          onResetDefaults={onResetDefaults && (() => {
            connectForm.clearDraft();
            onResetDefaults();
          })}
          onBack={() => {
            // If Windows opens directly to a connection error, editing it must not reveal a pending saver.
            if (windowsHome && !canSleep) screenSaver.setActive(false);
            closeServerDialog();
            setSettingsOpen(false);
            requestAnimationFrame(() => settingsButton.current?.focus({ preventScroll: true }));
          }}
        />
      </Suspense>
      {serverDialog}
      {vaultModal}
      </div>
    );
  }

  return (
    <div
      className={`rd-mobile-shell${windowsHome ? ' rd-desktop-home' : ''}`}
      data-home-style={activeHomeStyle}
      data-testid="connection-panel"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {windowsHome ? (
        <Suspense fallback={null}>
          <WindowsHomeView
            model={connectForm}
            settingsButton={settingsButton}
            screenSaver={canSleep ? screenSaver : undefined}
            vaultStatus={onSetupVault ? vaultStatus : undefined}
            onOpenVaultModal={onSetupVault ? openVaultModal : undefined}
            onLockVault={onLockVault ? () => { connectForm.clearDraft(); onLockVault(); } : undefined}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        </Suspense>
      ) : (
        <ClassicHomeView
          model={connectForm}
          isDesktop={isDesktop}
          devices={devices}
          savedPasswords={savedPasswordKeys}
          vaultStatus={onSetupVault ? vaultStatus : undefined}
          onOpenVaultModal={onSetupVault ? openVaultModal : undefined}
          onLockVault={onLockVault ? () => { connectForm.clearDraft(); onLockVault(); } : undefined}
          settingsButton={settingsButton}
          onOpenSettings={() => setSettingsOpen(true)}
          onClose={onClose}
          onToggleFavorite={onToggleFavorite}
          onRenameDevice={onRenameDevice}
          onClearSavedPassword={onClearSavedPassword}
          onRemoveDevice={onRemoveDevice}
        />
      )}

      {migration && !migration.noticeDismissed && (migration.hasData || migration.hasGatewayToken) &&
        phase === 'idle' && !releasedTarget && !fileSession && !serverDialogOpen && !vaultModalMode &&
        !connectForm.passwordPromptOpen && !connectForm.serverChoice && (
          <div className="idle-session-notice" role="status" data-testid="legacy-notice">
            <span>{t(locale, 'legacyFound')}</span>
            <button type="button" className="rd-btn primary" data-testid="review-legacy" onClick={() => {
              migration.dismissNotice();
              setSettingsSection(migration.hasData ? 'general' : 'network');
              setSettingsOpen(true);
            }}>{t(locale, 'legacyReview')}</button>
            <button type="button" className="rd-btn" data-testid="defer-legacy" onClick={migration.dismissNotice}>
              {t(locale, 'legacyLater')}
            </button>
          </div>
        )}
      {releasedTarget && phase === 'idle' && !fileSession && !serverDialogOpen && !vaultModalMode &&
        !connectForm.passwordPromptOpen && !connectForm.serverChoice && (
          <div className="idle-session-notice" role="status">
            <span>{t(locale, 'desktopReleased').replace('{device}', formatPrimaryId(releasedTarget))}</span>
            <button type="button" className="rd-btn primary" data-testid="resume-desktop" onClick={() => {
              onDismissReleasedTarget?.();
              connectForm.resumeDesktop(releasedTarget);
            }}>{t(locale, 'resumeDesktop')}</button>
            <button type="button" className="rd-btn" onClick={onDismissReleasedTarget}>{t(locale, 'close')}</button>
          </div>
        )}
      <ServerChoiceDialog model={connectForm} />
      <ConnectPasswordPrompt model={connectForm} desktopHome={windowsHome} vaultUnlocked={vaultStatus === 'unlocked'} />
      {fileSession && <Suspense fallback={null}>
        <SessionFiles locale={locale} open={fileSession} onAuthenticateGateway={onAuthenticateGateway} onClose={() => setFileSession(null)} />
      </Suspense>}
      {serverDialog}
      {vaultModal}
    </div>
  );
}
