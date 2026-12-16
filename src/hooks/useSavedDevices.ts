import { recordIssue } from '../lib/errorLog';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  loadSavedDevices,
  persistSavedDevices,
  removeDevice,
  renameDeviceAlias,
  toggleFavoriteDevice,
  type SavedDevice,
} from '../lib/devices';
import {
  clearAllDevicePasswords,
  clearLegacyPasswordStorage,
  restoreDevicePasswords,
  persistDevicePassword,
  forgetDevicePassword,
  PASSWORD_STORAGE_PREFIX,
  removeSavedPassword,
  setSavedPassword,
  type SavedPasswordMap,
} from '../lib/passwords';
import { loginGateway, logoutGateway, type GatewayLoginResult } from '../lib/gatewayAuth';

export function useSavedDevices() {
  // Gateway session authentication state (backed by HttpOnly cookie on the server; JS never stores the raw token).
  const [gatewayAuthenticated, setGatewayAuthenticated] = useState(true);
  const [gatewayTokenRejected, setGatewayTokenRejected] = useState(false);

  const loginGatewaySession = useCallback(async (token: string, signal?: AbortSignal): Promise<GatewayLoginResult> => {
    const result = await loginGateway(token, signal);
    if (signal?.aborted) return { ok: false, authenticated: false };
    if (result.ok) {
      setGatewayAuthenticated(true);
      setGatewayTokenRejected(false);
    } else if (result.error?.code === 'GATEWAY_TOKEN_INVALID') {
      setGatewayAuthenticated(false);
      setGatewayTokenRejected(true);
    }
    return result;
  }, []);

  const logoutGatewaySession = useCallback(async (): Promise<boolean> => {
    const ok = await logoutGateway();
    if (ok) {
      setGatewayAuthenticated(false);
      setGatewayTokenRejected(false);
    }
    return ok;
  }, []);

  const [devices, setDevices] = useState<SavedDevice[]>(() => loadSavedDevices());

  useEffect(() => {
    persistSavedDevices(devices);
  }, [devices]);

  const [savedPasswords, setSavedPasswords] = useState<SavedPasswordMap>({});
  const savedPasswordsRef = useRef(savedPasswords);
  savedPasswordsRef.current = savedPasswords;
  const passwordWrites = useRef(new Map<string, symbol>());
  const passwordMutation = useRef(0);
  const [passwordsReady, setPasswordsReady] = useState(false);
  const [passwordStorageFailed, setPasswordStorageFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let revision = 0;
    const restore = async () => {
      const current = ++revision;
      const mutation = passwordMutation.current;
      try {
        const { passwords: saved, hasFailures } = await restoreDevicePasswords();
        if (active && current === revision && passwordMutation.current !== mutation) {
          void restore();
          return;
        }
        if (active && current === revision) {
          if (hasFailures) {
            void recordIssue('logCredentials');
            setPasswordStorageFailed(true);
          }
          setSavedPasswords(previous => {
            for (const key of passwordWrites.current.keys()) {
              if (previous[key]) saved[key] = previous[key];
              else delete saved[key];
            }
            return saved;
          });
        }
      } catch (error) {
        void recordIssue('logCredentials', error);
        if (active && current === revision) setPasswordStorageFailed(true);
      } finally {
        if (active && current === revision) setPasswordsReady(true);
      }
    };
    const storageChanged = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(PASSWORD_STORAGE_PREFIX)) void restore();
    };
    clearLegacyPasswordStorage();
    void restore();
    window.addEventListener('storage', storageChanged);
    return () => {
      active = false;
      window.removeEventListener('storage', storageChanged);
    };
  }, []);

  const handleClearSavedPassword = useCallback((key: string, rejectedPassword?: string) => {
    // A failed one-off password must not erase another password, including one updated in another tab.
    if (rejectedPassword !== undefined && (!rejectedPassword || savedPasswordsRef.current[key] !== rejectedPassword)) return;
    passwordMutation.current++;
    passwordWrites.current.delete(key);
    setSavedPasswords(previous => removeSavedPassword(previous, key));
    try {
      forgetDevicePassword(key);
    } catch (error) {
      void recordIssue('logCredentials', error);
      setPasswordStorageFailed(true);
    }
  }, []);

  const handleClearAllSavedPasswords = useCallback(() => {
    passwordMutation.current++;
    passwordWrites.current.clear();
    setSavedPasswords({});
    try {
      clearAllDevicePasswords();
    } catch (error) {
      void recordIssue('logCredentials', error);
      setPasswordStorageFailed(true);
    }
  }, []);

  const rememberDevicePassword = useCallback((key: string, password: string) => {
    const write = Symbol();
    passwordMutation.current++;
    passwordWrites.current.set(key, write);
    setSavedPasswords(previous => setSavedPassword(previous, key, password));
    const current = () => passwordWrites.current.get(key) === write;
    void persistDevicePassword(key, password, current).catch(error => {
      void recordIssue('logCredentials', error);
      if (current()) setPasswordStorageFailed(true);
    }).finally(() => {
      if (current()) {
        passwordWrites.current.delete(key);
        passwordMutation.current++;
      }
    });
  }, []);

  const handleToggleFavorite = useCallback((key: string) => {
    setDevices((prev) => toggleFavoriteDevice(prev, key));
  }, []);

  const handleRenameDevice = useCallback((key: string, alias: string) => {
    setDevices((prev) => renameDeviceAlias(prev, key, alias));
  }, []);

  const handleRemoveDevice = useCallback((key: string) => {
    setDevices((prev) => removeDevice(prev, key));
    handleClearSavedPassword(key);
    for (const stored of Object.keys(savedPasswords)) {
      if (stored === key + ':gateway' || stored.startsWith(key + ':wss:')) handleClearSavedPassword(stored);
    }
  }, [handleClearSavedPassword, savedPasswords]);

  return {
    gatewayAuthenticated,
    setGatewayAuthenticated,
    gatewayTokenRejected,
    setGatewayTokenRejected,
    loginGatewaySession,
    logoutGatewaySession,
    devices,
    setDevices,
    savedPasswords,
    passwordsReady,
    passwordStorageFailed,
    setPasswordStorageFailed,
    handleClearSavedPassword,
    handleClearAllSavedPasswords,
    rememberDevicePassword,
    handleToggleFavorite,
    handleRenameDevice,
    handleRemoveDevice,
  };
}
