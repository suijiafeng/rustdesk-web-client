import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { AdmissionRejection } from './admission.ts';
import { logGatewayIssue } from './errorLog.ts';

function newPeriod() {
  return {
    connected: 0, closedBeforeLive: 0, connectMs: 0,
    firstFrames: 0, firstFrameMs: 0,
    droppedFrames: 0, peakVideoQueueBytes: 0, mediaFallbacks: 0,
    rejected: { global: 0, addresses: 0, concurrent: 0, rate: 0, backoff: 0 },
  };
}

/** One aggregate per gateway. No identifiers, message contents or per-frame history. */
export class GatewayMetrics {
  private readonly active = { connecting: 0, desktop: 0, file: 0, signaling: 0 };
  private period = newPeriod();

  constructor(private readonly now = () => performance.now()) {}

  reject(reason: AdmissionRejection) {
    this.period.rejected[reason]++;
  }

  openSignaling() {
    this.active.signaling++;
    return () => { this.active.signaling--; };
  }

  startConnection(kind: 'desktop' | 'file') {
    const started = this.now();
    let phase: 'connecting' | 'desktop' | 'file' | 'closed' = 'connecting';
    let lastDropped = 0;
    let firstFrame = false;
    this.active.connecting++;
    const sampleVideo = (dropped: number, queuedBytes: number) => {
      if (phase !== 'desktop') return;
      this.period.droppedFrames += dropped - lastDropped;
      lastDropped = dropped;
      this.period.peakVideoQueueBytes = Math.max(this.period.peakVideoQueueBytes, queuedBytes);
    };

    return {
      live: () => {
        if (phase !== 'connecting') return;
        this.active.connecting--;
        phase = kind;
        this.active[kind]++;
        this.period.connected++;
        this.period.connectMs += this.now() - started;
      },
      videoSent: () => {
        if (phase !== 'desktop' || firstFrame) return;
        firstFrame = true;
        this.period.firstFrames++;
        this.period.firstFrameMs += this.now() - started;
      },
      sampleVideo,
      fallback: () => {
        if (phase === 'desktop') this.period.mediaFallbacks++;
      },
      close: (dropped: number) => {
        if (phase === 'closed') return;
        sampleVideo(dropped, 0);
        if (phase === 'connecting') this.period.closedBeforeLive++;
        this.active[phase]--;
        phase = 'closed';
      },
    };
  }

  // Gauges span reporting periods. Durations belong to the period of completion.
  takeSnapshot() {
    const { connectMs, firstFrameMs, ...period } = this.period;
    this.period = newPeriod();
    return {
      active: { ...this.active }, ...period,
      avgConnectMs: period.connected ? Math.round(connectMs / period.connected) : null,
      avgFirstFrameMs: period.firstFrames ? Math.round(firstFrameMs / period.firstFrames) : null,
    };
  }
}

export type SessionMetrics = ReturnType<GatewayMetrics['startConnection']>;

export function startMetricsReporting(metrics: GatewayMetrics, write: (line: string) => void = console.log) {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let previousCpu = process.cpuUsage();
  let previousTime = performance.now();
  const report = () => {
    const now = performance.now();
    const cpu = process.cpuUsage();
    const cpuUs = cpu.user - previousCpu.user + cpu.system - previousCpu.system;
    const { rss, heapUsed } = process.memoryUsage();
    const summary = {
      time: new Date().toISOString(), source: 'gateway', level: 'info', event: 'gateway.metrics',
      intervalMs: Math.round(now - previousTime), cpuMs: Math.round(cpuUs / 1000),
      rssBytes: rss, heapUsedBytes: heapUsed,
      eventLoopDelayP99Ms: delay.count ? Math.round(delay.percentile(99) / 1e6) : null,
      ...metrics.takeSnapshot(),
    };
    previousCpu = cpu;
    previousTime = now;
    delay.reset();
    try { write(JSON.stringify(summary)); } catch (error) { logGatewayIssue('metrics.write', error); }
  };
  const timer = setInterval(report, 60_000);
  timer.unref();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    delay.disable();
    report();
  };
}
