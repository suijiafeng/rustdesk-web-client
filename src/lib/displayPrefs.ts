import { recordIssue } from './errorLog';
import { isRemoteMacPlatform, type ModifierMapping } from './keys';
import type { CodecSupport, PeerMessage, QualityLevel } from './protocol';

export type { ModifierMapping };
export const MODIFIER_MAPPING_OPTIONS: readonly ModifierMapping[] = ['auto', 'direct', 'swap', 'physical'];

export type DefaultViewStyle = 'original' | 'fit';
export type ScrollStyle = 'auto' | 'scrollbar';
export type ImageQualityPreset = QualityLevel;
export type PreferredCodec = 'auto' | 'vp8' | 'vp9' | 'h264' | 'h265' | 'av1';

export const PREFERRED_CODEC_OPTIONS: readonly PreferredCodec[] = ['auto', 'h264', 'h265', 'vp8', 'vp9', 'av1'];

export function frameRateOptions(current: number) {
  return [...new Set([15, 30, 45, 60, current])].sort((a, b) => a - b).map(fps => ({
    value: String(fps),
    label: `${fps} FPS`,
  }));
}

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
  mobilePrivacyMode: boolean;
  showRemoteCursor: boolean;
  followWindow: boolean;
  enlargeCursor: boolean;
  autoKeyboard: boolean;
  followRemoteCursor: boolean;
  clipboardSyncEnabled: boolean;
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
  mobilePrivacyMode: false,
  showRemoteCursor: true,
  followWindow: false,
  enlargeCursor: false,
  autoKeyboard: false,
  followRemoteCursor: false,
  clipboardSyncEnabled: false,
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
  const n = typeof val === 'number'
    ? val
    : typeof val === 'string' && val.trim() !== ''
      ? Number(val)
      : Number.NaN;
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
      ? clampInt(obj.targetFps, 10, 60, defaults.targetFps)
      : qualityPreset === 'best' ? 60 : qualityPreset === 'low' ? 15
      : qualityPreset === 'custom' ? clampInt(obj.customFps, 10, 60, defaults.targetFps)
      : defaults.targetFps,
    codec,
    trueColor: obj.trueColor === true,
    viewOnly: Boolean(obj.viewOnly),
    mobilePrivacyMode: obj.mobilePrivacyMode === true,
    followWindow: obj.followWindow === true,
    enlargeCursor: obj.enlargeCursor === true,
    autoKeyboard: typeof obj.autoKeyboard === 'boolean' ? obj.autoKeyboard : defaults.autoKeyboard,
    followRemoteCursor: obj.followRemoteCursor === true,
    showRemoteCursor:
      typeof obj.showRemoteCursor === 'boolean'
        ? obj.showRemoteCursor
        : DEFAULT_DISPLAY_PREFS.showRemoteCursor,
    // Legacy disableClipboard=false only allowed manual session opt-in.
    // Never turn an old allow flag into consent to share clipboard text.
    clipboardSyncEnabled: obj.clipboardSyncEnabled === true,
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

function readDisplayPrefs(useTouchDefaults: boolean): DisplayPrefs {
  const raw = window.localStorage.getItem(DISPLAY_PREFS_STORAGE_KEY);
  try {
    return normalizeDisplayPrefs(raw ? JSON.parse(raw) : null, useTouchDefaults);
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
    return normalizeDisplayPrefs(null, useTouchDefaults);
  }
}

export function loadDisplayPrefs(useTouchDefaults = false): DisplayPrefs {
  try {
    return readDisplayPrefs(useTouchDefaults);
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
    return normalizeDisplayPrefs(null, useTouchDefaults);
  }
}

import { clampDeviceZoom, type DeviceDisplayPrefs } from './devices';
import type { ViewMode } from './mapping';
export type { DeviceDisplayPrefs } from './devices';

export const ZOOM_FIT_TOLERANCE = 0.02;
const ZOOM_FIT_TOLERANCE_PERCENT = Math.round(ZOOM_FIT_TOLERANCE * 100);

export function resolveEffectiveDisplayPrefs(
  globalPrefs: DisplayPrefs,
  devicePrefs?: DeviceDisplayPrefs,
): DisplayPrefs {
  if (!devicePrefs) return globalPrefs;
  return {
    ...globalPrefs,
    ...((devicePrefs.viewStyle === 'original' || devicePrefs.viewStyle === 'fit') && {
      viewStyle: devicePrefs.viewStyle,
    }),
    ...(devicePrefs.qualityPreset !== undefined && { qualityPreset: devicePrefs.qualityPreset }),
    ...(devicePrefs.customBitrate !== undefined && { customBitrate: devicePrefs.customBitrate }),
    ...(devicePrefs.targetFps !== undefined && { targetFps: devicePrefs.targetFps }),
    ...(devicePrefs.codec !== undefined && { codec: devicePrefs.codec }),
    ...(devicePrefs.trueColor !== undefined && { trueColor: devicePrefs.trueColor }),
  };
}

export function extractDeviceDisplayPrefs(patch: Partial<DisplayPrefs>): DeviceDisplayPrefs {
  const result: DeviceDisplayPrefs = {};
  if (patch.viewStyle !== undefined) {
    result.viewStyle = patch.viewStyle;
    result.zoom = 1;
  }
  if (patch.qualityPreset !== undefined) result.qualityPreset = patch.qualityPreset;
  if (patch.customBitrate !== undefined) result.customBitrate = patch.customBitrate;
  if (patch.targetFps !== undefined) result.targetFps = patch.targetFps;
  if (patch.codec !== undefined) result.codec = patch.codec;
  if (patch.trueColor !== undefined) result.trueColor = patch.trueColor;
  return result;
}

export function omitDeviceDisplayPrefs(patch: Partial<DisplayPrefs>): Partial<DisplayPrefs> {
  const {
    viewStyle: _viewStyle,
    qualityPreset: _qualityPreset,
    customBitrate: _customBitrate,
    targetFps: _targetFps,
    codec: _codec,
    trueColor: _trueColor,
    ...rest
  } = patch;
  return rest;
}

export function computeZoomCommitPatch(
  nextMode: ViewMode,
  nextZoom: number,
): DeviceDisplayPrefs | null {
  if (nextMode === 'fit') return { viewStyle: 'fit', zoom: 1 };
  if (nextMode === 'original') return { viewStyle: 'original', zoom: 1 };
  if (!Number.isFinite(nextZoom)) return null;
  const rounded = clampDeviceZoom(nextZoom);
  // Compare integer percentages to avoid IEEE-754 boundary errors at 0.98 / 1.02.
  if (Math.abs(Math.round(rounded * 100) - 100) <= ZOOM_FIT_TOLERANCE_PERCENT) {
    return { viewStyle: 'fit', zoom: 1 };
  }
  return { viewStyle: 'custom', zoom: rounded };
}

export function resolveRestoredView(
  defaultViewStyle: DefaultViewStyle,
  devicePrefs?: DeviceDisplayPrefs,
): { viewMode: ViewMode; zoom: number } {
  const savedZoom = devicePrefs?.zoom;
  if (savedZoom !== undefined && Number.isFinite(savedZoom)) {
    const rounded = clampDeviceZoom(savedZoom);
    if (Math.abs(Math.round(rounded * 100) - 100) > ZOOM_FIT_TOLERANCE_PERCENT) {
      return { viewMode: 'custom', zoom: rounded };
    }
  }
  if (devicePrefs?.viewStyle === 'original' || devicePrefs?.viewStyle === 'fit') {
    return { viewMode: devicePrefs.viewStyle, zoom: 1 };
  }
  if (devicePrefs?.viewStyle === 'custom') {
    return { viewMode: 'fit', zoom: 1 };
  }
  return { viewMode: defaultViewStyle, zoom: 1 };
}

export function persistDisplayPrefs(patch: Partial<DisplayPrefs>, useTouchDefaults = false): void {
  try {
    // Another window may have saved a change before its storage event reaches us.
    const prefs = { ...readDisplayPrefs(useTouchDefaults), ...patch };
    // Keep the old permission flag compatible with a temporarily retained PWA build.
    window.localStorage.setItem(DISPLAY_PREFS_STORAGE_KEY, JSON.stringify({ ...prefs, disableClipboard: !prefs.clipboardSyncEnabled }));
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

type Resolution = { width: number; height: number };

/** Mac modes use points. Without a reported scale the frame size is safe
 * to display, but cannot reliably identify a smaller desktop mode. */
export function currentRemoteResolution(
  peer: Pick<PeerMessage, 'platform' | 'displays'> | null,
  display: number,
  { width, height }: Resolution,
): Resolution | undefined {
  if (!isRemoteMacPlatform(peer?.platform)) return { width, height };
  const scale = peer?.displays.find(d => d.index === display)?.scale;
  if (scale === undefined || !Number.isFinite(scale) || scale < 1) return;
  return { width: Math.round(width / scale), height: Math.round(height / scale) };
}

/** Aim for 30% fewer desktop pixels without changing the aspect ratio.
 * Avoid large jumps and only suggest modes relative to a known current mode. */
export function suggestLowerResolution(current: Resolution, sizes: readonly Resolution[]): Resolution | undefined {
  const { width, height } = current;
  if (width <= 0 || height <= 0 || !sizes.some(s => s.width === width && s.height === height)) return;
  let best: Resolution | undefined;
  let distance = Infinity;
  for (const size of sizes) {
    const fraction = (size.width * size.height) / (width * height);
    const aspectChange = (size.width * height) / (size.height * width);
    if (fraction < 0.5 || fraction > 0.9 || Math.abs(aspectChange - 1) > 0.02) continue;
    const difference = Math.abs(fraction - 0.7);
    if (difference < distance) {
      best = size;
      distance = difference;
    }
  }
  return best;
}

/** Keep the host's order and treat portrait and landscape as separate modes. */
export function uniqueResolutions(sizes: readonly Resolution[]): Resolution[] {
  const seen = new Set<string>();
  return sizes.filter(({ width, height }) => {
    const key = `${width}x${height}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
