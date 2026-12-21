import type { Dispatch, SetStateAction } from 'react';
import type { ErrorPayload } from '../../shared/errors';
import type { AutoReconnectState } from '../hooks/useAutoReconnect';
import type { GatewayHealth } from '../hooks/useGatewayHealth';
import type { LegacyMigration } from '../hooks/useSavedDevices';
import { recordAuthenticatedDevice } from '../lib/deviceAuth';
import type { ConnectionTarget, SavedDevice } from '../lib/devices';
import type { WssProfiles } from '../lib/directWss/profiles';
import type { DisplayPrefs } from '../lib/displayPrefs';
import type { SessionWarning } from '../lib/errors';
import type { OpenFileConnection } from '../lib/fileTransferSession';
import type { GatewayLoginOptions, GatewayLoginResult } from '../lib/gatewayAuth';
import type { HomeStyle } from '../lib/homeStyles';
import type { Locale, LocalePreference } from '../lib/i18n';
import type { SavedPasswordKeys, SavedPasswordMap } from '../lib/passwords';
import type { RouteQuality } from '../lib/routeQuality';
import type { ThemePreference } from '../lib/theme';
import type { VaultAutoLockMinutes, VaultStatus } from '../lib/vault';
import type { WebRtcMode } from '../lib/webRtcMode';
import type { ConnectionField, ConnectionMode, ConnectionPhase, ConnectRequest, ServerSettings } from '../types';
import { RustDeskShell } from './RustDeskShell';

export interface ShellPreferences {
  locale: Locale;
  localePreference: LocalePreference;
  theme: ThemePreference;
  homeStyle: HomeStyle;
  displayPrefs: DisplayPrefs;
  changeLocale: (next: LocalePreference) => void;
  changeTheme: (next: ThemePreference) => void;
  changeHomeStyle: (next: HomeStyle) => void;
  mode: ConnectionMode;
  directIpEnabled: boolean;
  host: string;
  port: string;
  peerId: string;
  idServer: string;
  relayServer: string;
  serverKey: string;
  forceRelay: boolean;
  setMode: (mode: ConnectionMode) => void;
  handleToggleDirectIp: () => void;
  setConnectionField: (field: ConnectionField, value: string) => void;
  webRtcMode: WebRtcMode;
  setWebRtcMode: (mode: WebRtcMode) => void;
  directWssProfiles: WssProfiles;
  saveServerSettings: (settings: ServerSettings) => void;
  vaultAutoLockMinutes: VaultAutoLockMinutes;
  setVaultAutoLockMinutes: (minutes: VaultAutoLockMinutes) => void;
}

export interface ShellSavedDevices {
  externalResetVersion: number;
  gatewayAuthenticated: boolean;
  gatewaySessionExpired: boolean;
  dismissGatewayNotice: () => void;
  setGatewayAuthenticated: Dispatch<SetStateAction<boolean>>;
  setGatewayTokenRejected: Dispatch<SetStateAction<boolean>>;
  loginGatewaySession: (token: string, options?: GatewayLoginOptions) => Promise<GatewayLoginResult>;
  logoutGatewaySession: () => Promise<boolean>;
  migration: LegacyMigration;
  vaultStatus: VaultStatus;
  setupVault: (masterPassword: string) => Promise<void>;
  unlockVault: (masterPassword: string) => Promise<void>;
  lockVault: () => void;
  changeVaultPassword: (currentPassword: string, newPassword: string) => Promise<void>;
  resetVault: () => void;
  devices: SavedDevice[];
  setDevices: Dispatch<SetStateAction<SavedDevice[]>>;
  savedPasswordKeys: SavedPasswordKeys | SavedPasswordMap;
  resolveDevicePassword: (deviceKey: string) => Promise<string>;
  rememberDevicePassword: (key: string, password: string) => void;
  passwordStorageFailed: boolean;
  setPasswordStorageFailed: Dispatch<SetStateAction<boolean>>;
  handleClearSavedPassword: (deviceKey: string, rejectedPassword?: string) => void;
  handleClearAllSavedPasswords: () => Promise<void>;
  handleToggleFavorite: (key: string) => void;
  handleRenameDevice: (key: string, alias: string) => void;
  handleRemoveDevice: (key: string) => void;
}

export interface ShellGateway {
  reconnectingSession: boolean;
  gatewayHealth: GatewayHealth;
  routeQuality: RouteQuality | undefined;
  liveTarget?: ConnectionTarget;
  releasedTarget: ConnectionTarget | null;
  dismissReleasedTarget: () => void;
  autoReconnect: AutoReconnectState | null;
  cancelAutoReconnect: () => void;
  connectSession: (req?: ConnectRequest) => Promise<void>;
  rejectGatewayToken: () => void;
  disconnect: () => void;
  handleDismissError: () => void;
}

export interface SessionShellDialogProps {
  preferences: ShellPreferences;
  savedDevices: ShellSavedDevices;
  gateway: ShellGateway;
  phase: ConnectionPhase;
  detail: string;
  connectionError?: ErrorPayload;
  sessionWarning: SessionWarning | null;
  authRequired: boolean;
  gatewayTokenNeedsInput: boolean;
  isDesktop: boolean;
  touchMode: boolean;
  isTouchLayout: boolean;
  showStartup: boolean;
  restartState: 'requested' | 'waiting' | null;
  homeFileSession: OpenFileConnection | null;
  setHomeFileSession: Dispatch<SetStateAction<OpenFileConnection | null>>;
  hasDesktopFiles: boolean;
  onDismissStartup: () => void;
  onUpdateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
  onResetDefaults: () => void;
  onToggleTouchMode: () => void;
  onSwitchBlockedByFiles?: () => void;
  onClose: () => void;
}

/** Connects session-level hooks to RustDeskShell so SessionPanels stays focused on active-session chrome. */
export function SessionShellDialog({
  preferences,
  savedDevices,
  gateway,
  phase,
  detail,
  connectionError,
  sessionWarning,
  authRequired,
  gatewayTokenNeedsInput,
  isDesktop,
  touchMode,
  isTouchLayout,
  showStartup,
  restartState,
  homeFileSession,
  setHomeFileSession,
  hasDesktopFiles,
  onDismissStartup,
  onUpdateDisplayPrefs,
  onResetDefaults,
  onToggleTouchMode,
  onSwitchBlockedByFiles,
  onClose,
}: SessionShellDialogProps) {
  const {
    locale, localePreference, theme, homeStyle, displayPrefs,
    changeLocale, changeTheme, changeHomeStyle, mode, directIpEnabled, host, port, peerId, idServer,
    relayServer, serverKey, forceRelay, setMode, handleToggleDirectIp, setConnectionField,
    webRtcMode, setWebRtcMode, saveServerSettings,
  } = preferences;
  const {
    gatewayAuthenticated, loginGatewaySession, logoutGatewaySession,
    vaultStatus, setupVault, unlockVault, lockVault, changeVaultPassword, resetVault,
    devices, savedPasswordKeys, resolveDevicePassword,
    passwordStorageFailed, setPasswordStorageFailed, handleClearSavedPassword,
    handleClearAllSavedPasswords, handleToggleFavorite, handleRenameDevice, handleRemoveDevice,
  } = savedDevices;

  return (
    <RustDeskShell
      key={savedDevices.externalResetVersion}
      locale={locale}
      localePreference={localePreference}
      isDesktop={isDesktop}
      theme={theme}
      homeStyle={homeStyle}
      onDismissStartup={showStartup ? onDismissStartup : undefined}
      sessionResuming={gateway.reconnectingSession || restartState !== null || hasDesktopFiles}
      homeFileSession={homeFileSession}
      setHomeFileSession={setHomeFileSession}
      displayPrefs={displayPrefs}
      onChangeLocale={changeLocale}
      onChangeTheme={changeTheme}
      onChangeHomeStyle={changeHomeStyle}
      onUpdateDisplayPrefs={onUpdateDisplayPrefs}
      mode={mode}
      directIpEnabled={directIpEnabled}
      webRtcMode={webRtcMode}
      directWssProfiles={preferences.directWssProfiles}
      gatewayHealth={gateway.gatewayHealth}
      routeQuality={gateway.routeQuality}
      liveTarget={gateway.liveTarget}
      releasedTarget={hasDesktopFiles ? null : gateway.releasedTarget}
      onDismissReleasedTarget={gateway.dismissReleasedTarget}
      phase={phase}
      host={host}
      port={port}
      peerId={peerId}
      idServer={idServer}
      relayServer={relayServer}
      serverKey={serverKey}
      forceRelay={forceRelay}
      authRequired={authRequired}
      gatewayAuthenticated={gatewayAuthenticated}
      gatewayTokenNeedsInput={gatewayTokenNeedsInput}
      onDismissStorageError={passwordStorageFailed ? () => setPasswordStorageFailed(false) : undefined}
      onDismissGatewayNotice={savedDevices.gatewaySessionExpired ? savedDevices.dismissGatewayNotice : undefined}
      onAuthenticateGateway={loginGatewaySession}
      onLogoutGateway={logoutGatewaySession}
      migration={savedDevices.migration}
      vaultStatus={vaultStatus}
      vaultAutoLockMinutes={preferences.vaultAutoLockMinutes}
      onChangeVaultAutoLock={preferences.setVaultAutoLockMinutes}
      onSetupVault={setupVault}
      onUnlockVault={async (password) => {
        await unlockVault(password);
        // A different tab may have set a password while this tab was still at startup.
        onDismissStartup();
      }}
      onLockVault={lockVault}
      onChangeVaultPassword={changeVaultPassword}
      onResetVault={() => {
        resetVault();
        onDismissStartup();
      }}
      detail={detail}
      connectionError={connectionError}
      sessionWarning={sessionWarning}
      autoReconnect={gateway.autoReconnect}
      onCancelAutoReconnect={gateway.cancelAutoReconnect}
      touchMode={touchMode}
      isTouchLayout={isTouchLayout}
      devices={devices}
      savedPasswordKeys={savedPasswordKeys}
      resolveDevicePassword={resolveDevicePassword}
      onChangeMode={setMode}
      onToggleDirectIp={handleToggleDirectIp}
      onChangeWebRtcMode={setWebRtcMode}
      onSaveServerSettings={saveServerSettings}
      onChangeField={setConnectionField}
      onClearSavedPassword={handleClearSavedPassword}
      onClearAllSavedPasswords={handleClearAllSavedPasswords}
      onResetDefaults={onResetDefaults}
      onToggleFavorite={handleToggleFavorite}
      onRenameDevice={handleRenameDevice}
      onRemoveDevice={handleRemoveDevice}
      onToggleTouchMode={onToggleTouchMode}
      onSwitchBlockedByFiles={onSwitchBlockedByFiles}
      onConnect={(req) => void gateway.connectSession(req)}
      onGatewayTokenRejected={gateway.rejectGatewayToken}
      onFileAuthenticated={(target, hostInfo) => {
        recordAuthenticatedDevice(
          {
            target: {
              mode: target.mode === 'direct' ? 'direct' : 'id',
              peerId: target.peerId,
              idServer: target.idServer,
              relayServer: target.relayServer,
              serverKey: target.serverKey,
              forceRelay: target.forceRelay,
              host: target.host,
              port: target.port,
            },
            directWssProfiles: preferences.directWssProfiles,
            directWssUrl: target.directWssUrl,
            password: target.password,
            remember: target.remember ?? false,
            peer: hostInfo,
          },
          {
            setDevices: savedDevices.setDevices,
            setGatewayTokenRejected: savedDevices.setGatewayTokenRejected,
            setGatewayAuthenticated: savedDevices.setGatewayAuthenticated,
            rememberDevicePassword: savedDevices.rememberDevicePassword,
            clearSavedPassword: handleClearSavedPassword,
          },
        );
      }}
      onDisconnect={gateway.disconnect}
      onDismissError={gateway.handleDismissError}
      onClose={onClose}
    />
  );
}
