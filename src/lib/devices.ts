import { recordIssue } from './errorLog';
import { checkPort, RENDEZVOUS_PORT } from '../../shared/serverAddress';
import type { ConnectionMode } from '../types';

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

/** Only a blank port means "use the default". Reject partial and non-decimal numbers. */
export function parseDirectPort(raw = ''): number | null {
  const value = raw.trim();
  if (!value) return 21118;
  if (!/^\d+$/.test(value)) return null;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : null;
}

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
  const host = device.host?.trim() ?? '';
  const address = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${address}:${parseDirectPort(device.port) ?? device.port}`;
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
  const cleanHost = (input.host ?? '').trim().toLowerCase();
  const cleanPort = parseDirectPort(input.port) ?? input.port?.trim();
  return `direct:${cleanHost}:${cleanPort}`;
}

export function upsertRecentDevice(
  list: SavedDevice[],
  entry: Omit<SavedDevice, 'key' | 'favorite' | 'lastConnectedAt'>,
  nowMs: number,
  maxItems = MAX_SAVED_DEVICES,
): SavedDevice[] {
  const key = deviceKeyFor(entry);
  const existing = list.find((item) => item.key === key);
  const updated: SavedDevice = {
    ...entry,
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

export function renameDeviceAlias(list: SavedDevice[], key: string, alias: string): SavedDevice[] {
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

export function loadSavedDevices(): SavedDevice[] {
  try {
    const raw = window.localStorage.getItem(DEVICES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const devices = parsed.filter(
      (item): item is SavedDevice =>
        item &&
        typeof item === 'object' &&
        typeof item.key === 'string' &&
        (item.mode === 'id' || item.mode === 'direct'),
    );
    const byKey = new Map<string, SavedDevice>();
    for (const device of devices) {
      if (device.mode === 'id') {
        const idServer = typeof device.idServer === 'string' ? device.idServer : undefined;
        const serverKey = typeof device.serverKey === 'string' ? device.serverKey : idServer?.trim() ? '' : undefined;
        const peerId = typeof device.peerId === 'string' ? device.peerId : undefined;
        const target = { ...device, idServer, serverKey, peerId };
        const key = deviceKeyFor(target);
        if (!byKey.has(key)) byKey.set(key, { ...target, key });
      } else if (!byKey.has(device.key)) {
        byKey.set(device.key, device);
      }
    }
    return [...byKey.values()];
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
    return [];
  }
}

export function persistSavedDevices(list: SavedDevice[]): void {
  try {
    window.localStorage.setItem(DEVICES_STORAGE_KEY, JSON.stringify(list));
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
  }
}
