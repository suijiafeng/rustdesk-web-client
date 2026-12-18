export type SessionKind = 'desktop' | 'file';

export interface SessionTargetSpec {
  kind: SessionKind;
  mode?: string;
  peerId?: string;
  idServer?: string;
  host?: string;
  port?: number;
}

export function buildSessionTargetKey(spec: SessionTargetSpec): string | null {
  if (spec.mode === 'id') {
    const peerId = (spec.peerId ?? '').replace(/\s+/g, '');
    if (!peerId) return null;
    const idServer = (spec.idServer ?? '').trim().toLowerCase();
    return `${spec.kind}:id:${peerId}|${idServer}`;
  }
  const host = (spec.host ?? '').trim().toLowerCase();
  const port = Number(spec.port ?? 0);
  if (!host || !Number.isFinite(port) || port <= 0) return null;
  return `${spec.kind}:direct:${host}:${Math.trunc(port)}`;
}

interface RegisteredSession {
  close: () => void;
  seq?: number;
}

interface RecentSeq {
  seq: number;
  expiresAt: number;
}

const RECENT_SEQ_TTL_MS = 60_000;
const MAX_RECENT_SEQS = 4_096;

/**
 * Tracks active gateway sessions by (session kind, remote target, clientId).
 * When the same browser instance reconnects to the same remote target before
 * its previous half-open WebSocket times out, the stale session is closed
 * immediately so it never lingers as a duplicate connection on the host.
 * Monotonic clientSeq numbers ensure delayed out-of-order connect attempts
 * cannot evict a newer connection.
 */
export class GatewaySessionRegistry {
  private readonly sessions = new Map<string, RegisteredSession>();
  private readonly recentSeqs = new Map<string, RecentSeq>();
  private sweepAt = 0;

  constructor(private readonly now = () => performance.now()) {}

  private sweep(now: number): void {
    if (now < this.sweepAt && this.recentSeqs.size < MAX_RECENT_SEQS) return;
    this.sweepAt = now + RECENT_SEQ_TTL_MS;
    for (const [key, entry] of this.recentSeqs) {
      if (now >= entry.expiresAt && !this.sessions.has(key)) {
        this.recentSeqs.delete(key);
      }
    }
    while (this.recentSeqs.size >= MAX_RECENT_SEQS) {
      const oldestKey = this.recentSeqs.keys().next().value;
      if (!oldestKey) break;
      this.recentSeqs.delete(oldestKey);
    }
  }

  claim(targetKey: string, clientId: string, close: () => void, clientSeq?: number): (() => void) | null {
    const now = this.now();
    this.sweep(now);

    const key = `${targetKey}\0${clientId}`;
    const existing = this.sessions.get(key);
    const recent = this.recentSeqs.get(key);
    const highestSeq = Math.max(
      existing?.seq ?? 0,
      recent && now < recent.expiresAt ? recent.seq : 0,
    );

    if (clientSeq !== undefined && highestSeq > 0 && clientSeq <= highestSeq) {
      return null;
    }

    if (existing) {
      this.sessions.delete(key);
      try {
        existing.close();
      } catch {
        // Ignore cleanup errors from an already-broken stale session.
      }
    }

    const nextSeq = clientSeq !== undefined ? Math.max(clientSeq, highestSeq) : existing?.seq;
    if (nextSeq !== undefined) {
      this.recentSeqs.set(key, { seq: nextSeq, expiresAt: now + RECENT_SEQ_TTL_MS });
    }

    const entry: RegisteredSession = { close, seq: nextSeq };
    this.sessions.set(key, entry);
    return () => {
      if (this.sessions.get(key) === entry) {
        this.sessions.delete(key);
        if (entry.seq !== undefined) {
          this.recentSeqs.set(key, { seq: entry.seq, expiresAt: this.now() + RECENT_SEQ_TTL_MS });
        }
      }
    };
  }

  get size(): number {
    return this.sessions.size;
  }
}
