import type { DiagnosticsSummary } from './diagnostics';
import type { SessionStats } from './sessionStats';

export const TREND_SECONDS = 24;

const finite = (value?: number | null) =>
  value != null && Number.isFinite(value) && value >= 0 ? value : null;

export function diagnosticValues(stats: SessionStats, summary: DiagnosticsSummary) {
  const video = stats.streamState !== 'waiting';
  const probe = summary.history.at(-1);
  const fresh = probe && !probe.lost && probe.seq === (summary.latestProbe?.seq ?? summary.totalSent);
  return {
    bitrate: video ? finite(stats.bitrate) : null,
    cap: finite(stats.effectiveFps) || null,
    received: video ? finite(stats.rxFps) : null,
    fps: video ? finite(stats.renderFps) : null,
    decode: video ? finite(stats.decodeLatencyMs) : null,
    backlog: (stats.oldestFrameAgeMs ?? 0) >= 200 ? finite(stats.inFlightFrames) : video ? 0 : null,
    rtt: fresh ? finite(probe.rttMs) : null,
    jitter: finite(summary.jitterMs),
    loss: summary.windowReceived + summary.windowLost ? finite(summary.packetLossPct) : null,
  };
}

export type DiagnosticValues = ReturnType<typeof diagnosticValues>;
export type DiagnosticMetric = keyof DiagnosticValues;
export interface DiagnosticSample {
  seq: number;
  at: number;
  values: DiagnosticValues;
  lost: boolean;
  format: string | null;
  pacing?: SessionStats['pacing'];
}

// Snapshot video at ping time. A delayed reply or timeout belongs to that same
// point on the timeline, even if another ping has already been sent.
export function recordDiagnosticSample(
  previous: readonly DiagnosticSample[],
  stats: SessionStats,
  summary: DiagnosticsSummary,
): DiagnosticSample[] {
  const probe = summary.latestProbe;
  if (!probe) return [];
  const samples = previous.filter(s => probe.sentAt - s.at < TREND_SECONDS * 1000 && s.seq <= probe.seq);
  const values = diagnosticValues(stats, summary);
  if (samples.at(-1)?.seq !== probe.seq) {
    const format = stats.width && stats.height ? `${stats.width}×${stats.height} ${stats.codec}` : null;
    samples.push({ seq: probe.seq, at: probe.sentAt, values, lost: false, format, pacing: stats.pacing });
  }
  const answers = new Map(summary.history.map(p => [p.seq, p]));
  return samples.slice(-TREND_SECONDS).map(sample => {
    const answer = answers.get(sample.seq);
    if (!answer || sample.lost || sample.values.rtt !== null) return sample;
    return {
      ...sample, lost: answer.lost,
      values: { ...sample.values, rtt: finite(answer.rttMs), loss: values.loss, jitter: values.jitter },
    };
  });
}
