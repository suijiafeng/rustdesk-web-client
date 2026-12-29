export const RTT_STALE_MS = 5_000;

// The host reports its encoder target in kb/s on TestDelay, even before
// last_delay is available. Only forward changes, independently of RTT.
export function createTargetBitrateReporter(sendJson: (message: Record<string, unknown>) => void) {
  let lastBps: number | null = null;
  let lastReportAt = 0;
  function publish(bps: number | null) {
    if (lastBps === bps) return;
    sendJson({ type: 'targetBitrate', bps });
    lastBps = bps;
  }
  return {
    observe(kbps: number | undefined, now: number) {
      lastReportAt = now;
      publish(kbps && kbps > 0 ? kbps * 1000 : null);
    },
    expire(now: number) {
      if (now - lastReportAt >= RTT_STALE_MS) publish(null);
    },
  };
}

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
