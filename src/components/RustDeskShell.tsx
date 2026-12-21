import type { WebRtcMode } from '../lib/webRtcMode';
import { HomeNotice } from './home/HomeNotice';
import type { LegacyMigration } from '../hooks/useSavedDevices';
import type { ErrorPayload } from '../../shared/errors';
import { lazy, useEffect, useImperativeHandle, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { flushSync } from 'react-dom';
import type { AutoReconnectState } from '../hooks/useAutoReconnect';
import { wssForServer, type WssProfiles } from '../lib/directWss/profiles';
import type { GatewayHealth } from '../hooks/useGatewayHealth';
import { defaultHomeStyle, type HomeStyle } from '../lib/homeStyles';
import type { OpenFileConnection } from '../lib/fileTransferSession';
import { openFileSocket } from '../lib/openFileConnection';
import type { RouteQuality } from '../lib/routeQuality';
import type { PeerMessage } from '../lib/protocol';
import type { ConnectionTarget, SavedDevice } from '../lib/devices';
import type { DisplayPrefs } from '../lib/displayPrefs';
import type { SessionWarning } from '../lib/errors';
import type { GatewayLoginOptions, GatewayLoginResult } from '../lib/gatewayAuth';
import type { Locale, LocalePreference } from '../lib/i18n';
import { hasOpenModalDialog, isLocalEditableTarget } from '../lib/inputScope';
import type { SavedPasswordKeys, SavedPasswordMap } from '../lib/passwords';
import type { ThemePreference } from '../lib/theme';
import type { VaultAutoLockMinutes, VaultStatus } from '../lib/vault';
import type { ConnectionField, ConnectionMode, ConnectionPhase, ConnectRequest, ServerSettings } from '../types';
import { ConnectPasswordPrompt, useConnectForm } from './ConnectForm';
import { ServerChoiceDialog } from './PeerDialogs';
import { homeViews } from './home/homeViews';
import { HomeStyleContext, useHomeStyle } from './HomeStyleContext';
import { LazyBoundary } from './LazyBoundary';
import type { SettingsSection } from './settings/SettingsView';
import { VaultModal, type VaultModalMode } from './VaultModal';

const SettingsView = lazy(() =>
  import('./settings/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const IdServerModal = lazy(() =>
  import('./settings/IdServerModal').then((m) => ({ default: m.IdServerModal }))
);

export type { ConnectionField, ConnectionMode, ConnectionPhase, ConnectRequest } from '../types';

interface RustDeskShellProps {
  locale: Locale;
  localePreference: LocalePreference;
  isDesktop: boolean;
  theme: ThemePreference;
  homeStyle: HomeStyle;
  onDismissStartup?: () => void;
  sessionResuming?: boolean;
  homeFileSession?: OpenFileConnection | null;
  setHomeFileSession?: Dispatch<SetStateAction<OpenFileConnection | null>>;
  displayPrefs: DisplayPrefs;
  onChangeLocale: (next: LocalePreference) => void;
  onChangeTheme: (next: ThemePreference) => void;
  onChangeHomeStyle: (next: HomeStyle) => void;
  onUpdateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
  mode: ConnectionMode;
  directIpEnabled: boolean;
  webRtcMode: WebRtcMode;
  directWssProfiles?: WssProfiles;
  gatewayHealth: GatewayHealth;
  routeQuality?: RouteQuality;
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
  onDismissStorageError?: () => void;
  onDismissGatewayNotice?: () => void;
  onAuthenticateGateway?: (token: string, options?: GatewayLoginOptions) => Promise<GatewayLoginResult>;
  onLogoutGateway?: () => Promise<boolean>;
  vaultStatus?: VaultStatus;
  migration?: LegacyMigration;
  vaultAutoLockMinutes?: VaultAutoLockMinutes;
  onChangeVaultAutoLock?: (minutes: VaultAutoLockMinutes) => void;
  onSetupVault?: (masterPassword: string) => Promise<void>;
  onUnlockVault: (masterPassword: string) => Promise<void>;
  onLockVault?: () => void;
  onChangeVaultPassword?: (currentPassword: string, newPassword: string) => Promise<void>;
  onResetVault: () => void;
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
  onChangeWebRtcMode: (mode: WebRtcMode) => void;
  onSaveServerSettings: (settings: ServerSettings) => void;
  onChangeField: (field: ConnectionField, value: string) => void;
  onClearSavedPassword: (deviceKey: string) => void;
  onClearAllSavedPasswords?: () => Promise<void>;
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

type RetryFileCredentials = ReturnType<typeof useConnectForm>['retryFileCredentials'];

export function RustDeskShell(props: RustDeskShellProps) {
  const retryFileCredentials = useRef<RetryFileCredentials>(null);
  const locked = props.vaultStatus === 'locked';
  const style = props.phase === 'live' && !locked ? defaultHomeStyle : props.homeStyle;
  const { LockScreen, StartupScreen, shellClassName } = homeViews[style];

  // Keep settings, connection drafts and saved devices unmounted until entry.
  let content;
  if (locked) {
    content = <LockScreen locale={props.locale} onUnlock={props.onUnlockVault} onReset={props.onResetVault} />;
  } else if (props.vaultStatus === 'unconfigured' && StartupScreen && props.onDismissStartup) {
    content = <StartupScreen locale={props.locale} onWake={props.onDismissStartup} />;
  }

  return (
    <HomeStyleContext.Provider value={style}>
      {content ? (
        <div className={shellClassName} data-home-style={style} data-testid="screen-lock"
          data-input-scope="local" data-input-dialog
          onPointerDown={event => event.stopPropagation()}>
          {content}
        </div>
      ) : <ShellContent {...props} retryFileCredentials={retryFileCredentials} />}
    </HomeStyleContext.Provider>
  );
}

function ShellContent({
  retryFileCredentials,
  locale,
  localePreference,
  isDesktop,
  theme,
  homeStyle,
  sessionResuming,
  homeFileSession: fileSession,
  setHomeFileSession: setFileSession,
  displayPrefs,
  onChangeLocale,
  onChangeTheme,
  onChangeHomeStyle,
  onUpdateDisplayPrefs,
  mode,
  directIpEnabled,
  webRtcMode,
  directWssProfiles,
  gatewayHealth,
  routeQuality,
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
  gatewayAuthenticated = false,
  gatewayTokenNeedsInput,
  onDismissStorageError,
  onDismissGatewayNotice,
  onAuthenticateGateway,
  onLogoutGateway,
  migration,
  vaultStatus = 'unconfigured',
  vaultAutoLockMinutes = 15,
  onChangeVaultAutoLock,
  onSetupVault,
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
  onChangeWebRtcMode,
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
}: RustDeskShellProps & { retryFileCredentials: RefObject<RetryFileCredentials | null> }) {
  const [settingsOpen, setSettingsOpen] = useState<boolean | 'login' | 'cleanup'>(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general');
  const [serverSetup, setServerSetup] = useState<'settings' | 'connect' | null>(null);
  const serverDialogOpen = serverSetup !== null;
  const [vaultDialog, setVaultDialog] = useState<{
    mode: VaultModalMode;
    opener: Element | null;
    onRemember?: () => void;
  } | null>(null);
  const vaultModalMode = vaultDialog?.mode;

  const openVaultModal = (mode: VaultModalMode, onRemember?: () => void) => {
    setVaultDialog({ mode, opener: document.activeElement, onRemember });
  };

  const requestRemember = (onRemember: () => void) => {
    if (vaultStatus === 'unlocked') {
      onRemember();
      return;
    }
    openVaultModal('setup', onRemember);
  };

  const activeHomeStyle = useHomeStyle();
  const { HomeView, inlineLogin, shellClassName, settingsClassName } = homeViews[activeHomeStyle];
  const settingsButton = useRef<HTMLButtonElement>(null);

  const openNetworkServerSetup = (continueConnection = false) => {
    setServerSetup(continueConnection ? 'connect' : 'settings');
  };

  const directWssUrl = wssForServer(directWssProfiles, { idServer, serverKey });
  const connectForm = useConnectForm({
    vaultStatus,
    requestRemember,
    directWssProfiles,
    inlineLogin,
    webRtcMode,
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
    persistentSessionDays: gatewayHealth.persistentSessionDays,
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
      let authenticated = false;
      setFileSession?.(() => (retry = false) => ({
        ...openFileSocket(target, {
          webRtcMode,
          gatewayWebRtcEnabled: gatewayHealth.webRtcEnabled ?? gatewayHealth.status === 'enabled',
          supportsRelayPreference: gatewayHealth.supportsRelayPreference,
          routeQuality: retry ? undefined : routeQuality,
          gatewayTokenNeedsInput,
        }),
        onAuthenticated: (peer: PeerMessage) => {
          // Reconnecting this session must not replay the original remember-password choice.
          if (authenticated) return;
          authenticated = true;
          onFileAuthenticated?.(req, peer);
        },
        onGatewayTokenRejected,
        onCredentialError: (error: ErrorPayload) => {
          // While locked, leave the error and retry action in the file session.
          if (!retryFileCredentials.current) return;
          setFileSession?.(null);
          retryFileCredentials.current(req, error);
        },
      }));
    },
    onDisconnect,
    onDismissError,
    openNetworkServerSetup,
  });
  useImperativeHandle(retryFileCredentials, () => connectForm.retryFileCredentials);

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
      if (hasOpenModalDialog(document)) return;
      if (event.key === 'Escape' && phase === 'live') {
        event.preventDefault();
        onClose();
        return;
      }
      const inInput = isLocalEditableTarget(event.target);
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
    <LazyBoundary locale={locale} variant="dialog" onClose={closeServerDialog} resetKey={serverDialogOpen}>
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
    </LazyBoundary>
  );

  const vaultModal = vaultDialog && onSetupVault && onChangeVaultPassword && (
    <VaultModal
      locale={locale}
      mode={vaultDialog.mode}
      opener={vaultDialog.opener}
      onRemember={vaultDialog.onRemember}
      onSetup={vaultModalMode === 'migrate' && migration ? migration.migrateData : onSetupVault}
      onChangePassword={onChangeVaultPassword}
      onClose={() => setVaultDialog(null)}
    />
  );

  const savedPasswordCount = savedPasswordKeys instanceof Set
    ? savedPasswordKeys.size
    : Object.keys(savedPasswordKeys).length;

  const lockScreen = vaultStatus === 'unlocked' && !sessionResuming && !autoReconnect &&
    (phase === 'idle' || phase === 'error') && !fileSession ? onLockVault : undefined;

  const closeSettings = () => {
    closeServerDialog();
    setSettingsOpen(false);
    requestAnimationFrame(() => settingsButton.current?.focus({ preventScroll: true }));
  };

  if (settingsOpen) {
    return (
      <div className={settingsClassName} data-home-style={activeHomeStyle} data-input-scope="local" data-input-dialog>
      <LazyBoundary
        locale={locale}
        variant="panel"
        onClose={closeSettings}
        resetKey={settingsSection}
        fallback={<div className="rd-mobile-shell rd-settings-desktop" aria-hidden="true" />}
      >
        <SettingsView
          locale={locale}
          localePreference={localePreference}
          theme={theme}
          homeStyle={homeStyle}
          displayPrefs={displayPrefs}
          section={settingsSection}
          initialAction={typeof settingsOpen === 'string' ? settingsOpen : undefined}
          directIpEnabled={directIpEnabled}
          webRtcMode={webRtcMode}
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
          onLockVault={lockScreen}
          onResetVault={() => {
            onResetVault();
            connectForm.clearDraft();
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
          onChangeWebRtcMode={onChangeWebRtcMode}
          onToggleTouchMode={onToggleTouchMode}
          onOpenServerDialog={() => openNetworkServerSetup()}
          onClearAllSavedPasswords={onClearAllSavedPasswords}
          onResetDefaults={onResetDefaults && (() => {
            connectForm.clearDraft();
            onResetDefaults();
          })}
          onBack={closeSettings}
        />
      </LazyBoundary>
      {serverDialog}
      {vaultModal}
      </div>
    );
  }

  const homeNotice = phase === 'idle' && !autoReconnect && !sessionResuming &&
    !fileSession && !serverDialogOpen && !vaultModalMode && !connectForm.passwordPromptOpen && !connectForm.serverChoice && (
      <HomeNotice
        locale={locale}
        migration={migration}
        releasedTarget={releasedTarget}
        onResume={connectForm.resumeDesktop}
        onDismissReleased={onDismissReleasedTarget}
        onDismissStorageError={onDismissStorageError}
        onDismissExpired={authRequired ? onDismissGatewayNotice : undefined}
        onOpenSettings={(section, intent) => {
          setSettingsSection(section);
          setSettingsOpen(intent ?? true);
        }}
      />
    );

  return (
    <div
      className={shellClassName}
      data-home-style={activeHomeStyle}
      data-testid="connection-panel"
      data-input-scope="local"
      data-input-dialog
      onPointerDown={(e) => e.stopPropagation()}
    >
      <LazyBoundary locale={locale} variant="panel" resetKey={activeHomeStyle}>
        <HomeView
          homeNotice={homeNotice}
          model={connectForm}
          settingsButton={settingsButton}
          isDesktop={isDesktop}
          devices={devices}
          savedPasswords={savedPasswordKeys}
          onLockScreen={lockScreen}
          onOpenSettings={() => setSettingsOpen(true)}
          onClose={onClose}
          onToggleFavorite={onToggleFavorite}
          onRenameDevice={onRenameDevice}
          onClearSavedPassword={onClearSavedPassword}
          onRemoveDevice={onRemoveDevice}
        />
      </LazyBoundary>
      <ServerChoiceDialog model={connectForm} />
      {!vaultModal && <ConnectPasswordPrompt model={connectForm} desktopHome={inlineLogin} />}
      {serverDialog}
      {vaultModal}
    </div>
  );
}
