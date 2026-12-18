// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import crypto from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const GATEWAY_SESSION_COOKIE = 'rd_gateway_session';
export const DEFAULT_SESSION_ABSOLUTE_TTL_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_SESSION_IDLE_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_PERSISTENT_SESSION_ABSOLUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_PERSISTENT_SESSION_IDLE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_SESSIONS = 1024;
const PERSIST_ACTIVITY_INTERVAL_MS = 60_000;
const PERSIST_DEBOUNCE_MS = 5_000;

interface PersistedGatewaySession {
  key: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  persistent: boolean;
}

interface GatewaySessionRecord extends PersistedGatewaySession {
  persistedLastSeenAt: number;
  sockets: Set<() => void>;
}

export interface GatewaySessionStoreOptions {
  absoluteTtlMs?: number;
  idleTtlMs?: number;
  persistentAbsoluteTtlMs?: number;
  persistentIdleTtlMs?: number;
  maxSessions?: number;
  storePath?: string;
  tokenScope?: string;
  onError?: (error: unknown) => void;
}

function hashSessionId(rawId: string): string {
  return crypto.createHash('sha256').update(rawId, 'utf8').digest('hex');
}

function hashTokenScope(tokenScope: string): string {
  return crypto.createHash('sha256').update('rd-gateway-token-v1:', 'utf8').update(tokenScope, 'utf8').digest('hex');
}

export function parseCookieHeader(
  header: string | string[] | undefined,
  name = GATEWAY_SESSION_COOKIE,
): string | null {
  if (!header) return null;
  const raw = Array.isArray(header) ? header.join('; ') : header;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    const value = part.slice(eq + 1).trim();
    if (!value || !/^[A-Za-z0-9_-]{16,128}$/.test(value)) return null;
    return value;
  }
  return null;
}

export function buildSessionCookie(
  value: string,
  { secure, clear = false, maxAgeSeconds }: { secure: boolean; clear?: boolean; maxAgeSeconds?: number },
): string {
  const parts = [
    `${GATEWAY_SESSION_COOKIE}=${clear ? '' : value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (secure) parts.push('Secure');
  if (clear) {
    parts.push('Max-Age=0');
  } else if (typeof maxAgeSeconds === 'number' && Number.isFinite(maxAgeSeconds) && maxAgeSeconds > 0) {
    parts.push(`Max-Age=${Math.floor(maxAgeSeconds)}`);
  }
  return parts.join('; ');
}

export class GatewaySessionStore {
  private readonly absoluteTtlMs: number;
  private readonly idleTtlMs: number;
  private readonly persistentAbsoluteTtlMs: number;
  private readonly persistentIdleTtlMs: number;
  private readonly maxSessions: number;
  private storePath: string;
  private lastSnapshot?: string;
  private readonly tokenDigest: string;
  private readonly onError?: (error: unknown) => void;
  private readonly sessions = new Map<string, GatewaySessionRecord>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  constructor(options: GatewaySessionStoreOptions = {}) {
    this.absoluteTtlMs = options.absoluteTtlMs ?? DEFAULT_SESSION_ABSOLUTE_TTL_MS;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
    this.persistentAbsoluteTtlMs = options.persistentAbsoluteTtlMs ?? DEFAULT_PERSISTENT_SESSION_ABSOLUTE_TTL_MS;
    this.persistentIdleTtlMs = this.persistentAbsoluteTtlMs > 0
      ? Math.min(options.persistentIdleTtlMs ?? DEFAULT_PERSISTENT_SESSION_IDLE_TTL_MS, this.persistentAbsoluteTtlMs)
      : 0;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.storePath = options.storePath?.trim() ? path.resolve(options.storePath.trim()) : '';
    this.tokenDigest = hashTokenScope(options.tokenScope ?? '');
    this.onError = options.onError;
    if (this.storePath) {
      this.loadFromDisk();
    }
  }

  get size(): number {
    return this.sessions.size;
  }

  private isExpired(record: Pick<GatewaySessionRecord, 'lastSeenAt' | 'expiresAt' | 'persistent'>, now: number): boolean {
    const idleTtl = record.persistent ? this.persistentIdleTtlMs : this.idleTtlMs;
    return now >= record.expiresAt || now - record.lastSeenAt >= idleTtl;
  }

  private prune(now: number): boolean {
    let removed = false;
    for (const record of this.sessions.values()) {
      if (this.isExpired(record, now)) {
        this.deleteRecord(record);
        removed = true;
      }
    }
    return removed;
  }

  private closeSockets(record: GatewaySessionRecord): void {
    for (const close of record.sockets) {
      try {
        close();
      } catch {
        // Ignore teardown errors for sockets already closing.
      }
    }
    record.sockets.clear();
  }

  private deleteRecord(record: GatewaySessionRecord): void {
    this.sessions.delete(record.key);
    this.closeSockets(record);
  }

  private schedulePersist(): void {
    if (!this.storePath || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      if (this.dirty) this.persistNow();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref();
  }

  private clearPersistTimer(): void {
    if (!this.persistTimer) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
  }

  private readSnapshot(): string | undefined {
    const stat = lstatSync(this.storePath, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile()) throw new Error('Gateway session store must be a regular file.');
    return readFileSync(this.storePath, 'utf8');
  }

  private persistNow(): boolean {
    this.clearPersistTimer();
    this.dirty = false;
    if (!this.storePath) return true;
    const payload = {
      version: 1,
      tokenDigest: this.tokenDigest,
      sessions: [...this.sessions.values()].map(record => ({
        key: record.key,
        createdAt: record.createdAt,
        lastSeenAt: record.lastSeenAt,
        expiresAt: record.expiresAt,
        persistent: record.persistent,
      })),
    };
    const tmpPath = `${this.storePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      mkdirSync(path.dirname(this.storePath), { recursive: true, mode: 0o700 });
      const snapshot = JSON.stringify(payload);
      writeFileSync(tmpPath, snapshot, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      // The configured path may have been replaced since startup.
      const current = this.readSnapshot();
      if (current !== undefined && current !== this.lastSnapshot) {
        throw new Error('Refusing to overwrite a changed gateway session store.');
      }
      renameSync(tmpPath, this.storePath);
      this.lastSnapshot = snapshot;
      for (const record of this.sessions.values()) {
        record.persistedLastSeenAt = record.lastSeenAt;
      }
      return true;
    } catch (error) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore temp file cleanup errors.
      }
      this.dirty = true;
      this.onError?.(error);
      return false;
    }
  }

  private loadFromDisk(now = Date.now()): void {
    if (!this.storePath) return;
    try {
      const raw = this.readSnapshot();
      if (raw === undefined) return;
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid gateway session store format.');
      }
      const data = parsed as Record<string, unknown>;
      if (data.version !== 1 || typeof data.tokenDigest !== 'string' ||
          !/^[a-f0-9]{64}$/.test(data.tokenDigest) || !Array.isArray(data.sessions)) {
        throw new Error('Unsupported gateway session store schema.');
      }
      this.lastSnapshot = raw;
      if (data.tokenDigest !== this.tokenDigest) {
        this.persistNow();
        return;
      }
      let modified = false;
      const loaded: PersistedGatewaySession[] = [];
      for (const entry of data.sessions) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          modified = true;
          continue;
        }
        const item = entry as Record<string, unknown>;
        if (
          typeof item.key !== 'string' ||
          !/^[a-f0-9]{64}$/.test(item.key) ||
          typeof item.lastSeenAt !== 'number' ||
          !Number.isFinite(item.lastSeenAt) ||
          typeof item.expiresAt !== 'number' ||
          !Number.isFinite(item.expiresAt) ||
          typeof item.persistent !== 'boolean'
        ) {
          modified = true;
          continue;
        }
        if (item.persistent && this.persistentAbsoluteTtlMs <= 0) {
          modified = true;
          continue;
        }
        const hasValidCreatedAt = typeof item.createdAt === 'number' &&
          Number.isFinite(item.createdAt) &&
          item.createdAt <= item.expiresAt;
        const createdAt = hasValidCreatedAt ? (item.createdAt as number) : Math.min(item.lastSeenAt, now);
        if (!hasValidCreatedAt) modified = true;
        const maxAbsoluteTtl = item.persistent ? this.persistentAbsoluteTtlMs : this.absoluteTtlMs;
        const cappedExpiresAt = Math.min(item.expiresAt, createdAt + maxAbsoluteTtl, now + maxAbsoluteTtl);
        if (cappedExpiresAt !== item.expiresAt) modified = true;
        const record: PersistedGatewaySession = {
          key: item.key,
          createdAt,
          lastSeenAt: item.lastSeenAt,
          expiresAt: cappedExpiresAt,
          persistent: item.persistent,
        };
        if (this.isExpired(record, now)) {
          modified = true;
          continue;
        }
        loaded.push(record);
      }
      loaded.sort((a, b) => a.lastSeenAt - b.lastSeenAt);
      if (loaded.length > this.maxSessions) modified = true;
      const bounded = this.maxSessions > 0 ? loaded.slice(-this.maxSessions) : [];
      for (const item of bounded) {
        this.sessions.set(item.key, {
          ...item,
          persistedLastSeenAt: item.lastSeenAt,
          sockets: new Set(),
        });
      }
      if (modified) {
        this.persistNow();
      }
    } catch (error) {
      this.sessions.clear();
      // Do not let a later login or shutdown replace an unrecognized file.
      this.storePath = '';
      this.onError?.(error);
    }
  }

  create(now = Date.now(), previousId?: string | null, options?: { persistent?: boolean }): string {
    this.prune(now);
    const persistent = Boolean(options?.persistent) && this.persistentAbsoluteTtlMs > 0;
    const rawId = crypto.randomBytes(32).toString('base64url');
    const key = hashSessionId(rawId);
    const previous = previousId && this.sessions.get(hashSessionId(previousId));
    if (previous) {
      // Rotate the cookie after reauthentication, keeping live sockets and their absolute deadline.
      this.sessions.delete(previous.key);
      previous.key = key;
      previous.lastSeenAt = now;
      previous.persistedLastSeenAt = now;
      if (previous.persistent !== persistent) {
        // Reload caps the new lifetime against this authentication time.
        previous.createdAt = now;
        if (persistent) {
          previous.expiresAt = Math.max(previous.expiresAt, now + this.persistentAbsoluteTtlMs);
        } else {
          previous.expiresAt = Math.min(previous.expiresAt, now + this.absoluteTtlMs);
        }
        previous.persistent = persistent;
      }
      this.sessions.set(key, previous);
      this.persistNow();
      return rawId;
    }
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.values().next().value;
      if (!oldest) break;
      this.deleteRecord(oldest);
    }
    const absoluteTtl = persistent ? this.persistentAbsoluteTtlMs : this.absoluteTtlMs;
    this.sessions.set(key, {
      key,
      createdAt: now,
      lastSeenAt: now,
      persistedLastSeenAt: now,
      expiresAt: now + absoluteTtl,
      persistent,
      sockets: new Set(),
    });
    this.persistNow();
    return rawId;
  }

  /** Returns the remaining Max-Age in seconds for persistent sessions, or undefined for session cookies. */
  cookieMaxAgeSeconds(rawId: string | null | undefined, now = Date.now()): number | undefined {
    if (!rawId || !/^[A-Za-z0-9_-]{16,128}$/.test(rawId)) return undefined;
    const record = this.sessions.get(hashSessionId(rawId));
    if (!record) return undefined;
    if (this.isExpired(record, now)) {
      this.deleteRecord(record);
      this.persistNow();
      return undefined;
    }
    if (!record.persistent) return undefined;
    return Math.max(1, Math.floor((record.expiresAt - now) / 1000));
  }

  /** Verifies a cookie session ID, refreshes idle timestamp, and returns its internal key if valid. */
  verify(rawId: string | null | undefined, now = Date.now()): string | null {
    if (!rawId || !/^[A-Za-z0-9_-]{16,128}$/.test(rawId)) return null;
    const record = this.sessions.get(hashSessionId(rawId));
    return record ? this.touch(record, now) : null;
  }

  private touch(record: GatewaySessionRecord, now: number): string | null {
    if (this.isExpired(record, now)) {
      this.deleteRecord(record);
      this.persistNow();
      return null;
    }
    record.lastSeenAt = now;
    // Refresh insertion order for LRU eviction.
    this.sessions.delete(record.key);
    this.sessions.set(record.key, record);
    if (this.storePath && now - record.persistedLastSeenAt >= PERSIST_ACTIVITY_INTERVAL_MS) {
      this.dirty = true;
      this.schedulePersist();
    }
    return record.key;
  }

  trackSocket(sessionKey: string, close: () => void, socket?: EventEmitter): () => void {
    const record = this.sessions.get(sessionKey);
    if (!record) return () => {};
    record.sockets.add(close);
    // Only inbound traffic proves liveness. A late frame must never resurrect a revoked record.
    const onActivity = () => {
      if (this.sessions.get(record.key) === record) this.touch(record, Date.now());
    };
    socket?.prependListener('message', onActivity);
    socket?.on('pong', onActivity);
    return () => {
      socket?.off('message', onActivity);
      socket?.off('pong', onActivity);
      record.sockets.delete(close);
    };
  }

  revoke(rawId: string | null | undefined): boolean {
    if (!rawId || !/^[A-Za-z0-9_-]{16,128}$/.test(rawId)) return false;
    const key = hashSessionId(rawId);
    const record = this.sessions.get(key);
    if (!record) {
      if (this.dirty && this.storePath && !this.persistNow()) {
        throw new Error('Failed to persist session revocation.');
      }
      return false;
    }
    this.deleteRecord(record);
    if (!this.persistNow()) {
      throw new Error('Failed to persist session revocation.');
    }
    return true;
  }

  revokeAll(): void {
    for (const record of [...this.sessions.values()]) {
      this.deleteRecord(record);
    }
    if (!this.persistNow()) {
      throw new Error('Failed to persist session revocation.');
    }
  }

  close(): void {
    this.clearPersistTimer();
    if (this.dirty && this.storePath) {
      this.persistNow();
    }
    for (const record of this.sessions.values()) {
      this.closeSockets(record);
    }
  }
}
