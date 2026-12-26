import { recordIssue } from './errorLog';
export type ThemePreference = 'light' | 'dark' | 'system';
export type EffectiveTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'rd_web_theme';

export function resolveThemePreference(raw: string | null | undefined): ThemePreference {
  if (raw === 'light' || raw === 'dark' || raw === 'system') {
    return raw;
  }
  return 'system';
}

export function resolveEffectiveTheme(
  pref: ThemePreference,
  systemPrefersDark: boolean,
): EffectiveTheme {
  if (pref === 'dark') return 'dark';
  if (pref === 'light') return 'light';
  return systemPrefersDark ? 'dark' : 'light';
}

export function loadSavedTheme(): ThemePreference {
  try {
    return resolveThemePreference(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
    return 'system';
  }
}

export function persistTheme(pref: ThemePreference): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
  }
}

export const STAGE_SURFACE_COLOR = '#101418';

export function syncThemeColor(theme?: EffectiveTheme): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) return;
  if (document.documentElement.dataset.stageLive === 'true') {
    meta.content = STAGE_SURFACE_COLOR;
    return;
  }
  const activeTheme = theme ?? (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  const color = meta.dataset[activeTheme];
  if (color) meta.content = color;
}

export function applyDocumentTheme(theme: EffectiveTheme): void {
  document.documentElement.dataset.theme = theme;
  const scheme = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (scheme) scheme.content = theme === 'dark' ? 'dark' : 'only light';
  syncThemeColor(theme);
}

export function setLiveStageSurface(active: boolean): void {
  if (active) document.documentElement.dataset.stageLive = 'true';
  else delete document.documentElement.dataset.stageLive;
  syncThemeColor();
}
