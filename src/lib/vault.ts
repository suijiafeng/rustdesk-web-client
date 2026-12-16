// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import type { ConnectionMode } from '../types';
import { normalizeSavedDevices, type SavedDevice } from './devices';
import { loadWssProfiles, type WssProfiles } from './directWss/profiles';

export const VAULT_STORAGE_KEY = 'rd_web_vault_v1';
export const VAULT_DEFAULT_ITERATIONS = 600_000;
export const VAULT_MIN_PASSWORD_LENGTH = 8;
export const VAULT_DEFAULT_AUTO_LOCK_MINUTES = 15;
export const VAULT_AUTO_LOCK_OPTIONS = [5, 15, 30, 0] as const;
export type VaultAutoLockMinutes = (typeof VAULT_AUTO_LOCK_OPTIONS)[number];

const MIN_ACCEPTED_ITERATIONS = 100_000;
const MAX_ACCEPTED_ITERATIONS = 5_000_000;
const PROFILE_AAD = 'rd-vault:v1:profile';
const SECRET_AAD_PREFIX = 'rd-vault:v1:secret:';

export type VaultStatus = 'unconfigured' | 'locked' | 'unlocked';

export interface EncryptedBlob {
  iv: string;
  ct: string;
}

export interface VaultEnvelope {
  v: 1;
  kdf: {
    name: 'PBKDF2';
    hash: 'SHA-256';
    iterations: number;
    salt: string;
  };
  profile: EncryptedBlob;
  secrets: Record<string, EncryptedBlob>;
}

export interface VaultProfileContent {
  mode: ConnectionMode;
  host: string;
  port: string;
  peerId: string;
  idServer: string;
  relayServer: string;
  serverKey: string;
  forceRelay: boolean;
  directWssProfiles: WssProfiles;
  devices: SavedDevice[];
}

export interface VaultProfileData extends VaultProfileContent {
  passwordIndex: Record<string, string>;
}

export interface VaultUnlockResult {
  profile: VaultProfileContent;
  passwordKeys: ReadonlySet<string>;
}

export class VaultError extends Error {
  constructor(
    readonly code: 'LOCKED' | 'UNCONFIGURED' | 'INVALID_PASSWORD' | 'WEAK_PASSWORD' | 'CORRUPT' | 'STORAGE_UNAVAILABLE' | 'CHANGED',
    message: string,
  ) {
    super(message);
    this.name = 'VaultError';
  }
}

export const EMPTY_VAULT_PROFILE: VaultProfileContent = {
  mode: 'id',
  host: '',
  port: '21118',
  peerId: '',
  idServer: '',
  relayServer: '',
  serverKey: '',
  forceRelay: false,
  directWssProfiles: { addresses: {} },
  devices: [],
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function bytesFromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function randomSecretId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function isEncryptedBlob(value: unknown): value is EncryptedBlob {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const blob = value as Record<string, unknown>;
  return typeof blob.iv === 'string' && blob.iv.length > 0 && typeof blob.ct === 'string' && blob.ct.length > 0;
}

function parseEnvelope(raw: string, minIterations: number): VaultEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new VaultError('CORRUPT', 'Encrypted vault data is corrupted.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VaultError('CORRUPT', 'Encrypted vault data is invalid.');
  }
  const obj = parsed as Record<string, unknown>;
  const kdf = obj.kdf as Record<string, unknown> | undefined;
  if (
    obj.v !== 1 ||
    !kdf ||
    kdf.name !== 'PBKDF2' ||
    kdf.hash !== 'SHA-256' ||
    typeof kdf.iterations !== 'number' ||
    !Number.isInteger(kdf.iterations) ||
    kdf.iterations < minIterations ||
    kdf.iterations > MAX_ACCEPTED_ITERATIONS ||
    typeof kdf.salt !== 'string' ||
    !kdf.salt ||
    !isEncryptedBlob(obj.profile) ||
    !obj.secrets ||
    typeof obj.secrets !== 'object' ||
    Array.isArray(obj.secrets)
  ) {
    throw new VaultError('CORRUPT', 'Encrypted vault envelope failed validation.');
  }
  const secrets: Record<string, EncryptedBlob> = Object.create(null);
  for (const [id, blob] of Object.entries(obj.secrets as Record<string, unknown>)) {
    if (!/^[a-f0-9]{16,64}$/.test(id) || !isEncryptedBlob(blob)) {
      throw new VaultError('CORRUPT', 'Encrypted vault contains an invalid secret record.');
    }
    secrets[id] = { iv: blob.iv, ct: blob.ct };
  }
  return {
    v: 1,
    kdf: {
      name: 'PBKDF2',
      hash: 'SHA-256',
      iterations: kdf.iterations,
      salt: kdf.salt,
    },
    profile: { iv: obj.profile.iv, ct: obj.profile.ct },
    secrets,
  };
}

function normalizeProfileData(raw: unknown): VaultProfileData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new VaultError('CORRUPT', 'Decrypted vault profile is invalid.');
  }
  const obj = raw as Record<string, unknown>;
  const passwordIndex: Record<string, string> = Object.create(null);
  if (obj.passwordIndex && typeof obj.passwordIndex === 'object' && !Array.isArray(obj.passwordIndex)) {
    for (const [deviceKey, secretId] of Object.entries(obj.passwordIndex as Record<string, unknown>)) {
      if (deviceKey && typeof secretId === 'string' && /^[a-f0-9]{16,64}$/.test(secretId)) {
        passwordIndex[deviceKey] = secretId;
      }
    }
  }
  const idServer = typeof obj.idServer === 'string' ? obj.idServer : '';
  const serverKey = typeof obj.serverKey === 'string' ? obj.serverKey : '';
  return {
    mode: obj.mode === 'direct' ? 'direct' : 'id',
    host: typeof obj.host === 'string' ? obj.host : '',
    port: typeof obj.port === 'string' ? obj.port : '21118',
    peerId: typeof obj.peerId === 'string' ? obj.peerId : '',
    idServer,
    relayServer: typeof obj.relayServer === 'string' ? obj.relayServer : '',
    serverKey,
    forceRelay: obj.forceRelay === true,
    directWssProfiles: loadWssProfiles({
      idServer,
      serverKey,
      directWssProfiles: obj.directWssProfiles as WssProfiles | undefined,
    }),
    devices: normalizeSavedDevices(obj.devices),
    passwordIndex,
  };
}

function stripPasswordIndex(data: VaultProfileData): VaultProfileContent {
  return {
    mode: data.mode,
    host: data.host,
    port: data.port,
    peerId: data.peerId,
    idServer: data.idServer,
    relayServer: data.relayServer,
    serverKey: data.serverKey,
    forceRelay: data.forceRelay,
    directWssProfiles: data.directWssProfiles,
    devices: data.devices,
  };
}

/** Keep the current server and its key together. An older key must never be paired with a new host. */
export function mergeLegacyProfile(current: VaultProfileContent, legacy: VaultProfileContent): VaultProfileContent {
  const server = current.idServer || current.serverKey || current.relayServer ? current : legacy;
  const direct = current.host ? current : legacy;
  const byKey = new Map(current.devices.map(device => [device.key, device]));
  for (const device of legacy.devices) {
    const existing = byKey.get(device.key);
    byKey.set(device.key, existing ? {
      ...existing,
      alias: existing.alias || device.alias,
      favorite: existing.favorite || device.favorite,
    } : device);
  }
  return {
    mode: current.host || current.peerId || current.idServer ? current.mode : legacy.mode,
    host: direct.host,
    port: direct.port,
    peerId: current.peerId || legacy.peerId,
    idServer: server.idServer,
    relayServer: server.relayServer,
    serverKey: server.serverKey,
    forceRelay: server.forceRelay,
    directWssProfiles: {
      addresses: { ...legacy.directWssProfiles.addresses, ...current.directWssProfiles.addresses },
      legacyServer: current.directWssProfiles.legacyServer ?? legacy.directWssProfiles.legacyServer,
    },
    devices: [...byKey.values()].sort((a, b) => b.lastConnectedAt - a.lastConnectedAt),
  };
}

async function deriveVaultKey(
  masterPassword: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<CryptoKey> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new VaultError('STORAGE_UNAVAILABLE', 'Web Crypto API is unavailable in this environment.');
  }
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(masterPassword),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  // Non-exportable AES-256-GCM key held strictly in JS memory.
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptJson(key: CryptoKey, value: unknown, aad: string): Promise<EncryptedBlob> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = encoder.encode(JSON.stringify(value));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
    key,
    plain,
  );
  return {
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(encrypted)),
  };
}

async function decryptJson(key: CryptoKey, blob: EncryptedBlob, aad: string): Promise<unknown> {
  const iv = bytesFromBase64(blob.iv);
  const ct = bytesFromBase64(blob.ct);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
    key,
    ct,
  );
  return JSON.parse(decoder.decode(plain));
}

export interface VaultStorageBackend {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface VaultManagerOptions {
  storage?: VaultStorageBackend;
  iterations?: number;
  minIterations?: number;
}

function defaultStorage(): VaultStorageBackend {
  if (typeof window === 'undefined' || !window.localStorage) {
    throw new VaultError('STORAGE_UNAVAILABLE', 'Browser local storage is unavailable.');
  }
  return window.localStorage;
}

export class VaultManager {
  private readonly getStorage: () => VaultStorageBackend;
  private readonly iterations: number;
  private readonly minIterations: number;
  private activeKey: CryptoKey | null = null;
  private activeSnapshot: string | null = null;
  private unlockedProfile: VaultProfileContent | null = null;
  private passwordIndex: Record<string, string> = Object.create(null);
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options: VaultManagerOptions = {}) {
    this.getStorage = options.storage ? () => options.storage! : defaultStorage;
    this.iterations = options.iterations ?? VAULT_DEFAULT_ITERATIONS;
    this.minIterations = options.minIterations ?? MIN_ACCEPTED_ITERATIONS;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    // Serialize browser writes across tabs where Web Locks are available.
    const run = () => typeof window !== 'undefined' && window.navigator?.locks
      ? window.navigator.locks.request(VAULT_STORAGE_KEY, task)
      : task();
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => {});
    return next;
  }

  private readRawEnvelope(): string | null {
    try {
      return this.getStorage().getItem(VAULT_STORAGE_KEY);
    } catch {
      return null;
    }
  }

  hasVault(): boolean {
    return this.readRawEnvelope() !== null;
  }

  getStatus(): VaultStatus {
    if (!this.hasVault()) {
      this.lock();
      return 'unconfigured';
    }
    return this.activeKey ? 'unlocked' : 'locked';
  }

  getPasswordKeys(): ReadonlySet<string> {
    return new Set(Object.keys(this.passwordIndex));
  }

  getUnlockedProfile(): VaultProfileContent | null {
    return this.activeKey ? this.unlockedProfile : null;
  }

  /** A stale tab must not write its pre-import device list or password index back to storage. */
  syncExternalChange(): VaultStatus {
    const raw = this.readRawEnvelope();
    if (raw !== this.activeSnapshot) this.lock();
    return !raw ? 'unconfigured' : this.activeKey ? 'unlocked' : 'locked';
  }

  private currentEnvelope(raw: string): VaultEnvelope {
    if (raw !== this.activeSnapshot) {
      this.lock();
      throw new VaultError('CHANGED', 'Vault changed in another tab.');
    }
    return parseEnvelope(raw, this.minIterations);
  }

  private commitUpdate(previous: string, envelope: VaultEnvelope): void {
    if (this.activeSnapshot !== previous || this.readRawEnvelope() !== previous) {
      this.lock();
      throw new VaultError('CHANGED', 'Vault changed during the update.');
    }
    const updated = JSON.stringify(envelope);
    try {
      const storage = this.getStorage();
      storage.setItem(VAULT_STORAGE_KEY, updated);
      if (storage.getItem(VAULT_STORAGE_KEY) !== updated) throw new Error('Vault read-back failed.');
    } catch {
      throw new VaultError('STORAGE_UNAVAILABLE', 'Failed to persist encrypted vault.');
    }
    this.activeSnapshot = updated;
  }

  lock(): void {
    this.activeKey = null;
    this.activeSnapshot = null;
    this.unlockedProfile = null;
    this.passwordIndex = Object.create(null);
  }

  async setup(
    masterPassword: string,
    initialProfile: VaultProfileContent,
    initialPasswords: Readonly<Record<string, string>> = {},
  ): Promise<VaultUnlockResult> {
    if (masterPassword.length < VAULT_MIN_PASSWORD_LENGTH) {
      throw new VaultError('WEAK_PASSWORD', `Master password must be at least ${VAULT_MIN_PASSWORD_LENGTH} characters.`);
    }
    return this.enqueue(async () => {
      if (this.hasVault()) throw new VaultError('CHANGED', 'A vault already exists.');
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const saltB64 = bytesToBase64(salt);
      const key = await deriveVaultKey(masterPassword, salt, this.iterations);
      const kdf: VaultEnvelope['kdf'] = { name: 'PBKDF2', hash: 'SHA-256', iterations: this.iterations, salt: saltB64 };
      return this.storeImport(null, key, kdf, { ...initialProfile, passwordIndex: Object.create(null) }, {}, initialPasswords);
    });
  }

  async importLegacy(profile: VaultProfileContent, passwords: Readonly<Record<string, string>>): Promise<VaultUnlockResult> {
    return this.enqueue(async () => {
      const key = this.activeKey;
      const raw = this.readRawEnvelope();
      if (!key || !raw) throw new VaultError('LOCKED', 'Unlock the vault before importing.');
      const envelope = this.currentEnvelope(raw);
      const current = normalizeProfileData(await decryptJson(key, envelope.profile, PROFILE_AAD));
      const merged = { ...mergeLegacyProfile(current, profile), passwordIndex: current.passwordIndex };
      return this.storeImport(raw, key, envelope.kdf, merged, envelope.secrets, passwords);
    });
  }

  private async storeImport(
    previous: string | null,
    key: CryptoKey,
    kdf: VaultEnvelope['kdf'],
    profile: VaultProfileData,
    secrets: VaultEnvelope['secrets'],
    passwords: Readonly<Record<string, string>>,
  ): Promise<VaultUnlockResult> {
    const added = new Map<string, string>();
    for (const [deviceKey, password] of Object.entries(passwords)) {
      if (!deviceKey || !password) continue;
      const existing = profile.passwordIndex[deviceKey];
      if (existing && secrets[existing]) {
        // A missing entry can be repaired. Never discard a legacy copy on the strength of a broken index.
        try {
          const current = await decryptJson(key, secrets[existing], SECRET_AAD_PREFIX + existing);
          if (typeof current === 'string' && current) continue;
        } catch { /* Refuse to clean up when the current password cannot be verified. */ }
        throw new VaultError('CORRUPT', 'An existing password cannot be verified.');
      }
      const id = randomSecretId();
      secrets[id] = await encryptJson(key, password, SECRET_AAD_PREFIX + id);
      profile.passwordIndex[deviceKey] = id;
      added.set(id, password);
    }
    const blob = await encryptJson(key, profile, PROFILE_AAD);
    const next = JSON.stringify({ v: 1, kdf, profile: blob, secrets });
    const changed = () => previous !== null && this.activeKey !== key;
    const storage = this.getStorage();
    try {
      if (changed() || storage.getItem(VAULT_STORAGE_KEY) !== previous) {
        throw new VaultError('CHANGED', 'Vault changed during import.');
      }
      storage.setItem(VAULT_STORAGE_KEY, next);
      const stored = storage.getItem(VAULT_STORAGE_KEY);
      if (stored !== next) throw new VaultError('CHANGED', 'Vault read-back failed.');
      const persisted = parseEnvelope(stored, this.minIterations);
      const verified = await decryptJson(key, persisted.profile, PROFILE_AAD);
      if (JSON.stringify(verified) !== JSON.stringify(profile)) throw new Error('Profile mismatch');
      for (const [id, password] of added) {
        if (await decryptJson(key, persisted.secrets[id], SECRET_AAD_PREFIX + id) !== password) {
          throw new Error('Password mismatch');
        }
      }
      if (changed() || storage.getItem(VAULT_STORAGE_KEY) !== next) {
        throw new VaultError('CHANGED', 'Vault changed during verification.');
      }
    } catch (error) {
      // Never roll back another tab's edits. The caller still has all legacy records.
      try {
        if (storage.getItem(VAULT_STORAGE_KEY) === next) {
          if (previous === null) storage.removeItem(VAULT_STORAGE_KEY);
          else storage.setItem(VAULT_STORAGE_KEY, previous);
        }
      } catch { /* Storage may have become unavailable. */ }
      if (error instanceof VaultError) throw error;
      throw new VaultError('STORAGE_UNAVAILABLE', 'Could not save and verify the encrypted vault.');
    }
    this.activeKey = key;
    this.activeSnapshot = next;
    this.unlockedProfile = stripPasswordIndex(profile);
    this.passwordIndex = profile.passwordIndex;
    return { profile: this.unlockedProfile, passwordKeys: this.getPasswordKeys() };
  }

  /** Decrypts ONLY the profile metadata and password key index — never decrypts device passwords eagerly. */
  async unlock(masterPassword: string): Promise<VaultUnlockResult> {
    const raw = this.readRawEnvelope();
    if (!raw) throw new VaultError('UNCONFIGURED', 'No encrypted vault is configured.');
    const envelope = parseEnvelope(raw, this.minIterations);
    let salt: Uint8Array<ArrayBuffer>;
    try {
      salt = bytesFromBase64(envelope.kdf.salt);
    } catch {
      throw new VaultError('CORRUPT', 'Vault salt is corrupted.');
    }
    const key = await deriveVaultKey(masterPassword, salt, envelope.kdf.iterations);
    let decrypted: unknown;
    try {
      decrypted = await decryptJson(key, envelope.profile, PROFILE_AAD);
    } catch {
      throw new VaultError('INVALID_PASSWORD', 'Incorrect master password.');
    }
    const profileData = normalizeProfileData(decrypted);
    // Prune any index pointers whose secret blobs no longer exist.
    const validIndex: Record<string, string> = Object.create(null);
    for (const [deviceKey, secretId] of Object.entries(profileData.passwordIndex)) {
      if (Object.hasOwn(envelope.secrets, secretId)) {
        validIndex[deviceKey] = secretId;
      }
    }
    if (raw !== this.readRawEnvelope()) throw new VaultError('CHANGED', 'Vault changed during unlock.');
    this.activeKey = key;
    this.activeSnapshot = raw;
    this.unlockedProfile = stripPasswordIndex(profileData);
    this.passwordIndex = validIndex;
    return {
      profile: this.unlockedProfile,
      passwordKeys: new Set(Object.keys(validIndex)),
    };
  }

  async saveProfile(profile: VaultProfileContent): Promise<void> {
    return this.enqueue(async () => {
      if (!this.activeKey) return;
      const raw = this.readRawEnvelope();
      if (!raw) throw new VaultError('UNCONFIGURED', 'No encrypted vault is configured.');
      const envelope = this.currentEnvelope(raw);
      const profileData: VaultProfileData = { ...profile, passwordIndex: { ...this.passwordIndex } };
      envelope.profile = await encryptJson(this.activeKey, profileData, PROFILE_AAD);
      this.commitUpdate(raw, envelope);
      this.unlockedProfile = stripPasswordIndex(profileData);
    });
  }

  /** On-demand decryption for a single remote device password right before connecting. */
  async readPassword(deviceKey: string): Promise<string> {
    if (!deviceKey) return '';
    const key = this.activeKey;
    if (!key) return '';
    const secretId = this.passwordIndex[deviceKey];
    if (!secretId) return '';
    const raw = this.readRawEnvelope();
    if (!raw) return '';
    const envelope = this.currentEnvelope(raw);
    const blob = envelope.secrets[secretId];
    if (!blob) return '';
    const plain = await decryptJson(key, blob, SECRET_AAD_PREFIX + secretId);
    if (key !== this.activeKey) return '';
    if (typeof plain !== 'string') throw new VaultError('CORRUPT', 'Invalid stored device password.');
    return plain;
  }

  async writePassword(
    deviceKey: string,
    password: string,
    profile: VaultProfileContent,
  ): Promise<ReadonlySet<string>> {
    if (!deviceKey) return this.getPasswordKeys();
    if (!password) return this.deletePassword(deviceKey, profile);
    return this.enqueue(async () => {
      if (!this.activeKey) throw new VaultError('LOCKED', 'Vault is locked.');
      const raw = this.readRawEnvelope();
      if (!raw) throw new VaultError('UNCONFIGURED', 'No encrypted vault is configured.');
      const envelope = this.currentEnvelope(raw);
      const previousId = this.passwordIndex[deviceKey];
      const nextId = randomSecretId();
      envelope.secrets[nextId] = await encryptJson(this.activeKey, password, SECRET_AAD_PREFIX + nextId);
      if (previousId && previousId !== nextId) delete envelope.secrets[previousId];
      const nextIndex: Record<string, string> = { ...this.passwordIndex, [deviceKey]: nextId };
      envelope.profile = await encryptJson(this.activeKey, { ...profile, passwordIndex: nextIndex }, PROFILE_AAD);
      this.commitUpdate(raw, envelope);
      this.passwordIndex = nextIndex;
      return new Set(Object.keys(nextIndex));
    });
  }

  async deletePassword(deviceKey: string, profile: VaultProfileContent): Promise<ReadonlySet<string>> {
    if (!deviceKey) return this.getPasswordKeys();
    return this.enqueue(async () => {
      if (!this.activeKey) return new Set<string>();
      const secretId = this.passwordIndex[deviceKey];
      if (!secretId) return this.getPasswordKeys();
      const raw = this.readRawEnvelope();
      if (!raw) return new Set<string>();
      const envelope = this.currentEnvelope(raw);
      delete envelope.secrets[secretId];
      const nextIndex: Record<string, string> = { ...this.passwordIndex };
      delete nextIndex[deviceKey];
      envelope.profile = await encryptJson(this.activeKey, { ...profile, passwordIndex: nextIndex }, PROFILE_AAD);
      this.commitUpdate(raw, envelope);
      this.passwordIndex = nextIndex;
      return new Set(Object.keys(nextIndex));
    });
  }

  async clearPasswords(profile: VaultProfileContent): Promise<ReadonlySet<string>> {
    const key = this.activeKey;
    return this.enqueue(async () => {
      if (!key || key !== this.activeKey) throw new VaultError('LOCKED', 'Unlock the vault before clearing passwords.');
      const raw = this.readRawEnvelope();
      if (!raw) throw new VaultError('STORAGE_UNAVAILABLE', 'Could not read the encrypted vault.');
      const envelope = this.currentEnvelope(raw);
      envelope.secrets = Object.create(null);
      const nextIndex: Record<string, string> = Object.create(null);
      envelope.profile = await encryptJson(key, { ...profile, passwordIndex: nextIndex }, PROFILE_AAD);
      this.commitUpdate(raw, envelope);
      this.passwordIndex = nextIndex;
      return new Set<string>();
    });
  }

  async changeMasterPassword(currentPassword: string, newPassword: string): Promise<void> {
    if (newPassword.length < VAULT_MIN_PASSWORD_LENGTH) {
      throw new VaultError('WEAK_PASSWORD', `Master password must be at least ${VAULT_MIN_PASSWORD_LENGTH} characters.`);
    }
    return this.enqueue(async () => {
      const raw = this.readRawEnvelope();
      if (!raw) throw new VaultError('UNCONFIGURED', 'No encrypted vault is configured.');
      const envelope = this.currentEnvelope(raw);
      const currentSalt = bytesFromBase64(envelope.kdf.salt);
      const currentKey = await deriveVaultKey(currentPassword, currentSalt, envelope.kdf.iterations);
      let decryptedProfile: unknown;
      try {
        decryptedProfile = await decryptJson(currentKey, envelope.profile, PROFILE_AAD);
      } catch {
        throw new VaultError('INVALID_PASSWORD', 'Current master password is incorrect.');
      }
      const profileData = normalizeProfileData(decryptedProfile);
      const nextSalt = crypto.getRandomValues(new Uint8Array(16));
      const nextSaltB64 = bytesToBase64(nextSalt);
      const nextKey = await deriveVaultKey(newPassword, nextSalt, this.iterations);
      const nextSecrets: Record<string, EncryptedBlob> = Object.create(null);
      const nextIndex: Record<string, string> = Object.create(null);
      for (const [deviceKey, oldId] of Object.entries(profileData.passwordIndex)) {
        const blob = envelope.secrets[oldId];
        if (!blob) continue;
        const plain = await decryptJson(currentKey, blob, SECRET_AAD_PREFIX + oldId);
        if (typeof plain !== 'string' || !plain) continue;
        const newId = randomSecretId();
        nextSecrets[newId] = await encryptJson(nextKey, plain, SECRET_AAD_PREFIX + newId);
        nextIndex[deviceKey] = newId;
      }
      const nextProfile: VaultProfileData = { ...stripPasswordIndex(profileData), passwordIndex: nextIndex };
      const nextEnvelope: VaultEnvelope = {
        v: 1,
        kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: this.iterations, salt: nextSaltB64 },
        profile: await encryptJson(nextKey, nextProfile, PROFILE_AAD),
        secrets: nextSecrets,
      };
      this.commitUpdate(raw, nextEnvelope);
      this.activeKey = nextKey;
      this.passwordIndex = nextIndex;
    });
  }

  destroy(): void {
    let removed: boolean;
    try {
      const storage = this.getStorage();
      storage.removeItem(VAULT_STORAGE_KEY);
      removed = storage.getItem(VAULT_STORAGE_KEY) === null;
    } catch {
      removed = false;
    }
    if (!removed) throw new VaultError('STORAGE_UNAVAILABLE', 'Could not verify removal of the encrypted vault.');
    this.lock();
  }
}

export const defaultVault = new VaultManager();
