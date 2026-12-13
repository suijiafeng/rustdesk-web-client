import { recordIssue } from './errorLog';
import type { ModifierMapping } from './keys';
import type { CodecSupport, QualityLevel } from './protocol';

export type { ModifierMapping };
export const MODIFIER_MAPPING_OPTIONS: readonly ModifierMapping[] = ['auto', 'direct', 'swap', 'physical'];

export type DefaultViewStyle = 'original' | 'fit';
export type ScrollStyle = 'auto' | 'scrollbar';
export type ImageQualityPreset = QualityLevel;
export type PreferredCodec = 'auto' | 'vp8' | 'vp9' | 'h264' | 'h265' | 'av1';

export const PREFERRED_CODEC_OPTIONS: readonly PreferredCodec[] = ['auto', 'h264', 'h265', 'vp8', 'vp9', 'av1'];

export function formatCodecLabel(codec: PreferredCodec, autoLabel: string): string {
  if (codec === 'auto') return autoLabel;
  if (codec === 'h264') return 'H.264';
  if (codec === 'h265') return 'H.265';
  return codec.toUpperCase();
}

export function normalizeCodecName(raw: string): Exclude<PreferredCodec, 'auto'> | null {
  const lower = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (lower === 'h264' || lower === 'avc') return 'h264';
  if (lower === 'h265' || lower === 'hevc') return 'h265';
  if (lower === 'vp8') return 'vp8';
  if (lower === 'vp9') return 'vp9';
  if (lower === 'av1') return 'av1';
  return null;
}

export interface MousePanelPrefs {
  /** Fraction of the free space left after subtracting panel dimensions. */
  x: number;
  y: number;
  opacity: number;
  size: 'small' | 'medium' | 'large';
}

export const DEFAULT_MOUSE_PANEL: MousePanelPrefs = { x: 0.5, y: 1, opacity: 100, size: 'medium' };
export const MIN_PANEL_OPACITY = 40;

function normalizeMousePanel(raw: unknown): MousePanelPrefs {
  const panel = raw && typeof raw === 'object' ? raw as Partial<MousePanelPrefs> : {};
  const ratio = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value)) : fallback;
  return {
    x: ratio(panel.x, DEFAULT_MOUSE_PANEL.x),
    y: ratio(panel.y, DEFAULT_MOUSE_PANEL.y),
    opacity: typeof panel.opacity === 'number'
      ? clampInt(panel.opacity, MIN_PANEL_OPACITY, 100, DEFAULT_MOUSE_PANEL.opacity) : DEFAULT_MOUSE_PANEL.opacity,
    size: panel.size === 'small' || panel.size === 'large' ? panel.size : DEFAULT_MOUSE_PANEL.size,
  };
}

export interface DisplayPrefs {
  viewStyle: DefaultViewStyle;
  scrollStyle: ScrollStyle;
  qualityPreset: ImageQualityPreset;
  customBitrate: number;
  targetFps: number;
  codec: PreferredCodec;
  trueColor: boolean;
  viewOnly: boolean;
  showRemoteCursor: boolean;
  followWindow: boolean;
  enlargeCursor: boolean;
  autoKeyboard: boolean;
  followRemoteCursor: boolean;
  disableClipboard: boolean;
  lockAfterSessionEnd: boolean;
  keepScreenAwake: boolean;
  reverseMouseWheel: boolean;
  swapMouseButtons: boolean;
  trackpadSensitivity: number;
  trackpadAcceleration: boolean;
  touchFeedback: boolean;
  mousePanel: MousePanelPrefs;
  useRemoteIme: boolean;
  modifierMapping: ModifierMapping;
}

export const DISPLAY_PREFS_STORAGE_KEY = 'rd_web_display_prefs';

export const DEFAULT_DISPLAY_PREFS: DisplayPrefs = {
  viewStyle: 'fit',
  scrollStyle: 'auto',
  qualityPreset: 'balanced',
  customBitrate: 50,
  targetFps: 60,
  codec: 'auto',
  trueColor: false,
  viewOnly: false,
  showRemoteCursor: true,
  followWindow: false,
  enlargeCursor: false,
  autoKeyboard: false,
  followRemoteCursor: false,
  disableClipboard: false,
  lockAfterSessionEnd: false,
  keepScreenAwake: true,
  reverseMouseWheel: false,
  swapMouseButtons: false,
  trackpadSensitivity: 100,
  trackpadAcceleration: false,
  touchFeedback: true,
  mousePanel: DEFAULT_MOUSE_PANEL,
  useRemoteIme: false,
  modifierMapping: 'auto',
};

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function isLocalMacPlatform(platform?: string): boolean {
  const value = platform ?? (typeof navigator !== 'undefined' ? (navigator.platform || navigator.userAgent) : '');
  return /mac|iphone|ipad|ipod/i.test(value);
}

export function normalizeDisplayPrefs(raw: unknown, useTouchDefaults = false): DisplayPrefs {
  const defaults = {
    ...DEFAULT_DISPLAY_PREFS,
    autoKeyboard: useTouchDefaults,
    targetFps: useTouchDefaults ? 30 : DEFAULT_DISPLAY_PREFS.targetFps,
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  const viewStyle: DefaultViewStyle = obj.viewStyle === 'original' ? 'original' : 'fit';
  const scrollStyle: ScrollStyle = obj.scrollStyle === 'scrollbar' ? 'scrollbar' : 'auto';
  const qualityPreset: ImageQualityPreset =
    obj.qualityPreset === 'best' ||
    obj.qualityPreset === 'balanced' ||
    obj.qualityPreset === 'low' ||
    obj.qualityPreset === 'custom'
      ? obj.qualityPreset
      : DEFAULT_DISPLAY_PREFS.qualityPreset;
  const codec: PreferredCodec =
    obj.codec === 'auto' ||
    obj.codec === 'vp8' ||
    obj.codec === 'vp9' ||
    obj.codec === 'h264' ||
    obj.codec === 'h265' ||
    obj.codec === 'av1'
      ? obj.codec
      : 'auto';

  const modifierMapping: ModifierMapping =
    obj.modifierMapping === 'auto' ||
    obj.modifierMapping === 'direct' ||
    obj.modifierMapping === 'swap' ||
    obj.modifierMapping === 'physical'
      ? obj.modifierMapping
      : 'auto';

  return {
    viewStyle,
    scrollStyle,
    qualityPreset,
    // Keep the stored field name for existing browsers; the value is a quality ratio in percent.
    customBitrate: Math.round(clampInt(obj.customBitrate, 20, 200, DEFAULT_DISPLAY_PREFS.customBitrate) / 2) * 2,
    // Older preferences coupled FPS to the preset. Migrate their effective value once.
    targetFps: obj.targetFps !== undefined
      ? clampInt(obj.targetFps, 10, 60, DEFAULT_DISPLAY_PREFS.targetFps)
      : qualityPreset === 'best' ? 60 : qualityPreset === 'low' ? 15
      : qualityPreset === 'custom' ? clampInt(obj.customFps, 10, 60, DEFAULT_DISPLAY_PREFS.targetFps)
      : defaults.targetFps,
    codec,
    trueColor: obj.trueColor === true,
    viewOnly: Boolean(obj.viewOnly),
    followWindow: obj.followWindow === true,
    enlargeCursor: obj.enlargeCursor === true,
    autoKeyboard: typeof obj.autoKeyboard === 'boolean' ? obj.autoKeyboard : defaults.autoKeyboard,
    followRemoteCursor: obj.followRemoteCursor === true,
    showRemoteCursor:
      typeof obj.showRemoteCursor === 'boolean'
        ? obj.showRemoteCursor
        : DEFAULT_DISPLAY_PREFS.showRemoteCursor,
    disableClipboard: Boolean(obj.disableClipboard),
    lockAfterSessionEnd: Boolean(obj.lockAfterSessionEnd),
    keepScreenAwake:
      typeof obj.keepScreenAwake === 'boolean'
        ? obj.keepScreenAwake
        : DEFAULT_DISPLAY_PREFS.keepScreenAwake,
    reverseMouseWheel: Boolean(obj.reverseMouseWheel),
    swapMouseButtons: Boolean(obj.swapMouseButtons),
    trackpadSensitivity: typeof obj.trackpadSensitivity === 'number'
      ? clampInt(obj.trackpadSensitivity, 25, 300, defaults.trackpadSensitivity)
      : defaults.trackpadSensitivity,
    trackpadAcceleration: obj.trackpadAcceleration === true,
    touchFeedback: obj.touchFeedback !== false,
    mousePanel: normalizeMousePanel(obj.mousePanel),
    useRemoteIme: Boolean(obj.useRemoteIme),
    modifierMapping,
  };
}

export function loadDisplayPrefs(useTouchDefaults = false): DisplayPrefs {
  try {
    const raw = window.localStorage.getItem(DISPLAY_PREFS_STORAGE_KEY);
    if (!raw) return normalizeDisplayPrefs(null, useTouchDefaults);
    return normalizeDisplayPrefs(JSON.parse(raw), useTouchDefaults);
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
    return normalizeDisplayPrefs(null, useTouchDefaults);
  }
}

export function persistDisplayPrefs(prefs: DisplayPrefs): void {
  try {
    window.localStorage.setItem(DISPLAY_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
  }
}

export function supportsTrueColor(
  support?: CodecSupport | null,
  preferred: PreferredCodec = 'auto',
): boolean {
  if (preferred === 'vp8' || preferred === 'h264' || preferred === 'h265') return false;
  if (!support?.i444) return true;
  if (preferred === 'vp9') return support.i444.vp9;
  if (preferred === 'av1') return support.i444.av1;
  return support.i444.vp9 || support.i444.av1;
}

export function filterCodecSupport(
  support: CodecSupport,
  preferred: PreferredCodec,
  trueColor = false,
): CodecSupport {
  if (preferred === 'auto' || !support[preferred]) {
    const hasFastCodec = support.h264 || support.vp8 || support.vp9 || support.h265;
    const needAv1ForTrueColor = Boolean(
      trueColor && !support.i444?.vp9 && support.i444?.av1 && support.av1,
    );
    const av1 = hasFastCodec && !needAv1ForTrueColor ? false : support.av1;
    return {
      ...support,
      // Avoid advertising AV1 in auto/fallback mode so hosts without GPU AV1 do not drop to 3-7fps CPU encoding
      av1,
      ...(support.i444 && {
        i444: {
          vp9: Boolean(support.vp9 && support.i444.vp9),
          av1: Boolean(av1 && support.i444.av1),
        },
      }),
    };
  }
  const vp9 = preferred === 'vp9';
  const av1 = preferred === 'av1';
  return {
    vp8: preferred === 'vp8',
    vp9,
    h264: preferred === 'h264',
    h265: preferred === 'h265',
    av1,
    ...(support.i444 && {
      i444: {
        vp9: Boolean(vp9 && support.i444.vp9),
        av1: Boolean(av1 && support.i444.av1),
      },
    }),
    reported: support.reported,
  };
}

export function applyMouseButtonSwap(
  button: 'left' | 'right' | 'middle',
  swap: boolean,
): 'left' | 'right' | 'middle' {
  if (!swap) return button;
  if (button === 'left') return 'right';
  if (button === 'right') return 'left';
  return button;
}

export function applyWheelDirection(delta: number, reverse: boolean): number {
  if (delta === 0) return 0;
  return reverse ? -delta : delta;
}

const COMMON_RESOLUTIONS = new Set([
  // 16:9
  '1280x720', '1600x900', '1920x1080', '2560x1440', '3840x2160',
  // 16:10
  '1280x800', '1440x900', '1680x1050', '1920x1200', '2560x1600',
  // 21:9 ultrawide
  '3440x1440',
]);

/**
 * Keeps commonly used resolutions plus the monitor's native (largest) and
 * currently active resolution so cluttered legacy/odd modes stay hidden.
 */
export function filterCommonResolutions(
  sizes: ReadonlyArray<{ width: number; height: number }>,
  currentWidth = 0,
  currentHeight = 0,
): Array<{ width: number; height: number }> {
  if (sizes.length === 0) return [];
  let maxArea = 0;
  for (const s of sizes) {
    const area = s.width * s.height;
    if (area > maxArea) maxArea = area;
  }
  const seen = new Set<string>();
  const filtered: Array<{ width: number; height: number }> = [];
  for (const s of sizes) {
    const key = `${s.width}x${s.height}`;
    if (seen.has(key)) continue;
    const isCurrent = s.width === currentWidth && s.height === currentHeight;
    const isNative = s.width * s.height === maxArea;
    const landscapeKey = `${Math.max(s.width, s.height)}x${Math.min(s.width, s.height)}`;
    if (isCurrent || isNative || COMMON_RESOLUTIONS.has(landscapeKey)) {
      seen.add(key);
      filtered.push(s);
    }
  }
  return filtered.length > 0 ? filtered : [...sizes];
}
