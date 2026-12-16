// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import { DEVICES_STORAGE_KEY, normalizeSavedDevices, parseDirectAddress, type SavedDevice } from './devices';
import { loadWssProfiles, type WssProfiles } from './directWss/profiles';
import { PASSWORD_STORAGE_PREFIX, REMEMBER_PASSWORD_PREF_KEY, SAVED_PASSWORDS_STORAGE_KEY } from './passwords';
import type { VaultProfileContent } from './vault';

const PREFS_KEY = 'rd_web_prefs';
const SESSION_KEY = 'rd_web_session_credentials_v1';
const TOKEN_KEY = 'rd_web_gateway_token_v1';
const PROFILE_FIELDS = [
  'mode', 'host', 'port', 'peerId', 'idServer', 'relayServer', 'serverKey',
  'forceRelay', 'directWssUrl', 'directWssProfiles',
];

export interface LegacyStorageStatus {
  hasData: boolean;
  hasGatewayToken: boolean;
  unavailable: boolean;
}

export class LegacyStorageError extends Error {
  constructor(readonly code: 'UNAVAILABLE' | 'INVALID_DATA' | 'KEY_UNAVAILABLE' | 'DECRYPT_FAILED' | 'CHANGED') {
    super(`Legacy storage: ${code}`);
    this.name = 'LegacyStorageError';
  }
}

function accessStorage<T>(operation: (local: Storage) => T): T {
  try {
    return operation(window.localStorage);
  } catch (error) {
    if (error instanceof LegacyStorageError) throw error;
    throw new LegacyStorageError('UNAVAILABLE');
  }
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new LegacyStorageError('INVALID_DATA');
  }
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new LegacyStorageError('INVALID_DATA');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readPrefs(local: Storage) {
  const prefs = parse(local.getItem(PREFS_KEY) ?? '{}');
  requireValid(isRecord(prefs));
  return prefs;
}

/** UI changes must not overwrite an older connection profile before its owner migrates it. */
export function persistUiPreferences(prefs: object): void {
  accessStorage(local => local.setItem(PREFS_KEY, JSON.stringify({ ...readPrefs(local), ...prefs })));
}

function snapshot(local: Storage) {
  const prefs = readPrefs(local);
  const keys = Object.keys(local).filter(key => key.startsWith(PASSWORD_STORAGE_PREFIX)).sort();
  return {
    prefs: Object.fromEntries(PROFILE_FIELDS.filter(k => k in prefs).map(k => [k, prefs[k]])),
    devices: local.getItem(DEVICES_STORAGE_KEY),
    plaintext: local.getItem(SAVED_PASSWORDS_STORAGE_KEY),
    remember: local.getItem(REMEMBER_PASSWORD_PREF_KEY),
    session: window.sessionStorage.getItem(SESSION_KEY),
    encrypted: keys.map(key => [key, local.getItem(key)] as const),
  };
}

type Snapshot = ReturnType<typeof snapshot>;

// The old client wrote the full empty profile and empty device array even on first use.
function hasData(data: Snapshot): boolean {
  if (data.session !== null || data.encrypted.length) return true;
  if (data.devices !== null && data.devices.trim() !== '[]') return true;
  if (data.plaintext !== null && data.plaintext.trim() !== '{}') return true;
  const p = data.prefs;
  const wss = p.directWssProfiles;
  return (p.mode !== undefined && p.mode !== 'id') ||
    (p.port !== undefined && p.port !== '' && p.port !== '21118' && p.port !== 21118) ||
    (p.forceRelay !== undefined && p.forceRelay !== false) ||
    ['host', 'peerId', 'idServer', 'relayServer', 'serverKey', 'directWssUrl'].some(k => p[k] !== undefined && p[k] !== '') ||
    (wss !== undefined && (!isRecord(wss) || !isRecord(wss.addresses) || Object.keys(wss.addresses).length > 0 ||
      wss.legacyServer !== undefined));
}

/** Probe for pending work only. Never open IndexedDB, decrypt, or remove data on startup. */
export function detectLegacyStorage(): LegacyStorageStatus {
  let hasGatewayToken = false;
  try {
    const local = window.localStorage;
    hasGatewayToken = local.getItem(TOKEN_KEY) !== null;
    return { hasData: hasData(snapshot(local)), hasGatewayToken, unavailable: false };
  } catch (error) {
    const corrupt = error instanceof LegacyStorageError && error.code === 'INVALID_DATA';
    return { hasData: corrupt, hasGatewayToken, unavailable: !corrupt };
  }
}

function readProfile(data: Snapshot): VaultProfileContent {
  const p = data.prefs;
  requireValid(p.mode === undefined || p.mode === 'id' || p.mode === 'direct');
  requireValid(p.forceRelay === undefined || typeof p.forceRelay === 'boolean');
  requireValid(p.port === undefined || typeof p.port === 'string' || typeof p.port === 'number');
  const field = (key: string) => {
    const value = p[key];
    requireValid(value === undefined || typeof value === 'string');
    return value ?? '';
  };
  const rawHost = field('host');
  const rawPort = String(p.port ?? '21118').trim();
  const { host, port } = parseDirectAddress(rawHost, rawPort);
  const idServer = field('idServer');
  const serverKey = field('serverKey');
  const wss = p.directWssProfiles;
  if (wss !== undefined) {
    requireValid(isRecord(wss) && isRecord(wss.addresses) &&
      Object.values(wss.addresses).every(address => typeof address === 'string') &&
      (wss.legacyServer === undefined || typeof wss.legacyServer === 'string'));
  }
  const directWssUrl = field('directWssUrl');
  requireValid(!directWssUrl.trim() || !!idServer.trim());

  // normalizeSavedDevices intentionally ignores malformed entries. Reject those before cleanup.
  const records = parse(data.devices ?? '[]');
  requireValid(Array.isArray(records));
  const devices = new Map<string, SavedDevice>();
  for (const device of records) {
    requireValid(isRecord(device) && typeof device.key === 'string' && device.key.trim());
    requireValid((device.mode === 'id' && typeof device.peerId === 'string' && device.peerId.trim()) ||
      (device.mode === 'direct' && typeof device.host === 'string' && device.host.trim()));
    for (const key of ['hostname', 'alias', 'platform', 'idServer', 'serverKey', 'relayServer']) {
      requireValid(device[key] === undefined || typeof device[key] === 'string');
    }
    requireValid(device.port === undefined || typeof device.port === 'string' || typeof device.port === 'number');
    requireValid(device.favorite === undefined || typeof device.favorite === 'boolean');
    requireValid(device.forceRelay === undefined || typeof device.forceRelay === 'boolean');
    requireValid(device.lastConnectedAt === undefined || typeof device.lastConnectedAt === 'number');
    const [normalized] = normalizeSavedDevices([{
      hostname: '', platform: '', favorite: false, lastConnectedAt: 0, ...device,
    }]);
    requireValid(normalized);
    // A pre-server-scoped history entry can describe the same device as a newer entry.
    const existing = devices.get(normalized.key);
    if (existing) {
      existing.alias ||= normalized.alias;
      existing.favorite ||= normalized.favorite;
    } else {
      devices.set(normalized.key, normalized);
    }
  }
  return {
    mode: p.mode ?? 'id',
    host,
    port: !rawPort && host === rawHost.trim() ? '' : port,
    peerId: field('peerId'),
    idServer,
    relayServer: field('relayServer'),
    serverKey,
    forceRelay: p.forceRelay === true,
    directWssProfiles: loadWssProfiles({ idServer, serverKey, directWssUrl, directWssProfiles: wss as WssProfiles | undefined }),
    devices: [...devices.values()],
  };
}

/** Open the existing database only. Abort an implicit creation and bound blocked/suspended opens. */
function keyTransaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | undefined): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction | undefined;
    let failed = false;
    const fail = () => {
      failed = true;
      clearTimeout(timeout);
      reject(new LegacyStorageError('KEY_UNAVAILABLE'));
    };
    const timeout = setTimeout(() => {
      fail();
      try { transaction?.abort(); } catch { /* Already finished. */ }
    }, 5000);
    try {
      const open = indexedDB.open('rd_web_keys');
      open.onupgradeneeded = () => open.transaction?.abort();
      open.onerror = open.onblocked = fail;
      open.onsuccess = () => {
        const db = open.result;
        try {
          if (failed) return;
          transaction = db.transaction('keys', mode);
          transaction.onabort = fail;
          const request = run(transaction.objectStore('keys'));
          transaction.oncomplete = () => {
            clearTimeout(timeout);
            resolve(request?.result);
          };
        } catch {
          fail();
        } finally {
          db.close();
        }
      };
    } catch {
      fail();
    }
  });
}

async function readKey(): Promise<CryptoKey> {
  const key = await keyTransaction('readonly', store => store.get('tab-passwords'));
  if (!key) throw new LegacyStorageError('KEY_UNAVAILABLE');
  return key;
}

function hasCredentials(local: Storage): boolean {
  return local.getItem(TOKEN_KEY) !== null || local.getItem(SAVED_PASSWORDS_STORAGE_KEY) !== null ||
    window.sessionStorage.getItem(SESSION_KEY) !== null ||
    Object.keys(local).some(key => key.startsWith(PASSWORD_STORAGE_PREFIX));
}

async function removeUnusedKey() {
  if (accessStorage(hasCredentials)) return;
  await keyTransaction('readwrite', store => {
    // Another page may have added a credential while we waited for IndexedDB.
    if (accessStorage(hasCredentials)) return;
    return store.delete('tab-passwords');
  });
}

async function decrypt(raw: string, key: CryptoKey, context?: string): Promise<unknown> {
  const blob = parse(raw);
  requireValid(isRecord(blob) && typeof blob.iv === 'string' && typeof blob.data === 'string');
  const decode = (encoded: string) => Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  try {
    const algorithm: AesGcmParams = { name: 'AES-GCM', iv: decode(blob.iv) };
    if (context !== undefined) algorithm.additionalData = new TextEncoder().encode(context);
    const plain = await crypto.subtle.decrypt(algorithm, key, decode(blob.data));
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    throw new LegacyStorageError('DECRYPT_FAILED');
  }
}

/** Call cleanup only after the new vault is durably written and independently verified. */
export async function readLegacyData() {
  const data = accessStorage(snapshot);
  if (!hasData(data)) throw new LegacyStorageError('CHANGED');
  const profile = readProfile(data);
  const passwords: Record<string, string> = Object.create(null);
  const mergePasswords = (records: unknown) => {
    requireValid(isRecord(records));
    for (const [deviceKey, password] of Object.entries(records)) {
      requireValid(deviceKey.trim() && typeof password === 'string' && password);
      // Never infer an ID server, key or WSS route for an unscoped credential.
      passwords[deviceKey] = password;
    }
  };
  if (data.plaintext !== null) mergePasswords(parse(data.plaintext));
  const encrypted = data.session !== null || data.encrypted.length > 0;
  if (encrypted) {
    const key = await readKey();
    if (data.session !== null) mergePasswords(await decrypt(data.session, key));
    // Individual records are more recent than the old tab-wide session container.
    for (const [name, raw] of data.encrypted) {
      if (raw === null) throw new LegacyStorageError('CHANGED');
      const deviceKey = name.slice(PASSWORD_STORAGE_PREFIX.length);
      mergePasswords({ [deviceKey]: await decrypt(raw, key, deviceKey) });
    }
  }
  const cleanup = async () => {
    accessStorage(local => {
      if (JSON.stringify(snapshot(local)) !== JSON.stringify(data)) throw new LegacyStorageError('CHANGED');
      const prefs = readPrefs(local);
      for (const key of PROFILE_FIELDS) delete prefs[key];
      if (Object.keys(data.prefs).length) local.setItem(PREFS_KEY, JSON.stringify(prefs));
      local.removeItem(DEVICES_STORAGE_KEY);
      local.removeItem(SAVED_PASSWORDS_STORAGE_KEY);
      local.removeItem(REMEMBER_PASSWORD_PREF_KEY);
      window.sessionStorage.removeItem(SESSION_KEY);
      for (const [name] of data.encrypted) local.removeItem(name);
    });
    if (encrypted) await removeUnusedKey();
  };
  return { profile, passwords, cleanup };
}

/** The old token is for an explicit gateway login only. Never include it in the local vault. */
export async function readLegacyGatewayToken() {
  const raw = accessStorage(local => local.getItem(TOKEN_KEY));
  if (raw === null) throw new LegacyStorageError('CHANGED');
  const token = await decrypt(raw, await readKey(), TOKEN_KEY);
  requireValid(typeof token === 'string' && token);
  const cleanup = async () => {
    accessStorage(local => {
      if (local.getItem(TOKEN_KEY) !== raw) throw new LegacyStorageError('CHANGED');
      local.removeItem(TOKEN_KEY);
    });
    await removeUnusedKey();
  };
  return { token, cleanup };
}
