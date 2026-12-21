import type { ErrorPayload } from '../../shared/errors';
import { passwordKeyFor } from '../lib/directWss/profiles';
import { upsertRecentDevice } from '../lib/devices';
import type { DisplayPrefs } from '../lib/displayPrefs';
import type { OpenFileConnection } from '../lib/fileTransferSession';
import type { useGatewaySession } from '../hooks/useGatewaySession';
import type { usePreferences } from '../hooks/usePreferences';
import type { useSavedDevices } from '../hooks/useSavedDevices';
import type { ConnectionPhase } from '../types';
import { RustDeskShell } from './RustDeskShell';

export interface SessionShellDialogProps {
  preferences: ReturnType<typeof usePreferences>;
  savedDevices: ReturnType<typeof useSavedDevices>;
  gateway: ReturnType<typeof useGatewaySession>;
  phase: ConnectionPhase;
  detail: string;
  connectionError?: ErrorPayload;
  sessionWarning: Parameters<typeof RustDeskShell>[0]['sessionWarning'];
  authRequired: boolean;
  gatewayTokenNeedsInput: boolean;
  isDesktop: boolean;
  touchMode: boolean;
  isTouchLayout: boolean;
  showStartup: boolean;
  restartState: 'requested' | 'waiting' | null;
  homeFileSession: OpenFileConnection | null;
  setHomeFileSession: Parameters<typeof RustDeskShell>[0]['setHomeFileSession'];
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
        const details = target.mode === 'direct'
          ? { mode: 'direct' as const, host: target.host?.trim(), port: target.port?.trim() || '21118' }
          : {
              mode: 'id' as const,
              peerId: target.peerId,
              idServer: target.idServer?.trim(),
              relayServer: target.relayServer?.trim(),
              serverKey: target.serverKey?.trim(),
              forceRelay: target.forceRelay,
            };
        const key = passwordKeyFor(details, preferences.directWssProfiles);
        savedDevices.setDevices((previous) =>
          upsertRecentDevice(previous, { ...details, hostname: hostInfo.hostname, platform: hostInfo.platform }, Date.now()),
        );
        if (!target.directWssUrl) {
          savedDevices.setGatewayTokenRejected(false);
          savedDevices.setGatewayAuthenticated(true);
        }
        if (target.remember && target.password) savedDevices.rememberDevicePassword(key, target.password);
        else if (!target.remember) handleClearSavedPassword(key);
      }}
      onDisconnect={gateway.disconnect}
      onDismissError={gateway.handleDismissError}
      onClose={onClose}
    />
  );
}
