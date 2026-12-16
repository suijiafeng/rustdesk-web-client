import { recordIssue } from './errorLog';
import { checkPort, RENDEZVOUS_PORT, sanitizeHostInput } from '../../shared/serverAddress';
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

interface DirectAddress {
  host: string;
  port: string;
  error?: 'errMissingHost' | 'errInvalidPort';
  errorField?: 'host' | 'port';
}

/** Split a completed address on paste, blur or submit, never while typing a partial port. */
export function parseDirectAddress(rawHost = '', rawPort = ''): DirectAddress {
  const address = sanitizeHostInput(rawHost);
  const bracketed = address.match(/^\[([^\]]+)\](?::(.*))?$/);
  const pair = bracketed ?? address.match(/^([^:]*):([^:]*)$/);
  const host = (pair?.[1] ?? address).trim();
  const inlinePort = pair?.[2]?.trim();
  const invalidHost = { host: rawHost, port: rawPort, error: 'errMissingHost', errorField: 'host' } as const;
  if (!host || /[\s\[\]@\\]/.test(host)) return invalidHost;
  if (bracketed || host.includes(':')) {
    // A bare IPv6 address owns every colon, including a final group of decimal digits.
    // Validate the literal without changing the spelling or dropping a link-local zone.
    try {
      new URL(`http://[${host.replace(/%[\w.-]+$/, '')}]/`);
    } catch {
      return invalidHost;
    }
  }
  const port = inlinePort === '' ? null : parseDirectPort(inlinePort ?? rawPort);
  if (port === null) {
    return {
      host: rawHost, port: rawPort, error: 'errInvalidPort',
      errorField: inlinePort === undefined ? 'port' : 'host',
    };
  }
  return { host, port: String(port) };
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
  for (const device of devices) {
    if (device.mode === 'id') {
      const idServer = typeof device.idServer === 'string' ? device.idServer : undefined;
      const serverKey = typeof device.serverKey === 'string' ? device.serverKey : idServer?.trim() ? '' : undefined;
      const peerId = typeof device.peerId === 'string' ? device.peerId : undefined;
      const target = { ...device, idServer, serverKey, peerId };
      const key = deviceKeyFor(target);
      if (!byKey.has(key)) byKey.set(key, { ...target, key });
    } else {
      if (typeof device.host !== 'string') continue;
      const { host, port } = parseDirectAddress(device.host, String(device.port ?? ''));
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

export function loadSavedDevices(): SavedDevice[] {
  try {
    const raw = window.localStorage.getItem(DEVICES_STORAGE_KEY);
    return raw ? normalizeSavedDevices(JSON.parse(raw)) : [];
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
