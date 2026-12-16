import { checkPort, parseDirectAddress, RENDEZVOUS_PORT } from '../../shared/serverAddress';
import type { ConnectionMode } from '../types';

export { parseDirectAddress, parseDirectPort } from '../../shared/serverAddress';

export const DEVICES_STORAGE_KEY = 'rd_web_devices';
export const MAX_SAVED_DEVICES = 20;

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
    const server = checkPort(input.idServer ?? '', RENDEZVOUS_PORT);
    // Old ID-only passwords cannot identify the server where they were entered.
    return `id-v2:${JSON.stringify([server.host.toLowerCase(), server.port, input.serverKey?.trim() ?? '', cleanId])}`;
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
  };
  const rest = list.filter((item) => item.key !== key);
  const merged = [updated, ...rest];
  if (merged.length <= maxItems) return merged;
  // Preserve favorites first if trimming old non-favorites
  const favorites = merged.filter((d) => d.favorite);
  const others = merged.filter((d) => !d.favorite);
  const keepOthers = Math.max(0, maxItems - favorites.length);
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
    const device = {
      mode: saved.mode,
      favorite: saved.favorite === true,
      lastConnectedAt: Number.isFinite(saved.lastConnectedAt) && saved.lastConnectedAt > 0 ? saved.lastConnectedAt : 0,
      alias: cleanDeviceLabel(saved.alias).trim() || undefined,
      hostname: cleanDeviceLabel(saved.hostname),
      platform: cleanDeviceLabel(saved.platform),
    };
    if (saved.mode === 'id') {
      if (typeof saved.peerId !== 'string' || !saved.peerId.trim()) continue;
      const idServer = typeof saved.idServer === 'string' ? saved.idServer : undefined;
      const serverKey = typeof saved.serverKey === 'string' ? saved.serverKey : idServer?.trim() ? '' : undefined;
      const target = {
        ...device, idServer, serverKey, peerId: saved.peerId,
        relayServer: typeof saved.relayServer === 'string' ? saved.relayServer : undefined,
        forceRelay: typeof saved.forceRelay === 'boolean' ? saved.forceRelay : undefined,
      };
      const key = deviceKeyFor(target);
      if (!byKey.has(key)) byKey.set(key, { ...target, key });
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
      }
    }
  }
  return [...byKey.values()];
}
