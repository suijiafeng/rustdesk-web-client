import type { I18nKey } from './i18n';

export const homeStyleLabels = {
  classic: 'homeStyleClassic',
  windows: 'homeStyleWindows',
  macos: 'homeStyleMac',
} as const satisfies Record<string, I18nKey>;

export type HomeStyle = keyof typeof homeStyleLabels;
export const defaultHomeStyle: HomeStyle = 'classic';

export const windowsWallpapers = [
  { id: 'bloom', label: 'wallpaperBloom' },
  { id: 'lake', label: 'wallpaperLake' },
  { id: 'mica', label: 'wallpaperMica' },
  { id: 'wave', label: 'wallpaperWave' },
] as const satisfies ReadonlyArray<{ id: string; label: I18nKey }>;

export type WindowsWallpaper = typeof windowsWallpapers[number]['id'];
export const defaultWindowsWallpaper: WindowsWallpaper = 'lake';

export function parseHomeStyle(value: unknown): HomeStyle {
  return typeof value === 'string' && Object.hasOwn(homeStyleLabels, value)
    ? value as HomeStyle
    : defaultHomeStyle;
}
