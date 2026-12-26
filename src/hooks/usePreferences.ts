import { setServerWss } from '../lib/directWss/profiles';
import type { ConnectionTarget } from '../lib/devices';
import { recordIssue } from '../lib/errorLog';
import {
  defaultHomeStyle, parseHomeStyle, parseWallpaper, type DesktopWallpaper, type HomeStyle,
} from '../lib/homeStyles';
import { persistUiPreferences, readUiPreferences, UI_PREFS_STORAGE_KEYS } from '../lib/legacyStorage';
import { parseWebRtcMode, type WebRtcMode } from '../lib/webRtcMode';
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type SetStateAction } from 'react';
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
  desktopWallpaper?: DesktopWallpaper;
  directIpEnabled: boolean;
  webRtcMode: WebRtcMode;
  touchMode?: boolean;
  vaultAutoLockMinutes: VaultAutoLockMinutes;
}

function normalizeAutoLockMinutes(raw: unknown): VaultAutoLockMinutes {
  if (typeof raw === 'number' && (VAULT_AUTO_LOCK_OPTIONS as readonly number[]).includes(raw)) {
    return raw as VaultAutoLockMinutes;
  }
  return VAULT_DEFAULT_AUTO_LOCK_MINUTES;
}

function loadSavedUiPrefs(homeStyle: HomeStyle): SavedUiPrefs {
  let parsed: Record<string, unknown> = {};
  let desktopWallpaper: DesktopWallpaper | undefined;
  try {
    parsed = readUiPreferences();
    desktopWallpaper = parseWallpaper(parsed.desktopWallpaper);
    if ('windowsWallpaper' in parsed || 'macosWallpaper' in parsed) {
      // Migrate once so switching styles before the next reload cannot change the choice.
      const windows = parseWallpaper(parsed.windowsWallpaper);
      const macos = parseWallpaper(parsed.macosWallpaper);
      desktopWallpaper ??= homeStyle === 'macos' ? macos ?? windows : windows ?? macos;
      persistUiPreferences({ desktopWallpaper, windowsWallpaper: undefined, macosWallpaper: undefined });
    }
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
  }
  return {
    desktopWallpaper,
    directIpEnabled: parsed.directIpEnabled === true,
    webRtcMode: parseWebRtcMode(parsed.webRtcMode, parsed.webRtcOptIn),
    ...(typeof parsed.touchMode === 'boolean' && { touchMode: parsed.touchMode }),
    vaultAutoLockMinutes: normalizeAutoLockMinutes(parsed.vaultAutoLockMinutes),
  };
}

function connectionProfile(profile: SensitiveConnectionProfile): SensitiveConnectionProfile {
  const { mode, host, port, peerId, idServer, relayServer, serverKey, forceRelay, directWssProfiles } = profile;
  return { mode, host, port, peerId, idServer, relayServer, serverKey, forceRelay, directWssProfiles };
}

function subscribeLanguageChange(sync: () => void) {
  window.addEventListener('languagechange', sync);
  return () => window.removeEventListener('languagechange', sync);
}

function browserLanguage(): string | null {
  return typeof navigator === 'undefined' ? null : navigator.language;
}

export function usePreferences(
  isCoarseDevice: boolean,
  onSensitiveProfileChange?: (profile: SensitiveConnectionProfile) => void,
) {
  const [homeStyle, setHomeStyle] = useState<HomeStyle>(() => {
    try {
      return parseHomeStyle(window.localStorage.getItem(HOME_STYLE_STORAGE_KEY));
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
      return defaultHomeStyle;
    }
  });
  const [prefs, setPrefs] = useState(() => loadSavedUiPrefs(homeStyle));
  const uiPrefsRef = useRef(prefs);
  const { directIpEnabled, webRtcMode, vaultAutoLockMinutes } = prefs;
  // A device default only becomes a stored preference after an explicit selection.
  const [initialTouchMode] = useState(isCoarseDevice);
  const touchMode = prefs.touchMode ?? initialTouchMode;

  const refreshUiPrefs = useEffectEvent(() => {
    const latest = loadSavedUiPrefs(homeStyle);
    uiPrefsRef.current = latest;
    setPrefs(latest);
  });
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (event.key === null || UI_PREFS_STORAGE_KEYS.includes(event.key)) refreshUiPrefs();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  function updateUiPrefs(patch: Partial<SavedUiPrefs>) {
    const next = { ...uiPrefsRef.current, ...patch };
    uiPrefsRef.current = next;
    setPrefs(next);
    try {
      persistUiPreferences(patch);
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
    }
  }

  const onProfileChangeRef = useRef(onSensitiveProfileChange);
  onProfileChangeRef.current = onSensitiveProfileChange;
  const [profile, setProfile] = useState(() =>
    connectionProfile(defaultVault.getUnlockedProfile() ?? EMPTY_VAULT_PROFILE),
  );
  const profileRef = useRef<SensitiveConnectionProfile>(profile);
  profileRef.current = profile;

  function updateSensitiveProfile(updater: (prev: SensitiveConnectionProfile) => SensitiveConnectionProfile, notify = true) {
    const next = updater(profileRef.current);
    if (next === profileRef.current) return;
    profileRef.current = next;
    setProfile(next);
    if (notify) onProfileChangeRef.current?.(next);
  }

  function setDirectIpEnabled(next: SetStateAction<boolean>) {
    updateUiPrefs({ directIpEnabled: typeof next === 'function' ? next(uiPrefsRef.current.directIpEnabled) : next });
  }

  function setWebRtcMode(value: WebRtcMode) {
    updateUiPrefs({ webRtcMode: value });
  }

  function setTouchMode(next: SetStateAction<boolean>) {
    const current = uiPrefsRef.current.touchMode ?? isCoarseDevice;
    updateUiPrefs({ touchMode: typeof next === 'function' ? next(current) : next });
  }

  function setVaultAutoLockMinutes(minutes: VaultAutoLockMinutes) {
    updateUiPrefs({ vaultAutoLockMinutes: normalizeAutoLockMinutes(minutes) });
  }

  function setMode(next: SetStateAction<ConnectionMode>) {
    updateSensitiveProfile(prev => {
      const value = typeof next === 'function' ? next(prev.mode) : next;
      return value === prev.mode ? prev : { ...prev, mode: value };
    });
  }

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

  function setForceRelay(next: SetStateAction<boolean>) {
    updateSensitiveProfile(prev => {
      const value = typeof next === 'function' ? next(prev.forceRelay) : next;
      return value === prev.forceRelay ? prev : { ...prev, forceRelay: value };
    });
  }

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

  function saveServerSettings(settings: ServerSettings) {
    updateSensitiveProfile(prev => ({
      ...prev,
      idServer: settings.idServer,
      relayServer: settings.relayServer,
      serverKey: settings.serverKey,
      forceRelay: settings.forceRelay,
      directWssProfiles: setServerWss(prev.directWssProfiles, settings, settings.directWssUrl),
    }));
  }

  function applySensitiveProfile(next: SensitiveConnectionProfile) {
    // Creating a vault from the remember-password prompt must preserve the open form.
    const restored = connectionProfile(next);
    if (!uiPrefsRef.current.directIpEnabled || restored.mode !== 'direct') restored.mode = 'id';
    updateSensitiveProfile(() => restored, false);
  }

  function clearSensitiveProfile() {
    setDraft({});
    updateSensitiveProfile(() => connectionProfile(EMPTY_VAULT_PROFILE), false);
  }

  function handleToggleDirectIp() {
    const next = !uiPrefsRef.current.directIpEnabled;
    setDirectIpEnabled(next);
    if (!next) {
      setMode('id');
    }
  }

  const [localePreference, setLocalePreference] = useState<LocalePreference>(() => {
    try {
      return resolveLocalePreference(window.localStorage.getItem(LOCALE_STORAGE_KEY));
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
      return 'default';
    }
  });

  const language = useSyncExternalStore(subscribeLanguageChange, browserLanguage, browserLanguage);
  const locale = resolveEffectiveLocale(localePreference, language);

  function changeLocale(next: LocalePreference) {
    setLocalePreference(next);
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
    }
  }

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

  const [theme, setTheme] = useState(loadSavedTheme);

  function changeTheme(next: ThemePreference) {
    setTheme(next);
    persistTheme(next);
  }

  function changeHomeStyle(next: HomeStyle) {
    setHomeStyle(next);
    try {
      window.localStorage.setItem(HOME_STYLE_STORAGE_KEY, next);
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
    }
  }

  const desktopWallpaper = homeStyle === 'classic' ? undefined : prefs.desktopWallpaper ?? 'lake';

  function changeDesktopWallpaper(value: DesktopWallpaper) {
    if (homeStyle === 'classic') return;
    updateUiPrefs({ desktopWallpaper: value });
  }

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

  const [displayPrefs, setDisplayPrefs] = useState<DisplayPrefs>(() => loadDisplayPrefs(isCoarseDevice));
  const displayPrefsRef = useRef(displayPrefs);
  displayPrefsRef.current = displayPrefs;

  const effectiveMode: ConnectionMode = directIpEnabled && profile.mode === 'direct' ? 'direct' : 'id';

  function resetDefaults() {
    updateUiPrefs({ desktopWallpaper: undefined, touchMode: isCoarseDevice, directIpEnabled: false, webRtcMode: 'auto' });
    changeTheme('system');
    changeHomeStyle(defaultHomeStyle);
    changeLocale('default');
    setMode('id');
    setForceRelay(false);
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
    desktopWallpaper,
    changeDesktopWallpaper,
    displayPrefs,
    setDisplayPrefs,
    displayPrefsRef,
    profileRef,
    applyAuthenticatedDevice,
    applySensitiveProfile,
    clearSensitiveProfile,
  };
}
