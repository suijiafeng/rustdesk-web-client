import { loadWssProfiles, setServerWss, type WssProfiles } from '../lib/directWss/profiles';
import { recordIssue } from '../lib/errorLog';
import { parseDirectAddress } from '../lib/devices';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConnectionMode, ServerSettings } from '../types';
import { loadDisplayPrefs, type DisplayPrefs } from '../lib/displayPrefs';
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

const PREFS_STORAGE_KEY = 'rd_web_prefs';
const HOME_STYLE_STORAGE_KEY = 'rd_web_home_style';

export type HomeStyle = 'classic' | 'windows';

interface SavedConnectionPrefs {
  mode?: ConnectionMode;
  directIpEnabled?: boolean;
  host?: string;
  port?: string;
  peerId?: string;
  idServer?: string;
  relayServer?: string;
  serverKey?: string;
  forceRelay?: boolean;
  webRtcOptIn?: boolean;
  directWssUrl?: string;
  directWssProfiles?: WssProfiles;
  touchMode?: boolean;
}

function loadSavedPrefs(): SavedConnectionPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SavedConnectionPrefs;
    if (!parsed || typeof parsed !== 'object') return {};
    const rawHost = typeof parsed.host === 'string' ? parsed.host : '';
    const rawPort = String(parsed.port ?? '21118').trim();
    const { host, port } = parseDirectAddress(rawHost, rawPort);
    // Keep an intentionally blank port blank unless the address supplied a port.
    return { ...parsed, host, port: !rawPort && host === rawHost.trim() ? '' : port };
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
    return {};
  }
}

export function usePreferences(isCoarseDevice: boolean) {
  const initialPrefs = useRef<SavedConnectionPrefs | null>(null);
  if (initialPrefs.current === null) {
    initialPrefs.current = loadSavedPrefs();
  }
  const prefs = initialPrefs.current;

  // Only non-secret connection preferences are persisted to browser storage.
  const [directIpEnabled, setDirectIpEnabled] = useState<boolean>(Boolean(prefs.directIpEnabled));
  const [mode, setMode] = useState<ConnectionMode>(
    prefs.directIpEnabled && prefs.mode === 'direct' ? 'direct' : 'id',
  );
  const [host, setHost] = useState(prefs.host ?? '');
  const [port, setPort] = useState(prefs.port ?? '21118');
  const [peerId, setPeerId] = useState(typeof prefs.peerId === 'string' ? prefs.peerId : '');
  const [idServer, setIdServer] = useState(typeof prefs.idServer === 'string' ? prefs.idServer : '');
  const [relayServer, setRelayServer] = useState(
    typeof prefs.relayServer === 'string' ? prefs.relayServer : '',
  );
  const [serverKey, setServerKey] = useState(
    typeof prefs.serverKey === 'string' ? prefs.serverKey : '',
  );
  const [forceRelay, setForceRelay] = useState(Boolean(prefs.forceRelay));
  const [webRtcOptIn, setWebRtcOptIn] = useState(prefs.webRtcOptIn !== false);
  const [directWssProfiles, setDirectWssProfiles] = useState(() => loadWssProfiles(prefs));
  const saveServerSettings = useCallback((settings: ServerSettings) => {
    setIdServer(settings.idServer);
    setRelayServer(settings.relayServer);
    setServerKey(settings.serverKey);
    setForceRelay(settings.forceRelay);
    setDirectWssProfiles(previous => setServerWss(previous, settings, settings.directWssUrl));
  }, []);
  const [touchMode, setTouchMode] = useState(typeof prefs.touchMode === 'boolean' ? prefs.touchMode : isCoarseDevice);

  useEffect(() => {
    try {
      const next: SavedConnectionPrefs = {
        mode: directIpEnabled ? mode : 'id',
        directIpEnabled,
        host,
        port,
        peerId,
        idServer,
        relayServer,
        serverKey,
        forceRelay,
        webRtcOptIn,
        directWssProfiles,
        touchMode,
      };
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
    }
  }, [mode, directIpEnabled, host, port, peerId, idServer, relayServer, serverKey, forceRelay, webRtcOptIn, directWssProfiles, touchMode]);

  const handleToggleDirectIp = useCallback(() => {
    const next = !directIpEnabled;
    setDirectIpEnabled(next);
    if (!next) {
      setMode('id');
    }
  }, [directIpEnabled]);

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
      const saved = window.localStorage.getItem(HOME_STYLE_STORAGE_KEY);
      return saved === 'windows' ? 'windows' : 'classic';
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
      return 'classic';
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

  return {
    directIpEnabled,
    setDirectIpEnabled,
    mode,
    setMode,
    host,
    setHost,
    port,
    setPort,
    peerId,
    setPeerId,
    idServer,
    setIdServer,
    relayServer,
    setRelayServer,
    serverKey,
    setServerKey,
    forceRelay,
    setForceRelay,
    webRtcOptIn,
    setWebRtcOptIn,
    directWssProfiles,
    saveServerSettings,
    touchMode,
    setTouchMode,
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
  };
}
