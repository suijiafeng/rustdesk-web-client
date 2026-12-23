import { deviceKeyFor } from './devices';
import { classifyLinkHealth, type DiagnosticsSummary } from './diagnostics';
import type { PeerMessage, ServerMessage } from './protocol';
import { isBrowserRoute } from './routeDiagnostics';
import type { WebRtcMode } from './webRtcMode';
import type { ConnectRequest } from '../types';

type Route = NonNullable<PeerMessage['route']>;
type Reading = { poor: boolean; cost: number; at: number };
const SAMPLE_COUNT = 8;
const MAX_AGE_MS = 60_000;
const FALLBACK_REUSE_MS = 60_000;
const SWITCH_MARGIN_MS = 30;

function routeKey(target: ConnectRequest) {
  if (target.mode !== 'id' || target.forceRelay) return '';
  const { mode, peerId, idServer, serverKey } = target;
  return JSON.stringify([deviceKeyFor({ mode, peerId, idServer, serverKey }), target.relayServer ?? '', target.directWssUrl ?? '']);
}

function median(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2;
}

// Try an unmeasured alternative only after sustained trouble. Require a
// meaningful improvement between known routes to avoid switching on noise.
function preferAlternative(current?: Reading, other?: Reading) {
  return Boolean(current?.poor && (!other || other.cost + SWITCH_MARGIN_MS < current.cost));
}

/** Measurements belong to the current desktop. Successful fallbacks survive switching devices in this tab. */
export class RouteQuality {
  private target = '';
  private fallbacks = new Map<string, number>();
  private readings = new Map<Route, Reading>();
  private samples: Array<number | null> = [];
  private lastSeq = 0;
  private route?: Route;

  reset() {
    // In-flight logins on the previous network cannot repopulate the new cache.
    this.fallbacks = new Map();
    this.resetMeasurements();
  }

  resetMeasurements() {
    this.readings.clear();
    this.startWindow();
  }

  /** Commit only the outcome of an actual WebRTC attempt after login succeeds. */
  trackLogin(target: ConnectRequest) {
    const key = routeKey(target);
    if (!key) return;
    const fallbacks = this.fallbacks;
    let result: 'fallback' | 'connected' | undefined;
    return (message: ServerMessage) => {
      if (message.type === 'webrtcFallback') result = 'fallback';
      if (message.type === 'peer' && (message.route === 'webrtc' || message.route === 'webrtc-direct' ||
          message.route === 'webrtc-relay')) result = 'connected';
      if (!result || message.type !== 'status' || message.state !== 'live') return;
      if (result === 'connected') fallbacks.delete(key);
      else fallbacks.set(key, Date.now());
      result = undefined;
    };
  }

  private startWindow() {
    this.samples = [];
    this.lastSeq = 0;
    this.route = undefined;
  }

  begin(target: ConnectRequest) {
    const key = routeKey(target);
    if (key !== this.target) this.readings.clear();
    this.target = key;
    this.startWindow();
  }

  observe(route: Route, probes: DiagnosticsSummary, remoteMs: number, now: number) {
    if (!this.target) return;
    const latest = probes.history.at(-1);
    if (!latest) this.startWindow();
    // The ICE pair may change without a new login. Never assign the previous
    // pair's probes to a new route, even though diagnostics keeps its history.
    if (route !== this.route) this.samples = [];
    this.route = route;
    if (!latest || latest.seq <= this.lastSeq) return;
    const host = Number.isFinite(remoteMs) && remoteMs > 0 ? remoteMs : 0;
    for (const probe of probes.history) {
      if (probe.seq <= this.lastSeq) continue;
      this.lastSeq = probe.seq;
      // A gateway pong only measures the first hop. Use the host's echoed
      // delay as well when available, without adding overlapping trips.
      const delay = isBrowserRoute(route) ? probe.rttMs : Math.max(probe.rttMs ?? 0, host);
      this.samples.push(probe.lost || probe.rttMs === null ? null : delay);
    }
    this.samples = this.samples.slice(-SAMPLE_COUNT);
    if (this.samples.length < SAMPLE_COUNT) return;
    const delays = this.samples.filter((v): v is number => v !== null);
    // Hosts without ping support must not be penalized for never replying.
    if (!delays.length) return;
    const lost = SAMPLE_COUNT - delays.length;
    const rtt = median(delays);
    const jitter = delays.length < 2 ? 0 : median(delays.slice(1).map((ms, i) => Math.abs(ms - delays[i])));
    // Ignore a single missed probe and isolated RTT spikes. Cost is in
    // estimated milliseconds, charging a second per lost fraction.
    const loss = lost > 1 ? lost / SAMPLE_COUNT : 0;
    const poor = classifyLinkHealth(rtt, loss * 100, jitter) === 'poor';
    if (!isBrowserRoute(route) && !poor && host === 0) return;
    this.readings.set(route, { poor, cost: rtt + 2 * jitter + 1000 * loss, at: now });
  }

  plan(target: ConnectRequest, mode: WebRtcMode, supportsRelayPreference: boolean, now: number, skipMeasurements = false) {
    const key = routeKey(target);
    for (const [device, at] of this.fallbacks) {
      if (now < at || now - at >= FALLBACK_REUSE_MS) this.fallbacks.delete(device);
    }
    if (mode === 'auto' && this.fallbacks.has(key)) mode = 'off';
    if (skipMeasurements || !key || this.target !== key || (mode !== 'auto' && mode !== 'off')) {
      return { webRtcMode: mode, preferTurn: false, preferRelay: false };
    }
    const wss = Boolean(target.directWssUrl);
    const read = (route: Route) => {
      const reading = this.readings.get(route);
      return reading && now >= reading.at && now - reading.at < MAX_AGE_MS ? reading : undefined;
    };
    const direct = read('direct');
    const relay = read('relay');
    const preferRelay = !wss && supportsRelayPreference && preferAlternative(direct, relay);
    const plan = { webRtcMode: mode, preferTurn: false, preferRelay };
    if (mode === 'off') return plan;

    const gateway = preferRelay ? relay : direct ?? relay;
    const fallback = wss ? read('wss-relay') : gateway;
    const rtcDirect = read('webrtc-direct');
    const rtcTurn = read('webrtc-relay');
    const rtc = rtcDirect ?? rtcTurn ?? read('webrtc');
    const useFallback = preferAlternative(rtc, fallback);
    // With no TURN samples, the TURN attempt may find no configured relay.
    // Its non-RTC fallback must also be a reasonable choice.
    if (preferAlternative(rtcDirect, rtcTurn)) {
      plan.preferTurn = !fallback || (rtcTurn !== undefined && rtcTurn.cost <= fallback.cost);
    }
    if (!plan.preferTurn && useFallback) plan.webRtcMode = 'off';
    return plan;
  }
}
