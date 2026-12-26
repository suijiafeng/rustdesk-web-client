import { recordIssue } from '../lib/errorLog';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type SetStateAction } from 'react';
import {
  removeDevice,
  renameDeviceAlias,
  toggleFavoriteDevice,
  type SavedDevice,
} from '../lib/devices';
import {
  fetchGatewayAuthStatus,
  loginGateway,
  logoutGateway,
  type GatewayLoginOptions,
  type GatewayLoginResult,
} from '../lib/gatewayAuth';
import { detectLegacyStorage, readLegacyData, readLegacyGatewayToken } from '../lib/legacyStorage';
import type { SavedPasswordKeys } from '../lib/passwords';
import {
  defaultVault,
  EMPTY_VAULT_PROFILE,
  mergeLegacyProfile,
  VAULT_DEFAULT_AUTO_LOCK_MINUTES,
  VAULT_STORAGE_KEY,
  VaultError,
  type VaultAutoLockMinutes,
  type VaultManager,
  type VaultProfileContent,
  type VaultStatus,
  type VaultUnlockResult,
} from '../lib/vault';
import type { SensitiveConnectionProfile } from './usePreferences';

export interface UseSavedDevicesOptions {
  vault?: VaultManager;
  getSensitiveProfile?: () => SensitiveConnectionProfile;
  applySensitiveProfile?: (profile: SensitiveConnectionProfile) => void;
  clearSensitiveProfile?: () => void;
  autoLockMinutes?: VaultAutoLockMinutes;
  autoLockPaused?: boolean;
  onVaultLocked?: (reason: 'lock' | 'reset') => void;
}

const EMPTY_PASSWORD_KEYS: SavedPasswordKeys = new Set<string>();

export function useSavedDevices(options: UseSavedDevicesOptions = {}) {
  const vault = options.vault ?? defaultVault;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  // Gateway session authentication state (backed by HttpOnly cookie on the server; JS never stores the raw token).
  const [gatewaySession, setGatewaySession] = useState<'anonymous' | 'authenticated' | 'expired'>('anonymous');
  const [gatewayAuthUnknown, setGatewayAuthUnknown] = useState(false);
  const [gatewayTokenRejected, setGatewayTokenRejected] = useState(false);
  const gatewayAuthenticated = gatewaySession === 'authenticated';
  const gatewayAuthRevision = useRef(0);
  const setGatewayAuthenticated = useCallback((authenticated: boolean | null, reason: 'rejected' | 'reset' = 'rejected') => {
    // A failed status request says nothing about the validity of the cookie.
    setGatewayAuthUnknown(authenticated === null);
    if (authenticated === null) return;
    gatewayAuthRevision.current++;
    if (authenticated) setGatewayTokenRejected(false);
    setGatewaySession(previous => {
      if (authenticated) return 'authenticated';
      return reason === 'rejected' && previous !== 'anonymous' ? 'expired' : 'anonymous';
    });
  }, []);
  const [legacy, setLegacy] = useState(detectLegacyStorage);
  const [dismissed, setDismissed] = useState({ general: false, network: false });
  const [storageDismissed, setStorageDismissed] = useState(false);
  const [cleanupWarning, setCleanupWarning] = useState<'general' | 'network' | null>(null);

  async function finishImport(section: 'general' | 'network', cleanup: () => Promise<void>, partial = false) {
    try {
      await cleanup();
      setCleanupWarning(previous => partial ? section : previous === section ? null : previous);
    } catch {
      // An import remains successful even if the source changed or cleanup was blocked.
      setCleanupWarning(section);
    }
  }

  async function loginGatewaySession(token: string, options?: GatewayLoginOptions): Promise<GatewayLoginResult> {
    const result = await loginGateway(token, options);
    if (options?.signal?.aborted) return { ok: false, authenticated: false };
    if (result.ok) {
      setGatewayAuthenticated(true);
    } else if (result.error?.code === 'GATEWAY_TOKEN_INVALID') {
      setGatewayAuthenticated(false, 'reset');
      setGatewayTokenRejected(true);
    }
    return result;
  }

  async function logoutGatewaySession(): Promise<boolean> {
    const ok = await logoutGateway();
    if (ok) {
      setGatewayAuthenticated(false, 'reset');
      setGatewayTokenRejected(false);
    }
    return ok;
  }

  async function loginWithLegacyToken(remember = false): Promise<GatewayLoginResult> {
    const signal = AbortSignal.timeout(15_000);
    try {
      const source = await readLegacyGatewayToken();
      const login = await loginGateway(source.token, { remember: remember === true, signal });
      if (!login.ok) return login;
      // Only discard the old credential after the same browser sends back a valid cookie.
      const status = await fetchGatewayAuthStatus(signal).catch(() => null);
      if (!status?.authRequired || !status.authenticated) {
        return { ok: false, authenticated: false, error: { code: 'GATEWAY_UNAVAILABLE', stage: 'admission', detail: '' } };
      }
      setGatewayAuthenticated(true);
      await finishImport('network', source.cleanup);
      return login;
    } finally {
      setLegacy(detectLegacyStorage());
    }
  }

  const [vaultStatus, setVaultStatus] = useState<VaultStatus>(() => vault.getStatus());
  const [externalResetVersion, setExternalResetVersion] = useState(0);
  const vaultStatusRef = useRef<VaultStatus>(vaultStatus);
  vaultStatusRef.current = vaultStatus;

  const [devices, setDevicesState] = useState<SavedDevice[]>(() => vault.getUnlockedProfile()?.devices ?? []);
  const devicesRef = useRef<SavedDevice[]>(devices);
  devicesRef.current = devices;

  // React state tracks which devices have credentials. Passwords stay in the vault.
  const [savedPasswordKeys, setSavedPasswordKeys] = useState<SavedPasswordKeys>(() =>
    vault.getStatus() === 'unlocked' ? vault.getPasswordKeys() : EMPTY_PASSWORD_KEYS,
  );
  const [passwordStorageFailed, setPasswordStorageFailed] = useState(false);

  function buildProfileContent(
    overrideProfile?: SensitiveConnectionProfile,
    overrideDevices?: SavedDevice[],
  ): VaultProfileContent {
    return {
      ...(overrideProfile ?? optionsRef.current.getSensitiveProfile?.() ?? EMPTY_VAULT_PROFILE),
      devices: overrideDevices ?? devicesRef.current,
    };
  }

  const wipeInMemorySensitiveState = useCallback(() => {
    devicesRef.current = [];
    setDevicesState([]);
    setSavedPasswordKeys(EMPTY_PASSWORD_KEYS);
    optionsRef.current.clearSensitiveProfile?.();
  }, []);

  // A local write can discover another snapshot before (or without) a storage event.
  const syncVault = useCallback((removed = false) => {
    const previous = vaultStatusRef.current;
    const next = vault.syncExternalChange();
    const reset = next === 'unconfigured' ? previous !== 'unconfigured' : removed && next === 'locked';
    if (next === previous && !reset) return;
    vaultStatusRef.current = next;
    setVaultStatus(next);
    if (next === 'unlocked') return;
    wipeInMemorySensitiveState();
    setPasswordStorageFailed(false);
    // A reset can skip the lock screen entirely. Discard pending prompts and native inputs too.
    if (reset) setExternalResetVersion(version => version + 1);
    optionsRef.current.onVaultLocked?.(reset ? 'reset' : 'lock');
  }, [vault, wipeInMemorySensitiveState]);

  const lockVault = useCallback(() => {
    vault.lock();
    syncVault();
  }, [vault, syncVault]);

  function isUnlocked() {
    if (vault.getStatus() === 'unlocked') return true;
    if (vaultStatusRef.current === 'unlocked') syncVault();
    return false;
  }

  function reportVaultFailure(error: unknown) {
    if (error instanceof VaultError && ['CHANGED', 'LOCKED', 'UNCONFIGURED'].includes(error.code)) {
      syncVault();
      return;
    }
    void recordIssue('logCredentials', error);
    setPasswordStorageFailed(true);
  }

  function rethrowVaultError(error: unknown): never {
    syncVault();
    throw error;
  }

  function persistProfileToVault(profileOverride?: SensitiveConnectionProfile, devicesOverride?: SavedDevice[]) {
    if (!isUnlocked()) return;
    void vault.saveProfile(buildProfileContent(profileOverride, devicesOverride))
      .then(() => setPasswordStorageFailed(false), reportVaultFailure);
  }

  function setDevices(next: SetStateAction<SavedDevice[]>) {
    if (vaultStatusRef.current === 'locked') return;
    const updated = typeof next === 'function' ? next(devicesRef.current) : next;
    if (updated === devicesRef.current) return;
    devicesRef.current = updated;
    setDevicesState(updated);
    persistProfileToVault(undefined, updated);
  }

  function applyVault(result: VaultUnlockResult) {
    vaultStatusRef.current = 'unlocked';
    setVaultStatus('unlocked');
    devicesRef.current = result.profile.devices;
    setDevicesState(result.profile.devices);
    setSavedPasswordKeys(result.passwordKeys);
    setPasswordStorageFailed(false);
    const { devices: _devices, ...connectionProfile } = result.profile;
    optionsRef.current.applySensitiveProfile?.(connectionProfile);
  }

  async function setupVault(masterPassword: string) {
    applyVault(await vault.setup(masterPassword, buildProfileContent()).catch(rethrowVaultError));
  }

  async function unlockVault(masterPassword: string) {
    applyVault(await vault.unlock(masterPassword).catch(rethrowVaultError));
  }

  async function migrateLegacyData(masterPassword?: string) {
    try {
      const generation = vault.getLockGeneration();
      const source = await readLegacyData();
      if (generation !== vault.getLockGeneration()) throw new VaultError('LOCKED', 'Vault was locked during migration.');
      const importing = masterPassword === undefined
        ? vault.importLegacy(source.profile, source.passwords)
        : vault.setup(masterPassword, mergeLegacyProfile(buildProfileContent(), source.profile), source.passwords);
      applyVault(await importing.catch(rethrowVaultError));
      // The encrypted record has been read back and verified. Cleanup also checks the source snapshot.
      await finishImport('general', source.cleanup, source.partial);
    } finally {
      setLegacy(detectLegacyStorage());
    }
  }

  async function changeVaultPassword(currentPassword: string, newPassword: string) {
    await vault.changeMasterPassword(currentPassword, newPassword).catch(rethrowVaultError);
    setPasswordStorageFailed(false);
  }

  function resetVault() {
    vault.destroy();
    wipeInMemorySensitiveState();
    vaultStatusRef.current = 'unconfigured';
    setVaultStatus('unconfigured');
    setPasswordStorageFailed(false);
    optionsRef.current.onVaultLocked?.('reset');
  }

  async function resolveDevicePassword(deviceKey: string): Promise<string> {
    if (!deviceKey || !isUnlocked()) return '';
    try {
      return await vault.readPassword(deviceKey);
    } catch (error) {
      reportVaultFailure(error);
      return '';
    }
  }

  function applyPasswordKeys(keys: SavedPasswordKeys | null) {
    if (!keys || !isUnlocked()) return;
    setSavedPasswordKeys(keys);
    setPasswordStorageFailed(false);
  }

  function rememberDevicePassword(deviceKey: string, password: string) {
    if (!deviceKey || !password || !isUnlocked()) return;
    void vault.writePassword(deviceKey, password, buildProfileContent())
      .then(applyPasswordKeys, reportVaultFailure);
  }

  function handleClearSavedPassword(deviceKey: string, rejectedPassword?: string) {
    if (!deviceKey || rejectedPassword === '' || !isUnlocked()) return;
    void vault.deletePassword(deviceKey, buildProfileContent(), rejectedPassword)
      .then(applyPasswordKeys, reportVaultFailure);
  }

  async function handleClearAllSavedPasswords() {
    const keys = await vault.clearPasswords(buildProfileContent()).catch(rethrowVaultError);
    applyPasswordKeys(keys);
  }

  function handleToggleFavorite(key: string) {
    setDevices((prev) => toggleFavoriteDevice(prev, key));
  }

  function handleRenameDevice(key: string, alias: string) {
    setDevices((prev) => renameDeviceAlias(prev, key, alias));
  }

  function handleRemoveDevice(key: string) {
    setDevices((prev) => removeDevice(prev, key));
    handleClearSavedPassword(key);
    for (const stored of vault.getPasswordKeys('cleanup')) {
      if (stored === key + ':gateway' || stored.startsWith(key + ':wss:')) {
        handleClearSavedPassword(stored);
      }
    }
  }

  // Read the current record, not a possibly outdated value from a queued storage event.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (event.key === null || event.key.startsWith('rd_web_')) setLegacy(detectLegacyStorage());
      if (event.key !== null && event.key !== VAULT_STORAGE_KEY) return;
      syncVault(event.key === null || (event.oldValue !== null && event.newValue === null));
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) syncVault();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [syncVault]);

  // Arm idle tracking in the same commit that restores the unlocked UI so a
  // visibility change immediately after unlock cannot miss the idle check.
  const autoLockMinutes = options.autoLockMinutes ?? VAULT_DEFAULT_AUTO_LOCK_MINUTES;
  const autoLockPaused = options.autoLockPaused ?? false;
  useLayoutEffect(() => {
    if (vaultStatus !== 'unlocked' || autoLockMinutes <= 0 || autoLockPaused) return;
    const timeoutMs = autoLockMinutes * 60_000;
    let lastActivity = Date.now();
    const markActivity = () => {
      lastActivity = Date.now();
    };
    const checkIdle = () => {
      if (Date.now() - lastActivity >= timeoutMs) {
        lockVault();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') checkIdle();
    };
    const timer = window.setInterval(checkIdle, 15_000);
    // Capture activity before the shell or a dialog stops propagation.
    const activityOptions = { capture: true, passive: true };
    window.addEventListener('pointerdown', markActivity, activityOptions);
    window.addEventListener('keydown', markActivity, activityOptions);
    window.addEventListener('touchstart', markActivity, activityOptions);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pointerdown', markActivity, activityOptions);
      window.removeEventListener('keydown', markActivity, activityOptions);
      window.removeEventListener('touchstart', markActivity, activityOptions);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [vaultStatus, autoLockMinutes, autoLockPaused, lockVault]);

  return {
    migration: {
      ...legacy,
      cleanupWarning,
      showStorageNotice: legacy.unavailable && !storageDismissed,
      dismissStorageNotice: () => setStorageDismissed(true),
      dismissCleanupWarning: () => {
        if (cleanupWarning) setDismissed(previous => ({ ...previous, [cleanupWarning]: true }));
        setCleanupWarning(null);
      },
      showDataNotice: !legacy.unavailable && legacy.hasData && !dismissed.general,
      showTokenNotice: !legacy.unavailable && legacy.hasGatewayToken && !dismissed.network,
      dismissNotice: (section?: 'general' | 'network') => {
        setDismissed(previous => section ? { ...previous, [section]: true } : { general: true, network: true });
      },
      refresh: (section: 'general' | 'network') => {
        setLegacy(detectLegacyStorage());
        setCleanupWarning(previous => previous === section ? null : previous);
      },
      migrateData: migrateLegacyData,
      login: loginWithLegacyToken,
    },
    gatewayAuthenticated,
    gatewayAuthUnknown,
    gatewaySessionExpired: gatewaySession === 'expired',
    dismissGatewayNotice: () => setGatewaySession(previous => previous === 'expired' ? 'anonymous' : previous),
    gatewayAuthRevision,
    setGatewayAuthenticated,
    gatewayTokenRejected,
    setGatewayTokenRejected,
    loginGatewaySession,
    logoutGatewaySession,
    vaultStatus,
    externalResetVersion,
    setupVault,
    unlockVault,
    lockVault,
    changeVaultPassword,
    resetVault,
    persistProfileToVault,
    devices,
    devicesRef,
    setDevices,
    savedPasswordKeys,
    savedPasswordCount: vault.storedPasswordCount,
    passwordStorageFailed,
    setPasswordStorageFailed,
    resolveDevicePassword,
    rememberDevicePassword,
    handleClearSavedPassword,
    handleClearAllSavedPasswords,
    handleToggleFavorite,
    handleRenameDevice,
    handleRemoveDevice,
  };
}

export type LegacyMigration = ReturnType<typeof useSavedDevices>['migration'];
