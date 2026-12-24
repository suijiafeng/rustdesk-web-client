import type { I18nKey } from './i18n';

export const homeStyleLabels = {
  classic: 'homeStyleClassic',
  windows: 'homeStyleWindows',
  macos: 'homeStyleMac',
} as const satisfies Record<string, I18nKey>;

export type HomeStyle = keyof typeof homeStyleLabels;
export const defaultHomeStyle: HomeStyle = 'classic';

export const desktopWallpapers = [
  { id: 'bloom', label: 'wallpaperBloom' },
  { id: 'lake', label: 'wallpaperLake' },
  { id: 'mica', label: 'wallpaperMica' },
  { id: 'wave', label: 'wallpaperWave' },
  { id: 'dusk', label: 'wallpaperDusk' },
] as const satisfies ReadonlyArray<{ id: string; label: I18nKey }>;

export type DesktopWallpaper = typeof desktopWallpapers[number]['id'];

export function parseWallpaper(value: unknown): DesktopWallpaper | undefined {
  return desktopWallpapers.find(item => item.id === value)?.id;
}

export function parseHomeStyle(value: unknown): HomeStyle {
  return typeof value === 'string' && Object.hasOwn(homeStyleLabels, value)
    ? value as HomeStyle
    : defaultHomeStyle;
}
