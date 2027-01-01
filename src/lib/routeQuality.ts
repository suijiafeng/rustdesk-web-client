import { sameIcePath } from './webrtc/transport';
import { deviceKeyFor } from './devices';
import { classifyLinkHealth, type DiagnosticsSummary } from './diagnostics';
import { MAX_ACTIVE_INTERVAL_MS, type RxFrameSample } from './stats';
import type { IcePath, IpFamily, PeerMessage, ServerMessage } from './protocol';
import { isBrowserRoute } from './routeDiagnostics';
import type { WebRtcMode } from './webRtcMode';
import type { ConnectRequest } from '../types';

type Route = NonNullable<PeerMessage['route']>;
type Reading = { poor: boolean; cost: number; at: number; path?: IcePath };
type RoutePlan = { webRtcMode: WebRtcMode; preferTurn: boolean; preferRelay: boolean; preferFamily?: IpFamily };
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
  private readings = new Map<Route | IpFamily, Reading>();
  private interruption?: { route: Route; at: number; repeated: boolean };
  private samples: Array<{ delay: number | null; lag?: number }> = [];
  private lastFrame = -Infinity;
  private path?: IcePath;
  private lastSeq = 0;
  private route?: Route;

  reset() {
    // In-flight logins on the previous network cannot repopulate the new cache.
    this.fallbacks = new Map();
    this.resetMeasurements();
  }

  resetMeasurements() {
    this.interruption = undefined;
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
    this.lastFrame = -Infinity;
    this.path = undefined;
    this.lastSeq = 0;
    this.route = undefined;
  }

  begin(target: ConnectRequest) {
    const key = routeKey(target);
    if (key !== this.target) this.resetMeasurements();
    else this.startWindow();
    this.target = key;
  }

  /** Only unexpected losses of authenticated desktops count, never failed logins. */
  recordInterruption(route: PeerMessage['route'], now: number) {
    const previous = this.interruption;
    const repeated = previous !== undefined && previous.route === route &&
      now >= previous.at && now - previous.at < MAX_AGE_MS;
    this.interruption = this.target && route ? { route, at: now, repeated } : undefined;
  }

  /** Short-lived sessions can fail before the eight-probe quality window fills.
   * Spend one existing retry on another path; leave file transfers and future
   * manual logins on the normal measured plan. */
  beginDesktop(target: ConnectRequest, mode: WebRtcMode, supportsRelayPreference: boolean, now: number, retry: boolean): RoutePlan {
    this.begin(target);
    if (!retry) this.interruption = undefined;
    const plan = this.plan(target, mode, supportsRelayPreference, now);
    const loss = this.interruption;
    if (!loss?.repeated) return plan;
    this.interruption = undefined;
    if (now < loss.at || now - loss.at >= MAX_AGE_MS || (mode !== 'auto' && mode !== 'off')) return plan;

    if (loss.route === 'direct' && !target.directWssUrl && supportsRelayPreference) {
      return { ...plan, preferRelay: true };
    }
    if (loss.route === 'direct' || loss.route === 'relay' || loss.route === 'wss-relay') {
      // Allow ordinary ICE discovery again even if the last fallback was cached.
      return { webRtcMode: mode, preferRelay: false, preferTurn: false };
    }
    if (plan.webRtcMode === 'off' || plan.preferFamily) return plan;
    if (loss.route === 'webrtc-direct') return { ...plan, preferTurn: true };
    return { webRtcMode: 'off', preferRelay: plan.preferRelay, preferTurn: false };
  }

  observe(route: Route, probes: DiagnosticsSummary, remoteMs: number, now: number,
    path?: IcePath, frames: readonly RxFrameSample[] = [], frameNow = performance.now()) {
    if (!this.target) return;
    const latest = probes.history.at(-1);
    if (!latest) this.startWindow();
    // The ICE pair may change without a new login. Never assign the previous
    // pair's probes to a new route, even though diagnostics keeps its history.
    if (route !== this.route || !sameIcePath(this.path, path)) this.samples = [];
    this.path = path;
    this.route = route;
    if (!latest || latest.seq <= this.lastSeq) return;
    const host = Number.isFinite(remoteMs) && remoteMs > 0 ? remoteMs : 0;
    // Count a batch of active video only once. Continuous PTS drift measures
    // the path to the browser (native) or to the gateway, before local decode.
    const lags: number[] = [];
    for (const frame of frames) {
      if (frame.ts <= this.lastFrame || frame.ts < frameNow - MAX_ACTIVE_INTERVAL_MS || frame.ts > frameNow) continue;
      this.lastFrame = frame.ts;
      if (frame.upstreamLagMs !== undefined && Number.isFinite(frame.upstreamLagMs)) lags.push(frame.upstreamLagMs);
    }
    for (const probe of probes.history) {
      if (probe.seq <= this.lastSeq) continue;
      this.lastSeq = probe.seq;
      // A gateway pong only measures the first hop. Use the host's echoed
      // delay as well when available, without adding overlapping trips.
      const delay = isBrowserRoute(route) ? probe.rttMs : Math.max(probe.rttMs ?? 0, host);
      this.samples.push({
        delay: probe.lost || probe.rttMs === null ? null : delay,
        lag: probe === latest && lags.length >= 3 ? median(lags) : undefined,
      });
    }
    this.samples = this.samples.slice(-SAMPLE_COUNT);
    if (this.samples.length < SAMPLE_COUNT) return;
    const delays = this.samples.map(s => s.delay).filter((v): v is number => v !== null);
    // Hosts without ping support must not be penalized for never replying.
    if (!delays.length) return;
    const lost = SAMPLE_COUNT - delays.length;
    const rtt = median(delays);
    const jitter = delays.length < 2 ? 0 : median(delays.slice(1).map((ms, i) => Math.abs(ms - delays[i])));
    // Ignore a single missed probe and isolated RTT spikes. Cost is in
    // estimated milliseconds, charging a second per lost fraction.
    const loss = lost > 1 ? lost / SAMPLE_COUNT : 0;
    const video = this.samples.map(s => s.lag ?? 0);
    const lag = video.filter(ms => ms >= 120).length > SAMPLE_COUNT / 2 ? median(video) : 0;
    const poor = lag > 0 || classifyLinkHealth(rtt, loss * 100, jitter) === 'poor';
    if (!isBrowserRoute(route) && !poor && host === 0) {
      this.readings.delete(route);
      return;
    }
    const reading = { poor, cost: rtt + 2 * jitter + 1000 * loss + lag, at: now, path };
    this.readings.set(route, reading);
    if (route === 'webrtc-direct' && path?.family) this.readings.set(path.family, reading);
  }

  plan(target: ConnectRequest, mode: WebRtcMode, supportsRelayPreference: boolean, now: number, skipMeasurements = false): RoutePlan {
    const key = routeKey(target);
    for (const [device, at] of this.fallbacks) {
      if (now < at || now - at >= FALLBACK_REUSE_MS) this.fallbacks.delete(device);
    }
    if (mode === 'auto' && this.fallbacks.has(key)) mode = 'off';
    if (skipMeasurements || !key || this.target !== key || (mode !== 'auto' && mode !== 'off')) {
      return { webRtcMode: mode, preferTurn: false, preferRelay: false };
    }
    const wss = Boolean(target.directWssUrl);
    const read = (route: Route | IpFamily) => {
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
    // A successful ICE check is a reachability hint only. Prefer recent
    // full-session measurements and keep every fallback available.
    if (rtcDirect?.poor && rtcDirect.path?.family) {
      const other = rtcDirect.path.family === 'IPv4' ? 'IPv6' : 'IPv4';
      const measured = read(other);
      const reachable = measured ? !measured.poor : rtcDirect.path.alternateFamily === other;
      if (reachable && preferAlternative(rtcDirect, measured) &&
          (!measured || [fallback, rtcTurn].every(r => !r || measured.cost <= r.cost))) {
        return { ...plan, preferFamily: other };
      }
    }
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
