import { setServerWss, type WssProfiles } from '../lib/directWss/profiles';
import type { ConnectionTarget } from '../lib/devices';
import { recordIssue } from '../lib/errorLog';
import { defaultHomeStyle, parseHomeStyle, type HomeStyle } from '../lib/homeStyles';
import { persistUiPreferences, readUiPreferences } from '../lib/legacyStorage';
import { parseWebRtcMode, type WebRtcMode } from '../lib/webRtcMode';
import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import type { ConnectionField, ConnectionMode, ServerSettings } from '../types';
import { loadDisplayPrefs, type DisplayPrefs } from '../lib/displayPrefs';
import {
  defaultVault,
  EMPTY_VAULT_PROFILE,
  VAULT_AUTO_LOCK_OPTIONS,
  VAULT_DEFAULT_AUTO_LOCK_MINUTES,
  type VaultAutoLockMinutes,
  type VaultProfileContent,
} from '../lib/vault';
import {
  LOCALE_STORAGE_KEY,
  resolveEffectiveLocale,
  resolveLocalePreference,
  t,
  type LocalePreference,
} from '../lib/i18n';
import {
  applyDocumentTheme,
  loadSavedTheme,
  persistTheme,
  resolveEffectiveTheme,
  type ThemePreference,
} from '../lib/theme';

const HOME_STYLE_STORAGE_KEY = 'rd_web_home_style';

export type { HomeStyle } from '../lib/homeStyles';
export type SensitiveConnectionProfile = Omit<VaultProfileContent, 'devices'>;

/** Only strictly non-sensitive UI preferences are stored in plaintext localStorage. */
interface SavedUiPrefs {
  directIpEnabled?: boolean;
  webRtcMode?: WebRtcMode;
  touchMode?: boolean;
  vaultAutoLockMinutes?: VaultAutoLockMinutes;
}

function normalizeAutoLockMinutes(raw: unknown): VaultAutoLockMinutes {
  if (typeof raw === 'number' && (VAULT_AUTO_LOCK_OPTIONS as readonly number[]).includes(raw)) {
    return raw as VaultAutoLockMinutes;
  }
  return VAULT_DEFAULT_AUTO_LOCK_MINUTES;
}

function loadSavedUiPrefs(): SavedUiPrefs {
  try {
    const parsed = readUiPreferences();
    const result: SavedUiPrefs = {};
    if (typeof parsed.directIpEnabled === 'boolean') result.directIpEnabled = parsed.directIpEnabled;
    result.webRtcMode = parseWebRtcMode(parsed.webRtcMode, parsed.webRtcOptIn);
    if (typeof parsed.touchMode === 'boolean') result.touchMode = parsed.touchMode;
    if (parsed.vaultAutoLockMinutes !== undefined) {
      result.vaultAutoLockMinutes = normalizeAutoLockMinutes(parsed.vaultAutoLockMinutes);
    }
    return result;
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
    return {};
  }
}

function persistUiPrefs(prefs: SavedUiPrefs): void {
  try {
    persistUiPreferences(prefs);
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
  }
}

export function usePreferences(
  isCoarseDevice: boolean,
  onSensitiveProfileChange?: (profile: SensitiveConnectionProfile) => void,
) {
  const initialPrefs = useRef<SavedUiPrefs | null>(null);
  if (initialPrefs.current === null) {
    initialPrefs.current = loadSavedUiPrefs();
  }
  const prefs = initialPrefs.current;
  const onProfileChangeRef = useRef(onSensitiveProfileChange);
  onProfileChangeRef.current = onSensitiveProfileChange;

  // Non-sensitive UI preferences (persisted in plaintext localStorage).
  const [directIpEnabled, setDirectIpEnabledState] = useState<boolean>(Boolean(prefs.directIpEnabled));
  const [webRtcMode, setWebRtcModeState] = useState<WebRtcMode>(prefs.webRtcMode ?? 'auto');
  const [touchMode, setTouchModeState] = useState<boolean>(
    typeof prefs.touchMode === 'boolean' ? prefs.touchMode : isCoarseDevice,
  );
  const [vaultAutoLockMinutes, setVaultAutoLockMinutesState] = useState<VaultAutoLockMinutes>(
    normalizeAutoLockMinutes(prefs.vaultAutoLockMinutes),
  );
  const uiPrefsRef = useRef<SavedUiPrefs>({
    directIpEnabled: Boolean(prefs.directIpEnabled),
    webRtcMode,
    ...(typeof prefs.touchMode === 'boolean' ? { touchMode: prefs.touchMode } : {}),
    vaultAutoLockMinutes: normalizeAutoLockMinutes(prefs.vaultAutoLockMinutes),
  });

  // Sensitive connection settings: kept strictly in memory unless persisted via the unlocked Vault.
  const [profile, setProfile] = useState<SensitiveConnectionProfile>(() => {
    const unlocked = defaultVault.getUnlockedProfile();
    if (!unlocked) {
      return {
        mode: EMPTY_VAULT_PROFILE.mode,
        host: EMPTY_VAULT_PROFILE.host,
        port: EMPTY_VAULT_PROFILE.port,
        peerId: EMPTY_VAULT_PROFILE.peerId,
        idServer: EMPTY_VAULT_PROFILE.idServer,
        relayServer: EMPTY_VAULT_PROFILE.relayServer,
        serverKey: EMPTY_VAULT_PROFILE.serverKey,
        forceRelay: EMPTY_VAULT_PROFILE.forceRelay,
        directWssProfiles: EMPTY_VAULT_PROFILE.directWssProfiles,
      };
    }
    return {
      mode: unlocked.mode,
      host: unlocked.host,
      port: unlocked.port,
      peerId: unlocked.peerId,
      idServer: unlocked.idServer,
      relayServer: unlocked.relayServer,
      serverKey: unlocked.serverKey,
      forceRelay: unlocked.forceRelay,
      directWssProfiles: unlocked.directWssProfiles,
    };
  });
  const profileRef = useRef<SensitiveConnectionProfile>(profile);
  profileRef.current = profile;

  const updateSensitiveProfile = useCallback(
    (updater: (prev: SensitiveConnectionProfile) => SensitiveConnectionProfile, notify = true) => {
      const next = updater(profileRef.current);
      if (next === profileRef.current) return;
      profileRef.current = next;
      setProfile(next);
      if (notify) onProfileChangeRef.current?.(next);
    },
    [],
  );

  const setDirectIpEnabled = useCallback((next: SetStateAction<boolean>) => {
    const value = typeof next === 'function' ? next(Boolean(uiPrefsRef.current.directIpEnabled)) : next;
    uiPrefsRef.current = { ...uiPrefsRef.current, directIpEnabled: value };
    setDirectIpEnabledState(value);
    persistUiPrefs(uiPrefsRef.current);
  }, []);

  const setWebRtcMode = useCallback((value: WebRtcMode) => {
    uiPrefsRef.current = { ...uiPrefsRef.current, webRtcMode: value };
    setWebRtcModeState(value);
    persistUiPrefs(uiPrefsRef.current);
  }, []);

  const setTouchMode = useCallback((next: SetStateAction<boolean>) => {
    const current = typeof uiPrefsRef.current.touchMode === 'boolean'
      ? uiPrefsRef.current.touchMode
      : isCoarseDevice;
    const value = typeof next === 'function' ? next(current) : next;
    uiPrefsRef.current = { ...uiPrefsRef.current, touchMode: value };
    setTouchModeState(value);
    persistUiPrefs(uiPrefsRef.current);
  }, [isCoarseDevice]);

  const setVaultAutoLockMinutes = useCallback((minutes: VaultAutoLockMinutes) => {
    const value = normalizeAutoLockMinutes(minutes);
    uiPrefsRef.current = { ...uiPrefsRef.current, vaultAutoLockMinutes: value };
    setVaultAutoLockMinutesState(value);
    persistUiPrefs(uiPrefsRef.current);
  }, []);

  const setMode = useCallback((next: SetStateAction<ConnectionMode>) => {
    updateSensitiveProfile(prev => {
      const value = typeof next === 'function' ? next(prev.mode) : next;
      return value === prev.mode ? prev : { ...prev, mode: value };
    });
  }, [updateSensitiveProfile]);

  // The same inputs search device names. Keep all typing out of the vault, even
  // when saving unrelated settings or a favorite while the search is open.
  const [draft, setDraft] = useState<Partial<Record<ConnectionField, string>>>({});
  function setConnectionField(field: ConnectionField, value: string) {
    setDraft(previous => ({ ...previous, [field]: value }));
    if (!value && field === 'host') {
      updateSensitiveProfile(prev => ({ ...prev, host: '', port: EMPTY_VAULT_PROFILE.port }));
    } else if (!value && field === 'peerId') {
      updateSensitiveProfile(prev => prev.peerId ? { ...prev, peerId: '' } : prev);
    }
  }

  const setForceRelay = useCallback((next: SetStateAction<boolean>) => {
    updateSensitiveProfile(prev => {
      const value = typeof next === 'function' ? next(prev.forceRelay) : next;
      return value === prev.forceRelay ? prev : { ...prev, forceRelay: value };
    });
  }, [updateSensitiveProfile]);

  // Commit the authenticated target as one profile so no intermediate server/key pair is persisted.
  const applyAuthenticatedDevice = (device: ConnectionTarget) => {
    setDraft(prev => device.mode === 'id' ? { host: prev.host, port: prev.port } : { peerId: prev.peerId });
    if (device.mode === 'direct' && !uiPrefsRef.current.directIpEnabled) setDirectIpEnabled(true);
    updateSensitiveProfile(prev => {
      const fields = device.mode === 'id' ? {
        mode: device.mode,
        peerId: device.peerId || prev.peerId,
        idServer: device.idServer || prev.idServer,
        relayServer: device.relayServer ?? prev.relayServer,
        serverKey: device.serverKey ?? prev.serverKey,
        forceRelay: device.forceRelay ?? prev.forceRelay,
      } : {
        mode: device.mode,
        host: device.host || prev.host,
        port: device.port || prev.port,
      };
      return Object.entries(fields).every(([key, value]) => prev[key as keyof ConnectionTarget] === value)
        ? prev : { ...prev, ...fields };
    });
  };

  const saveServerSettings = useCallback((settings: ServerSettings) => {
    updateSensitiveProfile(prev => ({
      ...prev,
      idServer: settings.idServer,
      relayServer: settings.relayServer,
      serverKey: settings.serverKey,
      forceRelay: settings.forceRelay,
      directWssProfiles: setServerWss(prev.directWssProfiles, settings, settings.directWssUrl),
    }));
  }, [updateSensitiveProfile]);

  const applySensitiveProfile = useCallback((next: SensitiveConnectionProfile) => {
    // Creating a vault from the remember-password prompt must preserve the open form.
    updateSensitiveProfile(() => ({
      mode: uiPrefsRef.current.directIpEnabled && next.mode === 'direct' ? 'direct' : 'id',
      host: next.host,
      port: next.port,
      peerId: next.peerId,
      idServer: next.idServer,
      relayServer: next.relayServer,
      serverKey: next.serverKey,
      forceRelay: next.forceRelay,
      directWssProfiles: next.directWssProfiles,
    }), false);
  }, [updateSensitiveProfile]);

  const clearSensitiveProfile = useCallback(() => {
    setDraft({});
    updateSensitiveProfile(() => ({
      mode: EMPTY_VAULT_PROFILE.mode,
      host: EMPTY_VAULT_PROFILE.host,
      port: EMPTY_VAULT_PROFILE.port,
      peerId: EMPTY_VAULT_PROFILE.peerId,
      idServer: EMPTY_VAULT_PROFILE.idServer,
      relayServer: EMPTY_VAULT_PROFILE.relayServer,
      serverKey: EMPTY_VAULT_PROFILE.serverKey,
      forceRelay: EMPTY_VAULT_PROFILE.forceRelay,
      directWssProfiles: EMPTY_VAULT_PROFILE.directWssProfiles,
    }), false);
  }, [updateSensitiveProfile]);

  const handleToggleDirectIp = useCallback(() => {
    const next = !uiPrefsRef.current.directIpEnabled;
    setDirectIpEnabled(next);
    if (!next) {
      setMode('id');
    }
  }, [setDirectIpEnabled, setMode]);

  // Bilingual UI locale preference ('default' follows browser language, or explicit 'zh'/'en')
  const [localePreference, setLocalePreference] = useState<LocalePreference>(() => {
    try {
      return resolveLocalePreference(window.localStorage.getItem(LOCALE_STORAGE_KEY));
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
      return 'default';
    }
  });

  const [browserLanguage, setBrowserLanguage] = useState(() =>
    typeof navigator === 'undefined' ? null : navigator.language,
  );
  const locale = resolveEffectiveLocale(localePreference, browserLanguage);

  useEffect(() => {
    const sync = () => setBrowserLanguage(navigator.language);
    window.addEventListener('languagechange', sync);
    return () => window.removeEventListener('languagechange', sync);
  }, []);

  const changeLocale = useCallback((next: LocalePreference) => {
    setLocalePreference(next);
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    document.title = t(locale, 'appTitle');
    const description = t(locale, 'appDescription');
    document.querySelector('meta[name="description"]')?.setAttribute('content', description);
    document.querySelector('meta[property="og:title"]')?.setAttribute('content', document.title);
    document.querySelector('meta[property="og:description"]')?.setAttribute('content', description);
    document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute('content', t(locale, 'appShortTitle'));
    const manifest = document.querySelector('link[rel="manifest"]');
    const manifestPath = locale === 'zh' ? '/manifest.zh-CN.webmanifest' : '/manifest.webmanifest';
    if (manifest && manifest.getAttribute('href') !== manifestPath) manifest.setAttribute('href', manifestPath);
  }, [locale]);

  // Keep the document canvas and browser chrome in sync with the app theme.
  const [theme, setTheme] = useState<ThemePreference>(() => loadSavedTheme());

  const changeTheme = useCallback((next: ThemePreference) => {
    setTheme(next);
    persistTheme(next);
  }, []);

  const [homeStyle, setHomeStyle] = useState<HomeStyle>(() => {
    try {
      return parseHomeStyle(window.localStorage.getItem(HOME_STYLE_STORAGE_KEY));
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
      return defaultHomeStyle;
    }
  });

  const changeHomeStyle = useCallback((next: HomeStyle) => {
    setHomeStyle(next);
    try {
      window.localStorage.setItem(HOME_STYLE_STORAGE_KEY, next);
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
    }
  }, []);

  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const apply = () => {
      applyDocumentTheme(resolveEffectiveTheme(theme, Boolean(mq?.matches)));
    };
    apply();
    if (theme === 'system' && mq) {
      mq.addEventListener?.('change', apply);
      return () => mq.removeEventListener?.('change', apply);
    }
  }, [theme]);

  // Display preferences (persisted locally & wired end-to-end to view, quality, codec, and input)
  const [displayPrefs, setDisplayPrefs] = useState<DisplayPrefs>(() => loadDisplayPrefs(isCoarseDevice));
  const displayPrefsRef = useRef(displayPrefs);
  displayPrefsRef.current = displayPrefs;

  const effectiveMode: ConnectionMode = directIpEnabled && profile.mode === 'direct' ? 'direct' : 'id';

  function resetDefaults() {
    setTouchMode(isCoarseDevice);
    changeTheme('system');
    changeHomeStyle(defaultHomeStyle);
    changeLocale('default');
    setDirectIpEnabled(false);
    setMode('id');
    setForceRelay(false);
    setWebRtcMode('auto');
    try {
      window.localStorage.removeItem('rd_web_home_layout');
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
    }
  }

  return {
    resetDefaults,
    directIpEnabled,
    setDirectIpEnabled,
    mode: effectiveMode,
    setMode,
    host: draft.host ?? profile.host,
    port: draft.port ?? profile.port,
    peerId: draft.peerId ?? profile.peerId,
    setConnectionField,
    idServer: profile.idServer,
    relayServer: profile.relayServer,
    serverKey: profile.serverKey,
    forceRelay: profile.forceRelay,
    setForceRelay,
    webRtcMode,
    setWebRtcMode,
    directWssProfiles: profile.directWssProfiles,
    saveServerSettings,
    touchMode,
    setTouchMode,
    vaultAutoLockMinutes,
    setVaultAutoLockMinutes,
    handleToggleDirectIp,
    localePreference,
    locale,
    changeLocale,
    theme,
    changeTheme,
    homeStyle,
    changeHomeStyle,
    displayPrefs,
    setDisplayPrefs,
    displayPrefsRef,
    profileRef,
    applyAuthenticatedDevice,
    applySensitiveProfile,
    clearSensitiveProfile,
  };
}
