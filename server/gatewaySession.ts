// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import crypto from 'node:crypto';

export const GATEWAY_SESSION_COOKIE = 'rd_gateway_session';
export const DEFAULT_SESSION_ABSOLUTE_TTL_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_SESSION_IDLE_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_MAX_SESSIONS = 1024;

interface GatewaySessionRecord {
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  sockets: Set<() => void>;
}

export interface GatewaySessionStoreOptions {
  absoluteTtlMs?: number;
  idleTtlMs?: number;
  maxSessions?: number;
}

function hashSessionId(rawId: string): string {
  return crypto.createHash('sha256').update(rawId, 'utf8').digest('hex');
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
  { secure, clear = false }: { secure: boolean; clear?: boolean },
): string {
  const parts = [
    `${GATEWAY_SESSION_COOKIE}=${clear ? '' : value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (secure) parts.push('Secure');
  if (clear) parts.push('Max-Age=0');
  return parts.join('; ');
}

export class GatewaySessionStore {
  private readonly absoluteTtlMs: number;
  private readonly idleTtlMs: number;
  private readonly maxSessions: number;
  private readonly sessions = new Map<string, GatewaySessionRecord>();

  constructor(options: GatewaySessionStoreOptions = {}) {
    this.absoluteTtlMs = options.absoluteTtlMs ?? DEFAULT_SESSION_ABSOLUTE_TTL_MS;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  }

  get size(): number {
    return this.sessions.size;
  }

  private isExpired(record: GatewaySessionRecord, now: number): boolean {
    return now >= record.expiresAt || now - record.lastSeenAt >= this.idleTtlMs;
  }

  private prune(now: number): void {
    for (const [key, record] of this.sessions) {
      if (this.isExpired(record, now)) {
        this.deleteRecord(key, record);
      }
    }
  }

  private deleteRecord(key: string, record: GatewaySessionRecord): void {
    this.sessions.delete(key);
    for (const close of record.sockets) {
      try {
        close();
      } catch {
        // Ignore teardown errors for sockets already closing.
      }
    }
    record.sockets.clear();
  }

  create(now = Date.now()): string {
    this.prune(now);
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.entries().next().value;
      if (!oldest) break;
      this.deleteRecord(oldest[0], oldest[1]);
    }
    const rawId = crypto.randomBytes(32).toString('base64url');
    const key = hashSessionId(rawId);
    this.sessions.set(key, {
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + this.absoluteTtlMs,
      sockets: new Set(),
    });
    return rawId;
  }

  /** Verifies a cookie session ID, refreshes idle timestamp, and returns its internal key if valid. */
  verify(rawId: string | null | undefined, now = Date.now()): string | null {
    if (!rawId || !/^[A-Za-z0-9_-]{16,128}$/.test(rawId)) return null;
    const key = hashSessionId(rawId);
    const record = this.sessions.get(key);
    if (!record) return null;
    if (this.isExpired(record, now)) {
      this.deleteRecord(key, record);
      return null;
    }
    record.lastSeenAt = now;
    // Refresh insertion order for LRU eviction.
    this.sessions.delete(key);
    this.sessions.set(key, record);
    return key;
  }

  trackSocket(sessionKey: string, close: () => void): () => void {
    const record = this.sessions.get(sessionKey);
    if (!record) return () => {};
    record.sockets.add(close);
    return () => {
      record.sockets.delete(close);
    };
  }

  revoke(rawId: string | null | undefined): boolean {
    if (!rawId || !/^[A-Za-z0-9_-]{16,128}$/.test(rawId)) return false;
    const key = hashSessionId(rawId);
    const record = this.sessions.get(key);
    if (!record) return false;
    this.deleteRecord(key, record);
    return true;
  }

  revokeAll(): void {
    for (const [key, record] of [...this.sessions.entries()]) {
      this.deleteRecord(key, record);
    }
  }
}
