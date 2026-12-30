import { parseDirectAddress } from '../../shared/serverAddress';
import { serverParts } from './serverIdentity';
import type { ConnectionMode } from '../types';

export { parseDirectAddress, parseDirectPort } from '../../shared/serverAddress';

export const DEVICES_STORAGE_KEY = 'rd_web_devices';
export const MAX_SAVED_DEVICES = 20;

export interface DeviceDisplayPrefs {
  viewStyle?: 'original' | 'fit' | 'custom';
  zoom?: number;
  qualityPreset?: 'best' | 'balanced' | 'low' | 'custom';
  customBitrate?: number;
  targetFps?: number;
  codec?: 'auto' | 'vp8' | 'vp9' | 'h264' | 'h265' | 'av1';
  trueColor?: boolean;
  touchMode?: boolean;
}

export interface SavedDevice {
  key: string;
  mode: ConnectionMode;
  peerId?: string;
  idServer?: string;
  relayServer?: string;
  serverKey?: string;
  forceRelay?: boolean;
  host?: string;
  port?: string;
  hostname: string;
  alias?: string;
  platform: string;
  favorite: boolean;
  lastConnectedAt: number;
  prefs?: DeviceDisplayPrefs;
}

export type ConnectionTarget = Pick<SavedDevice,
  'mode' | 'peerId' | 'idServer' | 'serverKey' | 'relayServer' | 'forceRelay' | 'host' | 'port'>;

export function hasDuplicatePeerId(device: Pick<SavedDevice, 'mode' | 'peerId'>, devices: SavedDevice[]): boolean {
  if (device.mode !== 'id' || !device.peerId) return false;
  const id = device.peerId.replace(/\s+/g, '');
  return devices.filter(other => other.mode === 'id' && other.peerId?.replace(/\s+/g, '') === id).length > 1;
}

/**
 * Formats numeric RustDesk IDs into 3-digit spaced groups ("187685134" -> "187 685 134"),
 * matching the official RustDesk mobile & desktop apps.
 */
export function formatPeerId(raw: string): string {
  const clean = raw.replace(/\s+/g, '');
  if (/^\d+$/.test(clean) && clean.length > 3) {
    return clean.replace(/(\d{3})(?=\d)/g, '$1 ');
  }
  return raw.trim();
}

export function formatPrimaryId(device: Pick<SavedDevice, 'mode' | 'peerId' | 'host' | 'port'>): string {
  if (device.mode === 'id') return formatPeerId(device.peerId ?? '');
  const { host, port, errorField } = parseDirectAddress(device.host, device.port);
  if (errorField === 'host') return host.trim();
  const address = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${address}:${port}`;
}

export function deviceKeyFor(
  input: Pick<SavedDevice, 'mode' | 'peerId' | 'idServer' | 'serverKey' | 'host' | 'port'>,
): string {
  if (input.mode === 'id') {
    const cleanId = (input.peerId ?? '').replace(/\s+/g, '');
    // Old ID-only passwords cannot identify the server where they were entered.
    return `id-v2:${JSON.stringify([...serverParts(input), cleanId])}`;
  }
  const { host, port, error } = parseDirectAddress(input.host, input.port);
  if (error) return `direct-invalid:${JSON.stringify([host, port])}`;
  return `direct:${host.toLowerCase()}:${port}`;
}

export function upsertRecentDevice(
  list: SavedDevice[],
  entry: Omit<SavedDevice, 'key' | 'favorite' | 'lastConnectedAt'>,
  nowMs: number,
  maxItems = MAX_SAVED_DEVICES,
): SavedDevice[] {
  const address = entry.mode === 'direct' ? parseDirectAddress(entry.host, entry.port) : undefined;
  const key = deviceKeyFor(entry);
  const existing = list.find((item) => item.key === key);
  const updated: SavedDevice = {
    ...entry,
    hostname: cleanDeviceLabel(entry.hostname),
    platform: cleanDeviceLabel(entry.platform),
    ...(address && !address.error ? { host: address.host, port: address.port } : {}),
    peerId: entry.peerId ? entry.peerId.replace(/\s+/g, '') : undefined,
    key,
    alias: existing?.alias,
    favorite: existing?.favorite ?? false,
    lastConnectedAt: nowMs,
    ...(existing?.prefs && { prefs: existing.prefs }),
  };
  const rest = list.filter((item) => item.key !== key);
  const merged = [updated, ...rest];
  if (merged.length <= maxItems) return merged;
  // Preserve favorites first while keeping at least the newest non-favorite device.
  const favorites = merged.filter((d) => d.favorite);
  const others = merged.filter((d) => !d.favorite);
  const keepOthers = Math.max(1, maxItems - favorites.length);
  return [...favorites, ...others.slice(0, keepOthers)].sort(
    (a, b) => b.lastConnectedAt - a.lastConnectedAt,
  );
}

export function toggleFavoriteDevice(list: SavedDevice[], key: string): SavedDevice[] {
  return list.map((item) =>
    item.key === key ? { ...item, favorite: !item.favorite } : item,
  );
}

// Preserve readable older labels, including longer ones, until the user edits them.
// Joiners and variation selectors are meaningful in emoji and some writing systems.
function cleanDeviceLabel(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}\u00ad\u200b\u2060\ufeff]/gu, '');
  return text.trim() && !/[^\s\p{Default_Ignorable_Code_Point}]/u.test(text) ? '' : text;
}

export function isValidDeviceAlias(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && cleanDeviceLabel(value) === value;
}

export function renameDeviceAlias(list: SavedDevice[], key: string, alias: string): SavedDevice[] {
  if (!isValidDeviceAlias(alias)) return list;
  const trimmed = alias.trim();
  return list.map((item) => {
    if (item.key !== key) return item;
    if (!trimmed) {
      const { alias: _removed, ...rest } = item;
      return rest;
    }
    return { ...item, alias: trimmed };
  });
}

export function removeDevice(list: SavedDevice[], key: string): SavedDevice[] {
  return list.filter((item) => item.key !== key);
}

function clampDeviceInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function clampDeviceZoom(value: number): number {
  return Math.round(Math.min(4, Math.max(0.25, value)) * 100) / 100;
}

export function resolveEffectiveTouchMode(
  defaultTouchMode: boolean,
  devicePrefs?: DeviceDisplayPrefs,
): boolean {
  return typeof devicePrefs?.touchMode === 'boolean' ? devicePrefs.touchMode : defaultTouchMode;
}

export function normalizeDeviceDisplayPrefs(raw: unknown): DeviceDisplayPrefs | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const prefs: DeviceDisplayPrefs = {};
  if (obj.viewStyle === 'original' || obj.viewStyle === 'fit' || obj.viewStyle === 'custom') {
    prefs.viewStyle = obj.viewStyle;
  }
  if (typeof obj.zoom === 'number' && Number.isFinite(obj.zoom)) {
    prefs.zoom = clampDeviceZoom(obj.zoom);
  }
  if (
    obj.qualityPreset === 'best' ||
    obj.qualityPreset === 'balanced' ||
    obj.qualityPreset === 'low' ||
    obj.qualityPreset === 'custom'
  ) {
    prefs.qualityPreset = obj.qualityPreset;
  }
  const bitrate = clampDeviceInt(obj.customBitrate, 20, 200);
  if (bitrate !== undefined) prefs.customBitrate = Math.round(bitrate / 2) * 2;
  const fps = clampDeviceInt(obj.targetFps, 10, 60);
  if (fps !== undefined) prefs.targetFps = fps;
  if (
    obj.codec === 'auto' ||
    obj.codec === 'vp8' ||
    obj.codec === 'vp9' ||
    obj.codec === 'h264' ||
    obj.codec === 'h265' ||
    obj.codec === 'av1'
  ) {
    prefs.codec = obj.codec;
  }
  if (typeof obj.trueColor === 'boolean') prefs.trueColor = obj.trueColor;
  if (typeof obj.touchMode === 'boolean') prefs.touchMode = obj.touchMode;
  return Object.keys(prefs).length > 0 ? prefs : undefined;
}

export function updateDeviceDisplayPrefs(
  list: SavedDevice[],
  key: string,
  patch: DeviceDisplayPrefs,
): SavedDevice[] {
  const normalizedPatch = normalizeDeviceDisplayPrefs(patch);
  if (!normalizedPatch) return list;
  let changed = false;
  const updated = list.map((item) => {
    if (item.key !== key) return item;
    const merged: DeviceDisplayPrefs = { ...item.prefs, ...normalizedPatch };
    const keys = Object.keys(merged) as Array<keyof DeviceDisplayPrefs>;
    if (item.prefs && keys.every(k => merged[k] === item.prefs?.[k])) return item;
    changed = true;
    return { ...item, prefs: merged };
  });
  return changed ? updated : list;
}

export function normalizeSavedDevices(raw: unknown): SavedDevice[] {
  if (!Array.isArray(raw)) return [];
  const devices = raw.filter(
    (item): item is SavedDevice =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof item.key === 'string' &&
      (item.mode === 'id' || item.mode === 'direct'),
  );
  const byKey = new Map<string, SavedDevice>();
  for (const saved of devices) {
    // Copy only device fields. Older records may also contain unrelated form data.
    const prefs = normalizeDeviceDisplayPrefs(saved.prefs);
    const device = {
      mode: saved.mode,
      favorite: saved.favorite === true,
      lastConnectedAt: Number.isFinite(saved.lastConnectedAt) && saved.lastConnectedAt > 0 ? saved.lastConnectedAt : 0,
      alias: cleanDeviceLabel(saved.alias).trim() || undefined,
      hostname: cleanDeviceLabel(saved.hostname),
      platform: cleanDeviceLabel(saved.platform),
      ...(prefs && { prefs }),
    };
    if (saved.mode === 'id') {
      if (typeof saved.peerId !== 'string' || !saved.peerId.trim()) continue;
      const idServer = typeof saved.idServer === 'string' ? saved.idServer : undefined;
      const hasCustomServer = Boolean(idServer?.trim());
      const serverKey = typeof saved.serverKey === 'string' ? saved.serverKey : hasCustomServer ? '' : undefined;
      const target = {
        ...device, idServer, serverKey, peerId: saved.peerId,
        relayServer: typeof saved.relayServer === 'string' ? saved.relayServer : hasCustomServer ? '' : undefined,
        forceRelay: typeof saved.forceRelay === 'boolean' ? saved.forceRelay : hasCustomServer ? false : undefined,
      };
      const key = deviceKeyFor(target);
      const existing = byKey.get(key);
      if (!existing) byKey.set(key, { ...target, key });
      else {
        existing.favorite ||= device.favorite;
        existing.alias ||= device.alias;
        existing.prefs ||= device.prefs;
      }
    } else {
      if (typeof saved.host !== 'string') continue;
      if (saved.port !== undefined && typeof saved.port !== 'string' && typeof saved.port !== 'number') continue;
      const { host, port } = parseDirectAddress(saved.host, String(saved.port ?? ''));
      const key = deviceKeyFor({ mode: 'direct', host, port });
      const previous = byKey.get(key);
      // Old entries may have stored host:port and a separate, unused default port.
      if (!previous) byKey.set(key, { ...device, host, port, key });
      else {
        previous.favorite ||= device.favorite;
        previous.alias ||= device.alias;
        previous.prefs ||= device.prefs;
      }
    }
  }
  return [...byKey.values()];
}
