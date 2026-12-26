import type { ErrorPayload } from '../../shared/errors';
import { useEffect, useImperativeHandle, useRef, type RefObject, useState } from 'react';
import { flushSync } from 'react-dom';
import type { useFileTransferDialogs } from '../hooks/useFileTransferDialogs';
import type { GatewayHealth } from '../hooks/useGatewayHealth';
import type { useGatewaySession } from '../hooks/useGatewaySession';
import type { usePreferences } from '../hooks/usePreferences';
import type { useSavedDevices } from '../hooks/useSavedDevices';
import { recordAuthenticatedDevice } from '../lib/deviceAuth';
import { wssForServer } from '../lib/directWss/profiles';
import type { DisplayPrefs } from '../lib/displayPrefs';
import type { SessionWarning } from '../lib/errors';
import { defaultHomeStyle } from '../lib/homeStyles';
import { hasOpenModalDialog, isLocalEditableTarget } from '../lib/inputScope';
import { openFileSocket } from '../lib/openFileConnection';
import type { PeerMessage } from '../lib/protocol';
import { preloadSessionTransport } from '../lib/remoteSocket';
import type { RouteQuality } from '../lib/routeQuality';
import type { ConnectionPhase, ServerSettings } from '../types';
import { HomeNotice, UpdateNotice } from './home/HomeNotice';
import { useIdlePwaUpdate } from '../lib/pwa';
import { ConnectPasswordPrompt, useConnectForm } from './ConnectForm';
import { ServerChoiceDialog } from './PeerDialogs';
import { homeViews } from './home/homeViews';
import { HomeStyleContext, useHomeStyle } from './HomeStyleContext';
import { PanelErrorBoundary } from './PanelErrorBoundary';
import { IdServerModal } from './settings/IdServerModal';
import { MobileSettingsContext } from './settings/MobileSettingsContext';
import { SettingsView, type SettingsSection } from './settings/SettingsView';
import type { ServerDialogSource } from './settings/types';
import { VaultModal, type VaultModalMode } from './VaultModal';

interface RustDeskShellProps {
  preferences: Pick<ReturnType<typeof usePreferences>,
    'locale' | 'localePreference' | 'theme' | 'homeStyle' | 'displayPrefs' | 'changeLocale' | 'changeTheme' |
    'changeHomeStyle' | 'mode' | 'directIpEnabled' | 'host' | 'port' | 'peerId' | 'idServer' | 'relayServer' |
    'serverKey' | 'forceRelay' | 'setMode' | 'handleToggleDirectIp' | 'setConnectionField' | 'webRtcMode' |
    'setWebRtcMode' | 'directWssProfiles' | 'saveServerSettings' | 'vaultAutoLockMinutes' | 'setVaultAutoLockMinutes' |
    'touchMode' | 'setTouchMode' | 'desktopWallpaper' | 'changeDesktopWallpaper'
  >;
  savedDevices: ReturnType<typeof useSavedDevices>;
  gateway: Pick<ReturnType<typeof useGatewaySession>,
    'liveTarget' | 'releasedTarget' | 'dismissReleasedTarget' | 'autoReconnect' | 'cancelAutoReconnect' |
    'connectSession' | 'rejectGatewayToken' | 'disconnect' | 'handleDismissError'
  > & { gatewayHealth: GatewayHealth; routeQuality?: RouteQuality };
  connection: {
    phase: ConnectionPhase;
    resuming: boolean;
    authRequired: boolean;
    gatewayTokenNeedsInput: boolean;
    detail: string;
    connectionError?: ErrorPayload;
    sessionWarning: SessionWarning | null;
  };
  files: Pick<ReturnType<typeof useFileTransferDialogs>, 'homeSession' | 'setHomeSession' | 'desktopConnection' | 'requestSwitch'>;
  isDesktop: boolean;
  isTouchLayout: boolean;
  onDismissStartup?: () => void;
  onUpdateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
  onResetDefaults: () => void;
  onClose: () => void;
}

type RetryFileCredentials = ReturnType<typeof useConnectForm>['retryFileCredentials'];

export function RustDeskShell(props: RustDeskShellProps) {
  const { preferences, savedDevices, connection, onDismissStartup } = props;
  const retryFileCredentials = useRef<RetryFileCredentials>(null);
  const locked = savedDevices.vaultStatus === 'locked';
  const style = connection.phase === 'live' && !locked ? defaultHomeStyle : preferences.homeStyle;
  const { LockScreen, StartupScreen, shellClassName } = homeViews[style];

  const unlock = async (password: string) => {
    await savedDevices.unlockVault(password);
    onDismissStartup?.();
  };
  const reset = () => {
    savedDevices.resetVault();
    onDismissStartup?.();
  };

  // Keep settings, connection drafts and saved devices unmounted until entry.
  let content;
  if (locked) {
    content = <LockScreen locale={preferences.locale} onUnlock={unlock} onReset={reset} />;
  } else if (savedDevices.vaultStatus === 'unconfigured' && StartupScreen && onDismissStartup) {
    content = <StartupScreen locale={preferences.locale} onWake={onDismissStartup} />;
  }

  return (
    <HomeStyleContext.Provider value={style}>
      {content ? (
        <div className={shellClassName} data-home-style={style} data-testid="screen-lock"
          data-desktop-wallpaper={preferences.desktopWallpaper}
          data-input-scope="local" data-input-dialog
          onPointerDown={event => event.stopPropagation()}>
          {content}
        </div>
      ) : <ShellContent {...props} retryFileCredentials={retryFileCredentials} onResetVault={reset} />}
    </HomeStyleContext.Provider>
  );
}

function ShellContent({
  preferences, savedDevices, gateway, connection, files, isDesktop, isTouchLayout,
  onUpdateDisplayPrefs, onResetDefaults, onClose, retryFileCredentials, onResetVault,
}: RustDeskShellProps & { retryFileCredentials: RefObject<RetryFileCredentials | null>; onResetVault: () => void }) {
  const {
    locale, localePreference, theme, homeStyle, displayPrefs, mode, directIpEnabled, webRtcMode,
    directWssProfiles, host, port, peerId, idServer, relayServer, serverKey, forceRelay, touchMode,
    vaultAutoLockMinutes, setVaultAutoLockMinutes, setMode, setConnectionField, saveServerSettings,
  } = preferences;
  const {
    gatewayAuthenticated, loginGatewaySession, logoutGatewaySession, migration, vaultStatus, setupVault,
    lockVault, changeVaultPassword, devices, savedPasswordKeys, resolveDevicePassword, handleClearSavedPassword,
  } = savedDevices;
  const { gatewayHealth, routeQuality, liveTarget, autoReconnect, cancelAutoReconnect } = gateway;
  const { phase, detail, authRequired, gatewayTokenNeedsInput, connectionError, sessionWarning } = connection;
  const { homeSession: fileSession, setHomeSession: setFileSession } = files;
  const hasDesktopFiles = files.desktopConnection !== null;
  const sessionResuming = connection.resuming || hasDesktopFiles;
  const [settingsOpen, setSettingsOpen] = useState<boolean | 'login' | 'cleanup'>(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general');
  const [serverSetup, setServerSetup] = useState<ServerDialogSource | null>(null);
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
  const activeWallpaper = activeHomeStyle === 'classic' ? undefined : preferences.desktopWallpaper;
  const { HomeView, inlineLogin, shellClassName, settingsClassName } = homeViews[activeHomeStyle];
  const settingsButton = useRef<HTMLButtonElement>(null);

  const openNetworkServerSetup = (continueConnection = false) => {
    setServerSetup(continueConnection ? 'connect' : 'home');
  };

  const directWssUrl = wssForServer(directWssProfiles, { idServer, serverKey });
  const gatewayWebRtcEnabled = gatewayHealth.webRtcEnabled ?? gatewayHealth.status === 'enabled';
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
    onAuthenticateGateway: loginGatewaySession,
    detail,
    connectionError,
    sessionWarning,
    autoReconnect,
    onCancelAutoReconnect: cancelAutoReconnect,
    devices,
    savedPasswordKeys,
    resolveDevicePassword,
    onChangeMode: setMode,
    onChangeField: setConnectionField,
    onClearSavedPassword: handleClearSavedPassword,
    onSwitchBlockedByFiles: hasDesktopFiles ? files.requestSwitch : undefined,
    onPrepareConnection: target => {
      if (target.mode !== 'id') return;
      const plan = routeQuality?.plan(target, webRtcMode, gatewayHealth.supportsRelayPreference === true, Date.now());
      preloadSessionTransport(target.peerId, target.forceRelay ?? forceRelay, {
        directWssUrl: target.directWssUrl, webRtcMode: plan?.webRtcMode ?? webRtcMode, gatewayWebRtcEnabled,
      });
    },
    onConnect: req => {
      if (!req?.fileTransfer) { void gateway.connectSession(req); return; }
      if (autoReconnect) cancelAutoReconnect();
      const target = { ...req };
      let authenticated = false;
      setFileSession(() => (retry = false) => ({
        ...openFileSocket(target, {
          webRtcMode,
          gatewayWebRtcEnabled,
          supportsRelayPreference: gatewayHealth.supportsRelayPreference,
          supportsFileBinary: gatewayHealth.supportsFileBinary,
          gatewayAuthRevision: savedDevices.gatewayAuthRevision,
          routeQuality,
          retry,
          gatewayTokenNeedsInput,
        }),
        onAuthenticated: (peer: PeerMessage) => {
          // Reconnecting this session must not replay the original remember-password choice.
          if (authenticated) return;
          authenticated = true;
          const { mode, peerId, idServer, relayServer, serverKey, forceRelay, host, port } = req;
          recordAuthenticatedDevice({
            target: { mode: mode === 'direct' ? 'direct' : 'id', peerId, idServer, relayServer, serverKey, forceRelay, host, port },
            directWssProfiles, directWssUrl: req.directWssUrl, password: req.password,
            remember: req.remember ?? false, peer,
          }, {
            setDevices: savedDevices.setDevices,
            setGatewayAuthenticated: savedDevices.setGatewayAuthenticated,
            rememberDevicePassword: savedDevices.rememberDevicePassword,
            clearSavedPassword: handleClearSavedPassword,
          });
        },
        onGatewayTokenRejected: gateway.rejectGatewayToken,
        onCredentialError: (error: ErrorPayload) => {
          // While locked, leave the error and retry action in the file session.
          if (!retryFileCredentials.current) return;
          setFileSession(null);
          retryFileCredentials.current(req, error);
        },
      }));
    },
    onDisconnect: gateway.disconnect,
    onDismissError: gateway.handleDismissError,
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
    if (serverSetup !== 'connect') {
      connectForm.releaseServerOverride();
      saveServerSettings(settings);
      setServerSetup(null);
      return;
    }
    // Both credential lookup and the gateway must see the newly committed WSS route.
    flushSync(() => {
      saveServerSettings(settings);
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
    <PanelErrorBoundary locale={locale} variant="dialog" onClose={closeServerDialog} resetKey={serverDialogOpen}>
      <IdServerModal
        locale={locale}
        idServer={idServer}
        relayServer={relayServer}
        serverKey={serverKey}
        forceRelay={forceRelay}
        directWssProfiles={directWssProfiles}
        source={serverSetup}
        isTouchLayout={isTouchLayout}
        onClose={closeServerDialog}
        onSave={saveServer}
      />
    </PanelErrorBoundary>
  );

  const vaultModal = vaultDialog && (
    <VaultModal
      locale={locale}
      mode={vaultDialog.mode}
      opener={vaultDialog.opener}
      onRemember={vaultDialog.onRemember}
      onSetup={vaultModalMode === 'migrate' && migration ? migration.migrateData : setupVault}
      onChangePassword={changeVaultPassword}
      onClose={() => setVaultDialog(null)}
    />
  );


  const sessionInactive = !sessionResuming && !autoReconnect && !fileSession && (phase === 'idle' || phase === 'error');
  const lockScreen = vaultStatus === 'unlocked' && sessionInactive ? lockVault : undefined;
  useIdlePwaUpdate(phase === 'idle' && sessionInactive && !settingsOpen &&
    !serverDialogOpen && !vaultModalMode && !connectForm.passwordPromptOpen &&
    !connectForm.serverChoice && !connectForm.hasUnsavedDraft && !gateway.releasedTarget);

  const closeSettings = () => {
    closeServerDialog();
    setSettingsOpen(false);
    requestAnimationFrame(() => settingsButton.current?.focus({ preventScroll: true }));
  };

  if (settingsOpen) {
    const settings = (
      <div className={isDesktop ? settingsClassName : 'rd-mobile-settings'}
        data-home-style={isDesktop ? activeHomeStyle : undefined}
        data-desktop-wallpaper={isDesktop ? activeWallpaper : undefined} data-input-scope="local" data-input-dialog>
      <PanelErrorBoundary locale={locale} variant="panel" onClose={closeSettings} resetKey={settingsSection}>
        <SettingsView
          canApplyUpdate={sessionInactive}
          locale={locale}
          localePreference={localePreference}
          theme={theme}
          homeStyle={homeStyle}
          desktopWallpaper={preferences.desktopWallpaper}
          onChangeDesktopWallpaper={preferences.changeDesktopWallpaper}
          displayPrefs={displayPrefs}
          section={settingsSection}
          initialAction={typeof settingsOpen === 'string' ? settingsOpen : undefined}
          directIpEnabled={directIpEnabled}
          webRtcMode={webRtcMode}
          directWssUrl={directWssUrl}
          gatewayHealth={gatewayHealth}
          idServer={idServer}
          hasServerSettings={Boolean(idServer.trim() || relayServer.trim() || serverKey.trim() || directWssUrl || forceRelay)}
          forceRelay={forceRelay}
          authRequired={authRequired}
          gatewayAuthenticated={gatewayAuthenticated}
          onAuthenticateGateway={loginGatewaySession}
          onLogoutGateway={logoutGatewaySession}
          migration={migration}
          vaultStatus={vaultStatus}
          vaultAutoLockMinutes={vaultAutoLockMinutes}
          onChangeVaultAutoLock={setVaultAutoLockMinutes}
          onOpenVaultModal={openVaultModal}
          onLockVault={lockScreen}
          onResetVault={() => {
            onResetVault();
            connectForm.clearDraft();
          }}
          touchMode={touchMode}
          isDesktop={isDesktop}
          isTouchLayout={isTouchLayout}
          savedPasswordCount={savedDevices.savedPasswordCount}
          modalOpen={serverDialogOpen || Boolean(vaultModalMode)}
          onChangeSection={setSettingsSection}
          onChangeLocale={preferences.changeLocale}
          onChangeTheme={preferences.changeTheme}
          onChangeHomeStyle={preferences.changeHomeStyle}
          onUpdateDisplayPrefs={onUpdateDisplayPrefs}
          onToggleDirectIp={() => {
            if (directIpEnabled && connectForm.activeMode === 'direct') connectForm.clearDraft();
            preferences.handleToggleDirectIp();
          }}
          onChangeWebRtcMode={preferences.setWebRtcMode}
          onToggleTouchMode={() => preferences.setTouchMode(prev => !prev)}
          onOpenServerDialog={() => setServerSetup('settings')}
          onClearAllSavedPasswords={savedDevices.handleClearAllSavedPasswords}
          onResetDefaults={() => {
            connectForm.clearDraft();
            onResetDefaults();
          }}
          onBack={closeSettings}
        />
      </PanelErrorBoundary>
      {serverDialog}
      {vaultModal}
      </div>
    );
    // Phone settings and their portaled menus keep the app's UI when the home style changes.
    return (
      <HomeStyleContext.Provider value={isDesktop ? activeHomeStyle : defaultHomeStyle}>
        <MobileSettingsContext.Provider value={isDesktop ? null : isTouchLayout ? 'touch' : 'keyboard'}>
          {settings}
        </MobileSettingsContext.Provider>
      </HomeStyleContext.Provider>
    );
  }

  const homeNotice = phase === 'idle' && sessionInactive &&
    !serverDialogOpen && !vaultModalMode && !connectForm.passwordPromptOpen && !connectForm.serverChoice && (
      <>
      <HomeNotice
        locale={locale}
        migration={migration}
        releasedTarget={hasDesktopFiles ? null : gateway.releasedTarget}
        onResume={connectForm.resumeDesktop}
        onDismissReleased={gateway.dismissReleasedTarget}
        onDismissStorageError={savedDevices.passwordStorageFailed ? () => savedDevices.setPasswordStorageFailed(false) : undefined}
        onDismissExpired={authRequired && savedDevices.gatewaySessionExpired ? savedDevices.dismissGatewayNotice : undefined}
        onOpenSettings={(section, intent) => {
          setSettingsSection(section);
          setSettingsOpen(intent ?? true);
        }}
      />
      <UpdateNotice locale={locale} />
      </>
    );

  return (
    <div
      className={shellClassName}
      data-home-style={activeHomeStyle}
      data-desktop-wallpaper={activeWallpaper}
      data-testid="connection-panel"
      data-input-scope="local"
      data-input-dialog
      onPointerDown={(e) => e.stopPropagation()}
    >
      <PanelErrorBoundary locale={locale} variant="panel" resetKey={activeHomeStyle}>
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
          onToggleFavorite={savedDevices.handleToggleFavorite}
          onRenameDevice={savedDevices.handleRenameDevice}
          onClearSavedPassword={handleClearSavedPassword}
          onRemoveDevice={savedDevices.handleRemoveDevice}
        />
      </PanelErrorBoundary>
      <ServerChoiceDialog model={connectForm} />
      {!vaultModal && <ConnectPasswordPrompt model={connectForm} desktopHome={inlineLogin} />}
      {serverDialog}
      {vaultModal}
    </div>
  );
}
