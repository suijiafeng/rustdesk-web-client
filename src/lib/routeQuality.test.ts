import assert from 'node:assert/strict';
import test from 'node:test';
import type { ConnectRequest } from '../types';
import type { PeerMessage } from './protocol';
import { computeDiagnosticsSummary, createDiagnosticsState } from './diagnostics';
import { RouteQuality } from './routeQuality';

const target: ConnectRequest = { mode: 'id', peerId: '123456789', idServer: 'test.example' };
const auto = { webRtcMode: 'auto', preferRelay: false, preferTurn: false };
const fallback = { type: 'webrtcFallback', reason: 'WebRTC connection timed out' } as const;
const live = { type: 'status', state: 'live' } as const;
const slow = Array<number>(8).fill(240);
const fast = Array<number>(8).fill(30);

function summary(delays: (number | null)[], start = 1) {
  return computeDiagnosticsSummary({
    ...createDiagnosticsState(),
    probes: delays.map((rttMs, index) => ({ seq: start + index, sentAt: 0, rttMs, lost: rttMs === null })),
  }, 1000);
}

test('manual connections reuse only the matching device and server fallback for 60 seconds without renewal', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const quality = new RouteQuality();
  const plan = (device: ConnectRequest) => quality.plan(device, 'auto', true, Date.now());
  quality.begin(target);
  const login = quality.trackLogin(target)!;
  login(fallback);
  assert.deepEqual(plan(target), auto, 'a pending or cancelled fallback cannot steer another connection');
  login(live);
  const other = { ...target, peerId: '123456780' };
  quality.begin(other);
  assert.deepEqual(plan(other), auto);
  const second = quality.trackLogin(other)!;
  t.mock.timers.tick(10_000);
  second(fallback);
  second(live);

  quality.begin(target);
  assert.deepEqual(plan({ ...target, peerId: '123 456 789', idServer: 'TEST.EXAMPLE:21116' }), { ...auto, webRtcMode: 'off' });
  for (const changes of [{ idServer: 'other.example' }, { serverKey: 'key' }, { relayServer: 'relay.test' },
    { directWssUrl: 'wss://test.example' }, { forceRelay: true }]) {
    assert.deepEqual(plan({ ...target, ...changes }), auto);
  }
  for (const mode of ['turn', 'direct', 'off'] as const) {
    assert.deepEqual(quality.plan(target, mode, true, Date.now()), { ...auto, webRtcMode: mode });
  }
  quality.resetMeasurements();
  t.mock.timers.tick(49_999);
  assert.equal(plan(target).webRtcMode, 'off');
  quality.trackLogin(target)!(live);
  t.mock.timers.tick(1);
  assert.deepEqual(plan(target), auto);
  assert.equal(plan(other).webRtcMode, 'off');
  quality.reset();
  assert.deepEqual(plan(other), auto);
});

test('WebRTC login clears a cached fallback, but failed logins and late network events cannot change the cache', () => {
  const quality = new RouteQuality();
  const plan = () => quality.plan(target, 'auto', true, Date.now());
  const failed = quality.trackLogin(target)!;
  failed(fallback);
  failed({ type: 'status', state: 'error', code: 'PASSWORD_INVALID' });
  assert.deepEqual(plan(), auto);
  const stale = quality.trackLogin(target)!;
  stale(fallback);
  quality.reset();
  stale(live);
  assert.deepEqual(plan(), auto);
  for (const route of ['webrtc-direct', 'webrtc-relay', 'webrtc'] as const) {
    const login = quality.trackLogin(target)!;
    login(fallback);
    login(live);
    const rtc = quality.trackLogin(target)!;
    rtc({ type: 'peer', route, hostname: 'host', platform: 'Linux', version: '1', username: 'peer',
      currentDisplay: 0, displays: [], encrypted: true });
    assert.equal(plan().webRtcMode, 'off');
    rtc(live);
    assert.deepEqual(plan(), auto);
  }
});

test('automatic routing needs sustained delay, jitter or loss and clears on recovery', () => {
  for (const degraded of [slow, [30, 90, 30, 90, 30, 90, 30, 90], [20, null, 25, 26, null, 25, 18, 20]]) {
    const quality = new RouteQuality();
    quality.begin(target);
    const plan = () => quality.plan(target, 'auto', true, 2000);
    assert.deepEqual(plan(), auto);
    const incomplete = summary(degraded.slice(0, 7));
    for (let i = 0; i < 10; i++) quality.observe('webrtc-direct', incomplete, 0, 1000);
    assert.deepEqual(plan(), auto);
    quality.observe('webrtc-direct', summary(degraded), 0, 1000);
    assert.deepEqual(plan(), { ...auto, preferTurn: true });
    quality.observe('webrtc-direct', summary(fast, 9), 0, 1500);
    assert.deepEqual(plan(), auto);
  }
});

test('an isolated spike, one missed reply or no ping support cannot steer connections', () => {
  for (const delays of [[20, 25, 22, 2020, 25, 20, 22, null], Array(8).fill(null)]) {
    const quality = new RouteQuality();
    quality.begin(target);
    quality.observe('webrtc-direct', summary(delays), 0, 1000);
    assert.deepEqual(quality.plan(target, 'auto', true, 1001), auto);
  }
});

test('two interruptions on one route spend just one desktop retry on an alternative before eight probes', () => {
  for (const [route, expected] of [
    ['direct', { ...auto, preferRelay: true }],
    ['webrtc-direct', { ...auto, preferTurn: true }],
    ['webrtc-relay', { ...auto, webRtcMode: 'off' }],
    ['webrtc', { ...auto, webRtcMode: 'off' }],
  ] as const) {
    const quality = new RouteQuality();
    const start = (now: number, retry: boolean) => quality.beginDesktop(target, 'auto', true, now, retry);
    assert.deepEqual(start(0, false), auto);
    quality.observe(route, summary([24, 25]), 30, 100);
    quality.recordInterruption(route, 500);
    assert.deepEqual(start(2500, true), auto);
    quality.observe(route, summary([22, 24]), 30, 2600);
    quality.recordInterruption(route, 3000);
    assert.deepEqual(quality.plan(target, 'auto', true, 3100), auto, 'file plans never consume a desktop retry');
    assert.deepEqual(start(7000, true), expected);
    assert.deepEqual(start(15000, true), auto, 'a failed alternative must not trap the next attempt');
  }
});

test('loss history expires and never crosses devices, networks, sessions, forced routes or capabilities', () => {
  const repeated = (route: PeerMessage['route'] = 'direct', second = 3000) => {
    const q = new RouteQuality();
    q.beginDesktop(target, 'auto', true, 0, false);
    q.recordInterruption('direct', 500);
    q.beginDesktop(target, 'auto', true, 2500, true);
    q.recordInterruption(route, second);
    return q;
  };
  for (const changes of [{ peerId: '234567890' }, { idServer: 'other.example' }, { serverKey: 'other' },
    { relayServer: 'other.example' }, { directWssUrl: 'wss://other.example' }, { forceRelay: true },
    { mode: 'direct' as const, host: 'localhost' }]) {
    assert.deepEqual(repeated().beginDesktop({ ...target, ...changes }, 'auto', true, 4000, true), auto);
  }
  const reset = repeated();
  reset.reset();
  assert.deepEqual(reset.beginDesktop(target, 'auto', true, 4000, true), auto);
  assert.deepEqual(repeated('relay').beginDesktop(target, 'auto', true, 4000, true), auto);
  assert.deepEqual(repeated('direct', 60500).beginDesktop(target, 'auto', true, 61000, true), auto);
  assert.deepEqual(repeated().beginDesktop(target, 'auto', true, 63000, true), auto);
  assert.deepEqual(repeated().beginDesktop(target, 'auto', true, 2000, true), auto);
  assert.deepEqual(repeated().beginDesktop(target, 'auto', true, 4000, false), auto);
  assert.deepEqual(repeated().beginDesktop(target, 'auto', false, 4000, true), auto);
  for (const mode of ['turn', 'direct'] as const) {
    assert.deepEqual(repeated().beginDesktop(target, mode, true, 4000, true), { ...auto, webRtcMode: mode });
  }
  assert.deepEqual(repeated().beginDesktop(target, 'off', true, 4000, true),
    { ...auto, webRtcMode: 'off', preferRelay: true });
});

test('rapid failures on a cached relay permit one new ICE attempt without changing the saved mode or endpoint', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  for (const route of ['relay', 'wss-relay'] as const) {
    const device = route === 'relay' ? target : { ...target, directWssUrl: 'wss://example.org' };
    const q = new RouteQuality();
    q.beginDesktop(device, 'auto', true, 0, false);
    const login = q.trackLogin(device)!;
    login(fallback);
    login(live);
    q.recordInterruption(route, 1100);
    assert.equal(q.beginDesktop(device, 'auto', true, 3100, true).webRtcMode, 'off');
    q.recordInterruption(route, 3200);
    assert.deepEqual(q.beginDesktop(device, 'auto', true, 7200, true), auto);
    assert.equal(q.plan(device, 'auto', true, 7300).webRtcMode, 'off');
  }
});

test('route hints expire, respect explicit modes and never cross targets, WSS profiles or networks', () => {
  const quality = new RouteQuality();
  quality.begin(target);
  quality.observe('webrtc-relay', summary(slow), 0, 100);
  quality.begin(target);
  assert.equal(quality.plan(target, 'auto', true, 101).webRtcMode, 'off');
  for (const mode of ['turn', 'direct', 'off'] as const) {
    assert.deepEqual(quality.plan(target, mode, true, 101), { ...auto, webRtcMode: mode });
  }
  for (const other of [{ peerId: '123456780' }, { serverKey: 'x' }, { relayServer: 'another.example' },
    { directWssUrl: 'wss://relay.example' }, { idServer: 'server.example' }, { forceRelay: true }]) {
    assert.deepEqual(quality.plan({ ...target, ...other }, 'auto', true, 101), auto);
  }
  assert.deepEqual(quality.plan(target, 'auto', true, 60100), auto);
  quality.reset();
  assert.deepEqual(quality.plan(target, 'auto', true, 101), auto);
  quality.observe('webrtc-relay', summary(slow), 0, 110);
  quality.begin({ ...target, peerId: '123456780' });
  quality.begin(target);
  assert.deepEqual(quality.plan(target, 'auto', true, 115), auto);
});

test('gateway preference needs server support and includes host RTT even when the gateway is nearby', () => {
  const quality = new RouteQuality();
  quality.begin(target);
  quality.observe('direct', summary(fast), 250, 1000);
  assert.equal(quality.plan(target, 'off', false, 1001).preferRelay, false);
  assert.equal(quality.plan(target, 'off', true, 1001).preferRelay, true);
  quality.begin(target);
  quality.observe('relay', summary(fast), 230, 1200);
  assert.equal(quality.plan(target, 'off', true, 1201).preferRelay, false, 'small gains do not reorder the race');
  quality.observe('relay', summary(fast, 9), 115, 1400);
  assert.equal(quality.plan(target, 'off', true, 1401).preferRelay, true);
});

test('a better measured alternative wins without reusing the previous ICE pair’s probes', () => {
  const quality = new RouteQuality();
  const wss = { ...target, directWssUrl: 'wss://test.example' };
  quality.begin(wss);
  quality.observe('webrtc-direct', summary(slow), 0, 1000);
  quality.observe('webrtc-relay', summary(slow), 0, 1001);
  const plan = () => quality.plan(wss, 'auto', true, 3000);
  assert.equal(plan().preferTurn, true);
  quality.observe('webrtc-relay', summary([...slow, ...slow]), 0, 1500);
  assert.deepEqual(plan(), { ...auto, webRtcMode: 'off' });
  quality.begin(wss);
  quality.observe('wss-relay', summary(slow.map(() => 360)), 0, 2000);
  assert.deepEqual(plan(), auto, 'do not favor a worse relay over WebRTC');
  quality.observe('wss-relay', summary(fast, 9), 0, 2100);
  assert.deepEqual(plan(), { ...auto, webRtcMode: 'off' });
});

test('an empty diagnostic window breaks a series of bad samples', () => {
  const quality = new RouteQuality();
  quality.begin(target);
  quality.observe('webrtc', summary(slow.slice(0, 6)), 0, 1000);
  quality.observe('webrtc', summary([]), 0, 1500);
  quality.observe('webrtc', summary(slow.slice(0, 3), 7), 0, 2000);
  assert.deepEqual(quality.plan(target, 'auto', true, 2001), auto);
});

test('only sustained fresh pre-decode video lag steers a low-RTT connection and recovery clears it', () => {
  const quality = new RouteQuality();
  quality.begin(target);
  const plan = () => quality.plan(target, 'auto', true, 40_000);
  const sample = (seq: number, lag: number, frameTime = seq * 1000) => {
    const frames = [90, 60, 30].map(offset => ({
      ts: frameTime - offset, bytes: 100, upstreamLagMs: lag, lagMs: 2000,
    }));
    quality.observe('webrtc-direct', summary([25], seq), 0, seq * 1000, undefined, frames, seq * 1000);
  };
  for (let i = 1; i <= 8; i++) sample(i, 900, 1000);
  assert.deepEqual(plan(), auto, 'idle video cannot repeat one stalled frame batch');
  for (let i = 9; i <= 12; i++) sample(i, 420);
  assert.deepEqual(plan(), auto);
  sample(13, 420);
  assert.equal(plan().preferTurn, true);
  for (let i = 14; i <= 21; i++) sample(i, 0);
  assert.deepEqual(plan(), auto, 'gateway transit does not penalize host route');
});

test('family changes isolate windows and prefer a viable direct alternative only in auto mode', () => {
  const quality = new RouteQuality();
  quality.begin(target);
  const plan = () => quality.plan(target, 'auto', true, 2000);
  quality.observe('webrtc-direct', summary(fast), 0, 1000, { family: 'IPv6' });
  quality.observe('webrtc-direct', summary(slow.slice(0, 7), 9), 0, 1100, { family: 'IPv4' });
  assert.deepEqual(plan(), auto);
  quality.observe('webrtc-direct', summary([240], 16), 0, 1200, { family: 'IPv4' });
  assert.deepEqual(plan(), { ...auto, preferFamily: 'IPv6' });
  for (const mode of ['direct', 'turn', 'off'] as const) {
    assert.deepEqual(quality.plan(target, mode, true, 2000), { ...auto, webRtcMode: mode });
  }
  assert.deepEqual(quality.plan(target, 'auto', true, 2000, true), auto);
  assert.deepEqual(quality.plan(target, 'auto', true, 62000), auto);
  quality.reset();
  quality.observe('webrtc-direct', summary(slow), 0, 1300, { family: 'IPv6', alternateFamily: 'IPv4' });
  assert.deepEqual(plan(), { ...auto, preferFamily: 'IPv4' });
  quality.observe('webrtc-direct', summary(slow, 9), 0, 1400, { family: 'IPv4', alternateFamily: 'IPv6' });
  assert.equal(plan().preferFamily, undefined, 'avoid switching between two poor direct paths');
});
