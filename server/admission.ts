const WINDOW_MS = 60_000;
const MAX_TRACKED_ADDRESSES = 4_096;

export type AdmissionKind = 'ws' | 'http';
export interface AdmissionLimits {
  readonly concurrent: number;
  readonly perIp: number;
  readonly perMinute: number;
}

export const DEFAULT_ADMISSION_LIMITS = Object.freeze({
  ws: Object.freeze({ concurrent: 128, perIp: 4, perMinute: 24 }),
  http: Object.freeze({ concurrent: 32, perIp: 4, perMinute: 24 }),
});

export type AdmissionRejection = 'global' | 'addresses' | 'concurrent' | 'rate' | 'backoff';

interface QuotaUsage {
  active: number;
  requests: number;
  windowEnd: number;
}

interface ClientUsage {
  ws: QuotaUsage;
  http: QuotaUsage;
  failures: number;
  failureReset: number;
  blockedUntil: number;
}

export interface GatewayAdmission {
  canAuthenticate: () => boolean;
  recordTokenFailure: () => void;
  release: () => void;
}

export class GatewayAdmissionLimiter {
  private readonly clients = new Map<string, ClientUsage>();
  private readonly active = { ws: 0, http: 0 };
  private sweepAt = 0;
  private nextSweepableAt = Infinity;

  constructor(
    private readonly now = () => performance.now(),
    private readonly onReject?: (reason: AdmissionRejection) => void,
    private readonly limits: Readonly<Record<AdmissionKind, AdmissionLimits>> = DEFAULT_ADMISSION_LIMITS,
  ) {}

  private reject(reason: AdmissionRejection): null {
    this.onReject?.(reason);
    return null;
  }

  private sweep(now: number): void {
    this.sweepAt = now + WINDOW_MS;
    let nextExpiry = Infinity;
    for (const [ip, usage] of this.clients) {
      if (usage.ws.active || usage.http.active) continue;
      const expiry = Math.max(usage.ws.windowEnd, usage.http.windowEnd, usage.failureReset);
      if (now >= expiry) this.clients.delete(ip);
      else if (expiry < nextExpiry) nextExpiry = expiry;
    }
    this.nextSweepableAt = nextExpiry;
  }

  acquire(address: string, kind: AdmissionKind = 'ws'): GatewayAdmission | null {
    const limits = this.limits[kind];
    if (this.active[kind] >= limits.concurrent) return this.reject('global');

    const now = this.now();
    if (now >= this.sweepAt) this.sweep(now);

    let usage = this.clients.get(address);
    if (!usage) {
      if (this.clients.size >= MAX_TRACKED_ADDRESSES) {
        if (now >= this.nextSweepableAt) this.sweep(now);
        if (this.clients.size >= MAX_TRACKED_ADDRESSES) return this.reject('addresses');
      }
      // Keep one address record so authentication backoff also covers the other transport.
      usage = {
        ws: { active: 0, requests: 0, windowEnd: 0 },
        http: { active: 0, requests: 0, windowEnd: 0 },
        failures: 0, failureReset: 0, blockedUntil: 0,
      };
      this.clients.set(address, usage);
    }

    const quota = usage[kind];
    if (now >= quota.windowEnd) {
      quota.requests = 0;
      quota.windowEnd = now + WINDOW_MS;
    }
    if (quota.active >= limits.perIp) return this.reject('concurrent');
    if (quota.requests >= limits.perMinute) return this.reject('rate');
    if (now < usage.blockedUntil) return this.reject('backoff');

    quota.active++;
    quota.requests++;
    this.active[kind]++;
    let released = false;
    return {
      canAuthenticate: () => this.now() >= usage.blockedUntil,
      recordTokenFailure: () => {
        const now = this.now();
        if (now >= usage.failureReset) usage.failures = 0;
        usage.failures = Math.min(8, usage.failures + 1);
        usage.failureReset = now + WINDOW_MS;
        if (usage.failures >= 3) {
          usage.blockedUntil = now + Math.min(30_000, 1_000 * 2 ** (usage.failures - 3));
        }
      },
      release: () => {
        if (released) return;
        released = true;
        quota.active--;
        this.active[kind]--;
        if (!usage.ws.active && !usage.http.active) {
          const expiry = Math.max(usage.ws.windowEnd, usage.http.windowEnd, usage.failureReset);
          if (expiry < this.nextSweepableAt) this.nextSweepableAt = expiry;
        }
      },
    };
  }
}
