import { useEffect, useRef, useState } from 'react';
import { TREND_SECONDS, type DiagnosticMetric, type DiagnosticSample, type DiagnosticValues } from '../lib/diagnosticTrends';
import { t, type I18nKey, type Locale } from '../lib/i18n';
import type { PacingSnapshot } from '../lib/sessionStats';
import { formatBitrate } from '../lib/protocol';

interface Row {
  key: DiagnosticMetric;
  label: I18nKey;
  scale: number;
  thresholds?: [number, number, number];
}

const groups: Row[][] = [
  [
    { key: 'bitrate', label: 'diagBandwidth', scale: 1_000_000 },
    { key: 'cap', label: 'diagRequestedFps', scale: 30 },
    { key: 'received', label: 'diagReceivedFps', scale: 30 },
    { key: 'fps', label: 'diagRenderedFps', scale: 30 },
  ],
  [
    { key: 'decode', label: 'diagDecodeLatency', scale: 30, thresholds: [30, 60, 120] },
    { key: 'backlog', label: 'diagDecodeBacklog', scale: 4 },
  ],
  [
    { key: 'rtt', label: 'diagGatewayRoundTrip', scale: 80, thresholds: [80, 180, 350] },
    { key: 'jitter', label: 'diagJitter', scale: 20, thresholds: [20, 50, 100] },
    { key: 'loss', label: 'diagPacketLoss', scale: 5, thresholds: [0.5, 2, 8] },
  ],
];

function level(value: number | null, limits: Row['thresholds']) {
  if (value === null || !limits) return undefined;
  if (value <= limits[0]) return 'good';
  if (value <= limits[1]) return 'normal';
  return value <= limits[2] ? 'warn' : 'bad';
}

function format(locale: Locale, key: DiagnosticMetric, value: number | null) {
  if (value === null) return '—';
  switch (key) {
    case 'bitrate': return formatBitrate(value);
    case 'cap': case 'received': case 'fps': return `${Math.round(value)} ${t(locale, 'diagFramesPerSecond')}`;
    case 'backlog': return t(locale, value === 1 ? 'diagOneFrame' : 'diagFrameCount').replace('{count}', String(value));
    case 'loss': return `${Math.round(value * 10) / 10}%`;
    case 'jitter': return `${Math.round(value * 10) / 10} ms`;
    default: return `${Math.round(value)} ms`;
  }
}

interface Hover {
  key: DiagnosticMetric;
  // null means the label or live value, outside the historical plot.
  seconds: number | null;
}

const width = 120;
const plotWidth = width - 6;
const span = TREND_SECONDS - 1;

function TrendLine({ samples, metric, max, highlight }: {
  samples: readonly DiagnosticSample[];
  metric: DiagnosticMetric;
  max: number;
  highlight?: DiagnosticSample;
}) {
  const latest = samples.at(-1)?.at ?? 0;
  const step = metric === 'cap' || metric === 'loss' || metric === 'backlog';
  let path = '', failures = '', changes = '';
  let previous: DiagnosticSample | undefined;
  const dots = [];
  for (const sample of samples) {
    const x = 3 + plotWidth * Math.max(0, 1 - (latest - sample.at) / (span * 1000));
    const value = sample.values[metric];
    if (previous?.format && sample.format && previous.format !== sample.format) changes += `M${x} 0v22`;
    if (value === null) {
      if (metric === 'rtt' && sample.lost) failures += `M${x - 2} 9l4 4m0-4l-4 4`;
    } else {
      const y = 19 - value * 16 / max;
      const start = !previous || previous.values[metric] === null || sample.at - previous.at > 1800;
      path += start ? `M${x} ${y}` : step ? `H${x}V${y}` : `L${x} ${y}`;
      if (start || sample === samples.at(-1) || sample === highlight) {
        dots.push(<circle key={sample.seq} cx={x} cy={y} r={sample === highlight ? 3 : sample === samples.at(-1) ? 2 : 1} />);
      }
    }
    previous = sample;
  }
  return (
    <svg className="diag-trend" viewBox="0 0 120 22" preserveAspectRatio="none" aria-hidden="true">
      <path className="diag-grid" d="M3 19H117 M3 1V21 M31 1V21 M60 1V21 M89 1V21 M117 1V21" />
      {changes && <path className="diag-changes" d={changes} />}
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" />
      {failures && <path className="diag-failure" d={failures} strokeWidth="1.5" />}
      {dots}
    </svg>
  );
}

function PacingDetails({ locale, pacing }: { locale: Locale; pacing?: PacingSnapshot }) {
  const { lagMs, receiveToDrawMs, keyTiming, queuedMs, queueBudgetMs, lastCut } = pacing ?? {};
  return (
    <span className="diag-pacing" data-testid="diag-pacing">
      <span>{t(locale, 'diagExtraLag')} {lagMs ?? '—'} ms · {t(locale, 'diagReceiveToDraw')} {receiveToDrawMs ?? '—'} ms</span>
      <span>{t(locale, 'diagKeyToDraw')} {keyTiming?.toDrawMs ?? '—'} ms · {t(locale, 'diagKeyToReceive')} {keyTiming?.toReceiveMs ?? '—'} ms</span>
      <span>{t(locale, 'diagQueueBudget')} {queuedMs ?? '—'}/{queueBudgetMs ?? '—'} ms</span>
      <span className={lastCut ? 'diag-last-cut' : undefined}>
        {t(locale, 'diagLastCut')}{lastCut
          ? <> · {t(locale, cutLabels[lastCut.cause])} → {lastCut.fps !== undefined
              ? `${lastCut.fps} FPS` : `${t(locale, 'qualityAndFps')} ${lastCut.quality}`}</>
          : ' —'}
      </span>
    </span>
  );
}

const cutLabels = {
  decoder: 'diagDecodeBacklog', drops: 'diagShedding', queue: 'diagQueuePressure', growth: 'diagGrowingLag',
  lag: 'diagExtraLag', rtt: 'diagRttRise', combined: 'diagCombinedPressure',
} as const;

export function DiagnosticTrends({ locale, samples, values, browserRoute, pacing }: {
  pacing?: PacingSnapshot;
  locale: Locale;
  samples: readonly DiagnosticSample[];
  values: DiagnosticValues;
  browserRoute: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<Hover | null>(null);

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    // The desktop remains the hit target. Observe mouse coordinates without
    // capturing the pointer, cancelling events or forwarding input ourselves.
    let active: Hover | null = null;
    const hide = () => {
      if (!active) return;
      active = null;
      setHover(null);
    };
    const move = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || event.buttons) return hide();
      const { clientX: x, clientY: y } = event;
      const bounds = el.getBoundingClientRect();
      if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return hide();
      for (const row of el.querySelectorAll<HTMLElement>('[data-metric]')) {
        const rect = row.getBoundingClientRect();
        if (y < rect.top || y > rect.bottom) continue;
        const graph = row.querySelector('svg')!.getBoundingClientRect();
        const key = row.dataset.metric as DiagnosticMetric;
        const seconds = x < graph.left || x > graph.right ? null
          : Math.max(0, Math.min(span, Math.round(((graph.right - x) / graph.width * width - 3) * span / plotWidth)));
        if (active?.key !== key || active.seconds !== seconds) {
          active = { key, seconds };
          setHover(active);
        }
        return;
      }
      hide();
    };
    document.addEventListener('pointermove', move, true);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('pointerleave', hide);
    window.addEventListener('blur', hide);
    window.addEventListener('resize', hide);
    return () => {
      document.removeEventListener('pointermove', move, true);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('pointerleave', hide);
      window.removeEventListener('blur', hide);
      window.removeEventListener('resize', hide);
    };
  }, []);

  const latest = samples.at(-1);
  const seconds = hover?.seconds;
  let selected: DiagnosticSample | undefined;
  if (latest && seconds != null) {
    // A fast probe can share a second with a scheduled one. Prefer the newest.
    for (let i = samples.length - 1; i >= 0; i--) {
      const age = Math.min(span, Math.round((latest.at - samples[i].at) / 1000));
      if (age === seconds) {
        selected = samples[i];
        break;
      }
    }
  }
  const timeLabel = seconds == null ? t(locale, 'diagLive')
    : seconds === 0 ? t(locale, 'diagLatestSample')
    : t(locale, 'diagSecondsAgo').replace('{count}', String(seconds));
  const details = seconds == null ? pacing : selected?.pacing;
  const fpsMax = Math.max(30, ...samples.map(({ values: v }) => Math.max(v.cap ?? 0, v.received ?? 0, v.fps ?? 0)));
  function renderRow({ key, label, scale, thresholds }: Row) {
    const name = t(locale, key === 'rtt' && browserRoute ? 'diagRemoteRoundTrip' : label);
    const max = key === 'cap' || key === 'received' || key === 'fps'
      ? fpsMax : Math.max(scale, ...samples.map(s => s.values[key] ?? 0));
    const live = format(locale, key, values[key]);
    const reading = seconds == null ? live
      : !selected ? t(locale, 'diagNoSample')
      : key === 'rtt' && selected.values.rtt === null ? t(locale, selected.lost ? 'diagProbeLost' : 'diagProbePending')
      : format(locale, key, selected.values[key]);
    return (
      <div key={key} data-metric={key} data-testid={key === 'rtt' ? 'diag-rtt' : undefined}>
        <dt>{name}</dt>
        <dd>
          <TrendLine samples={samples} metric={key} max={max} highlight={selected} />
          <span data-testid={`diag-value-${key}`} data-level={level(values[key], thresholds)}>{live}</span>
          {hover?.key === key && (
            <span className="diag-tooltip" role="tooltip">
              {name} · {timeLabel}
              <strong>{reading}</strong>
            </span>
          )}
        </dd>
      </div>
    );
  }

  return (
    <div ref={container}>
      <PacingDetails locale={locale} pacing={details} />
      {groups.map(rows => <dl key={rows[0].key} className="diag-metrics">{rows.map(renderRow)}</dl>)}
    </div>
  );
}
