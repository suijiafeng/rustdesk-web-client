export const RTT_STALE_MS = 5_000;

export interface RttReading {
  ms: number;
  at: number;
  pacingMs: number | null;
}

export function recordRtt(previous: RttReading | null, ms: number | null, now: number): RttReading | null {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) {
    // Keep the last display value until it expires, but break the sampling sequence.
    return previous && { ...previous, pacingMs: null };
  }
  // A spike must be present in two successive readings from the same source.
  const consecutive = previous && previous.pacingMs !== null && now - previous.at < RTT_STALE_MS;
  return { ms, at: now, pacingMs: consecutive ? Math.min(ms, previous.ms) : 0 };
}
