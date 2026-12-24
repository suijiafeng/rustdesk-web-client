import type { I18nKey } from './i18n';

export const homeStyleLabels = {
  classic: 'homeStyleClassic',
  windows: 'homeStyleWindows',
  macos: 'homeStyleMac',
} as const satisfies Record<string, I18nKey>;

export type HomeStyle = keyof typeof homeStyleLabels;
export const defaultHomeStyle: HomeStyle = 'classic';

export function parseHomeStyle(value: unknown): HomeStyle {
  return typeof value === 'string' && Object.hasOwn(homeStyleLabels, value)
    ? value as HomeStyle
    : defaultHomeStyle;
}
