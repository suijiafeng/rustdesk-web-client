// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import { isValidDevicePassword } from '../../shared/connectionInput';
import type { ConnectionMode } from '../types';
import { normalizeSavedDevices, type SavedDevice } from './devices';
import { loadWssProfiles, type WssProfiles } from './directWss/profiles';
import { canonicalPasswordKey, canonicalProfileKey } from './serverIdentity';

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
    readonly code: 'LOCKED' | 'UNCONFIGURED' | 'INVALID_PASSWORD' | 'WEAK_PASSWORD' | 'PASSWORD_FORMAT'
      | 'CORRUPT' | 'STORAGE_UNAVAILABLE' | 'CHANGED',
    message: string,
  ) {
    super(message);
    this.name = 'VaultError';
  }
}

// Previously configured passwords must remain usable for unlock and key rotation.
export function newVaultPasswordError(password: unknown): VaultError | undefined {
  if (typeof password === 'string' && password.length < VAULT_MIN_PASSWORD_LENGTH) {
    return new VaultError('WEAK_PASSWORD', `Master password must be at least ${VAULT_MIN_PASSWORD_LENGTH} characters.`);
  }
  if (!isValidDevicePassword(password) || !password.trim()) {
    return new VaultError('PASSWORD_FORMAT', 'Invalid screen lock password format.');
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
  const mergedAddresses: Record<string, string> = { ...current.directWssProfiles.addresses };
  const currentProfileKeys = new Set(Object.keys(mergedAddresses).map(canonicalProfileKey));
  for (const [key, address] of Object.entries(legacy.directWssProfiles.addresses)) {
    if (!currentProfileKeys.has(canonicalProfileKey(key))) {
      mergedAddresses[key] = address;
    }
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
      addresses: mergedAddresses,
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

async function decryptPassword(key: CryptoKey, blob: EncryptedBlob, id: string): Promise<string> {
  let plain: unknown;
  try {
    plain = await decryptJson(key, blob, SECRET_AAD_PREFIX + id);
  } catch {
    throw new VaultError('CORRUPT', 'Could not decrypt the stored device password.');
  }
  if (typeof plain !== 'string' || !plain) throw new VaultError('CORRUPT', 'Invalid stored device password.');
  return plain;
}

async function decryptProfile(masterPassword: string, envelope: VaultEnvelope, assertCurrent: () => void) {
  let salt: Uint8Array<ArrayBuffer>;
  try {
    salt = bytesFromBase64(envelope.kdf.salt);
  } catch {
    throw new VaultError('CORRUPT', 'Vault salt is corrupted.');
  }
  const key = await deriveVaultKey(masterPassword, salt, envelope.kdf.iterations);
  assertCurrent();
  let decrypted: unknown;
  try {
    decrypted = await decryptJson(key, envelope.profile, PROFILE_AAD);
  } catch {
    throw new VaultError('INVALID_PASSWORD', 'Incorrect master password.');
  }
  return { key, profile: normalizeProfileData(decrypted) };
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

interface VaultUpdate {
  key: CryptoKey;
  raw: string;
  envelope: VaultEnvelope;
  assertCurrent: () => void;
}

export class VaultManager {
  private readonly getStorage: () => VaultStorageBackend;
  private readonly iterations: number;
  private readonly minIterations: number;
  private activeKey: CryptoKey | null = null;
  private activeSnapshot: string | null = null;
  private pendingImport: string | null = null;
  private unlockedProfile: VaultProfileContent | null = null;
  private passwordIndex: Record<string, string> = Object.create(null);
  private readonly passwordAliases = new Map<string, string[]>();
  private operationChain: Promise<void> = Promise.resolve();
  private lockGeneration = 0;

  constructor(options: VaultManagerOptions = {}) {
    this.getStorage = options.storage ? () => options.storage! : defaultStorage;
    this.iterations = options.iterations ?? VAULT_DEFAULT_ITERATIONS;
    this.minIterations = options.minIterations ?? MIN_ACCEPTED_ITERATIONS;
  }

  private enqueue<T>(task: (assertCurrent: () => void) => Promise<T>): Promise<T> {
    // Lock and reset take effect immediately, even while waiting for another tab or Web Crypto.
    const generation = this.lockGeneration;
    const assertCurrent = () => {
      if (generation !== this.lockGeneration) throw new VaultError('LOCKED', 'Vault was locked.');
    };
    const run = async () => {
      assertCurrent();
      return task(assertCurrent);
    };
    const next = this.operationChain.then(async () => {
      const result = typeof window !== 'undefined' && window.navigator?.locks
        ? await window.navigator.locks.request(VAULT_STORAGE_KEY, run)
        : await run();
      assertCurrent();
      return result;
    });
    // Keep only completion in the queue. A read may return a plaintext password.
    this.operationChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private enqueueUpdate<T>(task: (update: VaultUpdate) => Promise<T>): Promise<T> {
    const unlocked = this.activeKey !== null;
    return this.enqueue(async assertCurrent => {
      // A preceding password change may have rotated the key within this unlocked session.
      const key = this.activeKey;
      if (!unlocked || !key) throw new VaultError('LOCKED', 'Vault is locked.');
      const raw = this.currentSnapshot();
      return task({ key, raw, envelope: parseEnvelope(raw, this.minIterations), assertCurrent });
    });
  }

  private readRawEnvelope(): string | null {
    try {
      return this.getStorage().getItem(VAULT_STORAGE_KEY);
    } catch {
      throw new VaultError('STORAGE_UNAVAILABLE', 'Could not read the encrypted vault.');
    }
  }

  private peekRawEnvelope(): string | null {
    try {
      return this.readRawEnvelope();
    } catch {
      return null;
    }
  }

  hasVault(): boolean {
    return this.peekRawEnvelope() !== null;
  }

  getStatus(): VaultStatus {
    if (!this.hasVault()) {
      if (this.activeKey) this.lock();
      return 'unconfigured';
    }
    return this.activeKey ? 'unlocked' : 'locked';
  }

  getLockGeneration(): number {
    return this.lockGeneration;
  }

  getPasswordKeys(purpose: 'login' | 'cleanup' = 'login'): ReadonlySet<string> {
    const available = new Set<string>();
    for (const [key, aliases] of this.passwordAliases) {
      if (purpose === 'cleanup' || aliases.length === 1) available.add(key);
    }
    return available;
  }

  get storedPasswordCount(): number {
    return this.passwordAliases.size;
  }

  getUnlockedProfile(): VaultProfileContent | null {
    return this.activeKey ? this.unlockedProfile : null;
  }

  /** A stale tab must not write its pre-import device list or password index back to storage. */
  syncExternalChange(): VaultStatus {
    const raw = this.peekRawEnvelope();
    // During read-back verification only this exact local write is expected.
    if (this.activeKey && raw !== (this.pendingImport ?? this.activeSnapshot)) this.lock();
    return raw === null ? 'unconfigured' : this.activeKey ? 'unlocked' : 'locked';
  }

  private currentSnapshot(): string {
    const raw = this.readRawEnvelope();
    if (raw === null || raw !== this.activeSnapshot) {
      this.lock();
      throw new VaultError('CHANGED', 'Vault changed in another tab.');
    }
    return raw;
  }

  private activate(key: CryptoKey, raw: string, profile: VaultProfileData): VaultUnlockResult {
    this.activeKey = key;
    this.activeSnapshot = raw;
    this.unlockedProfile = stripPasswordIndex(profile);
    this.passwordIndex = profile.passwordIndex;
    // Index existing records without decrypting or rewriting them. Ambiguous
    // credentials stay encrypted until explicitly replaced or removed.
    this.passwordAliases.clear();
    for (const stored of Object.keys(this.passwordIndex)) {
      const canonical = canonicalPasswordKey(stored);
      const aliases = this.passwordAliases.get(canonical);
      if (aliases) aliases.push(stored);
      else this.passwordAliases.set(canonical, [stored]);
    }
    return { profile: this.unlockedProfile, passwordKeys: this.getPasswordKeys() };
  }

  private commitUpdate({ key, raw, envelope, assertCurrent }: VaultUpdate, profile: VaultProfileData): VaultUnlockResult {
    assertCurrent();
    if (this.activeSnapshot !== raw || this.readRawEnvelope() !== raw) {
      this.lock();
      throw new VaultError('CHANGED', 'Vault changed during the update.');
    }
    const updated = JSON.stringify(envelope);
    let stored: string | null;
    try {
      const storage = this.getStorage();
      storage.setItem(VAULT_STORAGE_KEY, updated);
      stored = storage.getItem(VAULT_STORAGE_KEY);
    } catch {
      throw new VaultError('STORAGE_UNAVAILABLE', 'Failed to persist encrypted vault.');
    }
    assertCurrent();
    if (stored === raw) throw new VaultError('STORAGE_UNAVAILABLE', 'Vault write was ignored.');
    if (stored !== updated) {
      this.lock();
      throw new VaultError('CHANGED', 'Vault changed during verification.');
    }
    return this.activate(key, updated, profile);
  }

  lock(): void {
    this.lockGeneration++;
    this.activeKey = null;
    this.activeSnapshot = null;
    this.pendingImport = null;
    this.unlockedProfile = null;
    this.passwordIndex = Object.create(null);
    this.passwordAliases.clear();
  }

  async setup(
    masterPassword: string,
    initialProfile: VaultProfileContent,
    initialPasswords: Readonly<Record<string, string>> = {},
  ): Promise<VaultUnlockResult> {
    const error = newVaultPasswordError(masterPassword);
    if (error) throw error;
    return this.enqueue(async assertCurrent => {
      if (this.readRawEnvelope() !== null) throw new VaultError('CHANGED', 'A vault already exists.');
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const saltB64 = bytesToBase64(salt);
      const key = await deriveVaultKey(masterPassword, salt, this.iterations);
      assertCurrent();
      const kdf: VaultEnvelope['kdf'] = { name: 'PBKDF2', hash: 'SHA-256', iterations: this.iterations, salt: saltB64 };
      return this.storeImport(null, key, kdf, { ...initialProfile, passwordIndex: Object.create(null) }, {}, initialPasswords, assertCurrent);
    });
  }

  async importLegacy(profile: VaultProfileContent, passwords: Readonly<Record<string, string>>): Promise<VaultUnlockResult> {
    return this.enqueueUpdate(async ({ key, raw, envelope, assertCurrent }) => {
      const current = normalizeProfileData(await decryptJson(key, envelope.profile, PROFILE_AAD));
      assertCurrent();
      const merged = { ...mergeLegacyProfile(current, profile), passwordIndex: current.passwordIndex };
      return this.storeImport(raw, key, envelope.kdf, merged, envelope.secrets, passwords, assertCurrent);
    });
  }

  private async storeImport(
    previous: string | null,
    key: CryptoKey,
    kdf: VaultEnvelope['kdf'],
    profile: VaultProfileData,
    secrets: VaultEnvelope['secrets'],
    passwords: Readonly<Record<string, string>>,
    assertCurrent: () => void,
  ): Promise<VaultUnlockResult> {
    const added = new Map<string, string>();
    const existingByCanonical = new Map<string, string[]>();
    for (const [storedKey, id] of Object.entries(profile.passwordIndex)) {
      if (!id || !secrets[id]) continue;
      const canonical = canonicalPasswordKey(storedKey);
      const ids = existingByCanonical.get(canonical);
      if (ids) ids.push(id);
      else existingByCanonical.set(canonical, [id]);
    }
    for (const [deviceKey, password] of Object.entries(passwords)) {
      if (!deviceKey || !password) continue;
      const existingIds = existingByCanonical.get(canonicalPasswordKey(deviceKey));
      if (existingIds) {
        // A missing entry can be repaired. Never discard a legacy copy on the strength of a broken index.
        for (const id of existingIds) {
          await decryptPassword(key, secrets[id], id);
          assertCurrent();
        }
        continue;
      }
      const id = randomSecretId();
      secrets[id] = await encryptJson(key, password, SECRET_AAD_PREFIX + id);
      assertCurrent();
      profile.passwordIndex[deviceKey] = id;
      added.set(id, password);
    }
    const blob = await encryptJson(key, profile, PROFILE_AAD);
    assertCurrent();
    const next = JSON.stringify({ v: 1, kdf, profile: blob, secrets });
    let storage: VaultStorageBackend | undefined;
    try {
      storage = this.getStorage();
      if (storage.getItem(VAULT_STORAGE_KEY) !== previous) {
        throw new VaultError('CHANGED', 'Vault changed during import.');
      }
      this.pendingImport = next;
      storage.setItem(VAULT_STORAGE_KEY, next);
      const stored = storage.getItem(VAULT_STORAGE_KEY);
      if (stored !== next) throw new VaultError('CHANGED', 'Vault read-back failed.');
      const persisted = parseEnvelope(stored, this.minIterations);
      const verified = await decryptJson(key, persisted.profile, PROFILE_AAD);
      if (JSON.stringify(verified) !== JSON.stringify(profile)) throw new Error('Profile mismatch');
      for (const [id, password] of added) {
        assertCurrent();
        if (await decryptJson(key, persisted.secrets[id], SECRET_AAD_PREFIX + id) !== password) {
          throw new Error('Password mismatch');
        }
      }
      assertCurrent();
      if (storage.getItem(VAULT_STORAGE_KEY) !== next) {
        throw new VaultError('CHANGED', 'Vault changed during verification.');
      }
    } catch (error) {
      this.pendingImport = null;
      // Never roll back another tab's edits. The caller still has all legacy records.
      try {
        if (storage && storage.getItem(VAULT_STORAGE_KEY) === next) {
          if (previous === null) storage.removeItem(VAULT_STORAGE_KEY);
          else storage.setItem(VAULT_STORAGE_KEY, previous);
        }
      } catch { /* Storage may have become unavailable. */ }
      if (error instanceof VaultError) {
        if (error.code === 'CHANGED') this.syncExternalChange();
        throw error;
      }
      throw new VaultError('STORAGE_UNAVAILABLE', 'Could not save and verify the encrypted vault.');
    }
    this.pendingImport = null;
    return this.activate(key, next, profile);
  }

  /** Decrypts ONLY the profile metadata and password key index — never decrypts device passwords eagerly. */
  async unlock(masterPassword: string): Promise<VaultUnlockResult> {
    return this.enqueue(async assertCurrent => {
      const raw = this.readRawEnvelope();
      if (raw === null) throw new VaultError('UNCONFIGURED', 'No encrypted vault is configured.');
      const envelope = parseEnvelope(raw, this.minIterations);
      const { key, profile } = await decryptProfile(masterPassword, envelope, assertCurrent);
      assertCurrent();
      // Prune any index pointers whose secret blobs no longer exist.
      for (const [deviceKey, id] of Object.entries(profile.passwordIndex)) {
        if (!Object.hasOwn(envelope.secrets, id)) delete profile.passwordIndex[deviceKey];
      }
      if (raw !== this.readRawEnvelope()) {
        this.lock();
        throw new VaultError('CHANGED', 'Vault changed during unlock.');
      }
      return this.activate(key, raw, profile);
    });
  }

  private updateProfile(
    profile: VaultProfileContent,
    editPasswords?: (update: VaultUpdate) => Promise<Record<string, string> | null>,
  ): Promise<ReadonlySet<string> | null> {
    return this.enqueueUpdate(async update => {
      const passwordIndex = editPasswords ? await editPasswords(update) : this.passwordIndex;
      update.assertCurrent();
      if (!passwordIndex) return null;
      const nextProfile = { ...profile, passwordIndex };
      update.envelope.profile = await encryptJson(update.key, nextProfile, PROFILE_AAD);
      return this.commitUpdate(update, nextProfile).passwordKeys;
    });
  }

  async saveProfile(profile: VaultProfileContent): Promise<void> {
    await this.updateProfile(profile);
  }

  /** On-demand decryption for a single remote device password right before connecting. */
  async readPassword(deviceKey: string): Promise<string> {
    if (!deviceKey || !this.activeKey) return '';
    try {
      return await this.enqueueUpdate(async ({ key, envelope, assertCurrent }) => {
        const aliases = this.passwordAliases.get(canonicalPasswordKey(deviceKey));
        if (aliases?.length !== 1) return '';
        const secretId = this.passwordIndex[aliases[0]];
        if (!secretId || !Object.hasOwn(envelope.secrets, secretId)) return '';
        const plain = await decryptPassword(key, envelope.secrets[secretId], secretId);
        assertCurrent();
        this.currentSnapshot();
        return plain;
      });
    } catch (error) {
      if (error instanceof VaultError && error.code === 'LOCKED') return '';
      throw error;
    }
  }

  private removePasswordAliases(canonical: string, envelope: VaultEnvelope): Record<string, string> {
    const nextIndex: Record<string, string> = Object.assign(Object.create(null), this.passwordIndex);
    for (const stored of this.passwordAliases.get(canonical) ?? []) {
      delete envelope.secrets[nextIndex[stored]];
      delete nextIndex[stored];
    }
    return nextIndex;
  }

  async writePassword(
    deviceKey: string,
    password: string,
    profile: VaultProfileContent,
  ): Promise<ReadonlySet<string> | null> {
    if (!deviceKey) return null;
    if (!isValidDevicePassword(password)) throw new VaultError('PASSWORD_FORMAT', 'Invalid device password format.');
    if (!password) return this.deletePassword(deviceKey, profile);
    return this.updateProfile(profile, async ({ key, envelope }) => {
      const canonical = canonicalPasswordKey(deviceKey);
      const nextId = randomSecretId();
      const nextIndex = this.removePasswordAliases(canonical, envelope);
      nextIndex[canonical] = nextId;
      envelope.secrets[nextId] = await encryptJson(key, password, SECRET_AAD_PREFIX + nextId);
      return nextIndex;
    });
  }

  async deletePassword(
    deviceKey: string,
    profile: VaultProfileContent,
    rejectedPassword?: string,
  ): Promise<ReadonlySet<string> | null> {
    if (!deviceKey) return null;
    return this.updateProfile(profile, async ({ key, envelope }) => {
      const canonical = canonicalPasswordKey(deviceKey);
      const aliases = this.passwordAliases.get(canonical);
      if (!aliases) return null;
      // Compare inside the same queued update, so a newly remembered password always survives.
      if (rejectedPassword !== undefined) {
        if (aliases.length !== 1) return null;
        const secretId = this.passwordIndex[aliases[0]];
        const current = await decryptPassword(key, envelope.secrets[secretId], secretId);
        if (current !== rejectedPassword) return null;
      }
      return this.removePasswordAliases(canonical, envelope);
    });
  }

  async clearPasswords(profile: VaultProfileContent): Promise<ReadonlySet<string> | null> {
    return this.updateProfile(profile, async ({ envelope }) => {
      envelope.secrets = Object.create(null);
      return Object.create(null);
    });
  }

  async changeMasterPassword(currentPassword: string, newPassword: string): Promise<void> {
    return this.enqueueUpdate(async update => {
      const error = newVaultPasswordError(newPassword);
      if (error) throw error;
      const { envelope, assertCurrent } = update;
      const { key: currentKey, profile } = await decryptProfile(currentPassword, envelope, assertCurrent);
      assertCurrent();
      const nextSalt = crypto.getRandomValues(new Uint8Array(16));
      const nextSaltB64 = bytesToBase64(nextSalt);
      const nextKey = await deriveVaultKey(newPassword, nextSalt, this.iterations);
      assertCurrent();
      const nextSecrets: Record<string, EncryptedBlob> = Object.create(null);
      const nextIndex: Record<string, string> = Object.create(null);
      for (const [deviceKey, oldId] of Object.entries(profile.passwordIndex)) {
        const blob = envelope.secrets[oldId];
        if (!blob) continue;
        const plain = await decryptPassword(currentKey, blob, oldId);
        assertCurrent();
        const newId = randomSecretId();
        nextSecrets[newId] = await encryptJson(nextKey, plain, SECRET_AAD_PREFIX + newId);
        assertCurrent();
        nextIndex[deviceKey] = newId;
      }
      const nextProfile: VaultProfileData = { ...profile, passwordIndex: nextIndex };
      const nextEnvelope: VaultEnvelope = {
        v: 1,
        kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: this.iterations, salt: nextSaltB64 },
        profile: await encryptJson(nextKey, nextProfile, PROFILE_AAD),
        secrets: nextSecrets,
      };
      this.commitUpdate({ ...update, key: nextKey, envelope: nextEnvelope }, nextProfile);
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
