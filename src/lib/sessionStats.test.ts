import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { computeDiagnosticsSummary, createDiagnosticsState, recordPingSent, recordPongReceived, type DiagnosticsSummary } from './diagnostics.ts';
import type { GatewayVideoStats } from './protocol.ts';
import { createTelemetryStore, useTelemetryBadge, type TelemetryStore } from './sessionStats.ts';

function makeSummary(overrides: Partial<DiagnosticsSummary> = {}): DiagnosticsSummary {
  return {
    currentRttMs: 20,
    avgRttMs: 20,
    minRttMs: 20,
    maxRttMs: 20,
    jitterMs: 2,
    windowSent: 1,
    windowReceived: 1,
    windowLost: 0,
    inFlight: 0,
    packetLossPct: 0,
    totalSent: 1,
    totalReceived: 1,
    totalLost: 0,
    health: 'good',
    history: [{ seq: 1, rttMs: 20, lost: false }],
    ...overrides,
  };
}

function makeGatewayVideo(overrides: Partial<GatewayVideoStats> = {}): GatewayVideoStats {
  return {
    recovering: false,
    queuedBytes: 0,
    droppedFrames: 0,
    ...overrides,
  };
}

test('FPS limit changes publish to diagnostics without invalidating the layout', () => {
  const store = createTelemetryStore(makeSummary()).statsStore;
  let stats = 0;
  let layouts = 0;
  store.subscribe(() => { stats++; });
  store.subscribeLayout(() => { layouts++; });
  store.setStats(previous => ({
    ...previous, effectiveFps: 12,
  }));
  assert.equal(stats, 1);
  assert.equal(layouts, 0);
  assert.equal(store.getSnapshot().effectiveFps, 12);
});

test('connection times use the current login clock and ignore old frames, re-paints and probe resets', () => {
  const store = createTelemetryStore(makeSummary());
  let changes = 0;
  store.subscribe(() => { changes++; });
  store.subscribeBadge(() => assert.fail('startup must not update the toolbar'));
  store.markConnection('loginMs', 5);
  assert.equal(store.getSnapshot().timings, undefined);
  store.beginConnection(100);
  store.markConnection('loginMs', 100.3);
  store.markConnection('loginMs', 160);
  store.markConnection('firstPaintMs', 200.9);
  assert.deepEqual(store.getSnapshot().timings, { loginMs: 0, firstPaintMs: 101 });
  store.setGatewayVideo(makeGatewayVideo({ queuedBytes: 0 }));
  store.markConnection('readyMs', 233.2);
  store.markConnection('firstPaintMs', 280);
  store.markConnection('readyMs', 600);
  store.setDiagSummary(makeSummary({ totalSent: 4 }));
  assert.deepEqual(store.getSnapshot().timings, { loginMs: 0, firstPaintMs: 101, readyMs: 133 });
  assert.equal(changes, 6);
  store.beginConnection(800);
  store.markConnection('firstPaintMs', 790);
  store.markConnection('firstPaintMs', NaN);
  store.markConnection('loginMs', 820);
  assert.deepEqual(store.getSnapshot().timings, { loginMs: 20 });
  assert.equal(changes, 8);
});

test('createTelemetryStore link slice ignores diagnostics summary and unrelated gatewayVideo updates', () => {
  const store = createTelemetryStore(makeSummary());
  let linkCalls = 0;
  let badgeCalls = 0;
  let allCalls = 0;
  const unsubLink = store.subscribeLink(() => { linkCalls++; });
  const unsubBadge = store.subscribeBadge(() => { badgeCalls++; });
  const unsubAll = store.subscribe(() => { allCalls++; });

  const initialLink = store.getLinkSnapshot();
  const initialBadge = store.getBadgeSnapshot();

  // Updating unrelated summary metadata (totalSent, inFlight, min/max, history) leaves badge and link stable.
  store.setDiagSummary(makeSummary({
    minRttMs: 12,
    maxRttMs: 35,
    windowSent: 2,
    inFlight: 1,
    totalSent: 2,
    history: [{ seq: 1, rttMs: 20, lost: false }, { seq: 2, rttMs: 20, lost: false }],
  }));
  assert.equal(linkCalls, 0);
  assert.equal(badgeCalls, 0);
  assert.equal(allCalls, 1);
  assert.equal(store.getLinkSnapshot(), initialLink);
  assert.equal(store.getBadgeSnapshot(), initialBadge);

  // Updating displayed summary fields notifies badge + full subscribers, NOT link subscribers.
  store.setDiagSummary(makeSummary({ avgRttMs: 42, currentRttMs: 55, packetLossPct: 1.5, jitterMs: 9 }));
  assert.equal(linkCalls, 0);
  assert.equal(badgeCalls, 1);
  assert.equal(allCalls, 2);
  assert.equal(store.getLinkSnapshot(), initialLink);
  assert.deepEqual(store.getBadgeSnapshot(), {
    rtt: 0,
    recovering: false,
    avgRttMs: 42,
    currentRttMs: 55,
    packetLossPct: 1.5,
    jitterMs: 9,
  });

  // Changing non-recovering gatewayVideo fields leaves both narrow slices untouched.
  store.setGatewayVideo(makeGatewayVideo({ queuedBytes: 1024, droppedFrames: 3 }));
  assert.equal(linkCalls, 0);
  assert.equal(badgeCalls, 1);
  assert.equal(allCalls, 3);

  // Changing recovering flag notifies both link and badge slices.
  store.setGatewayVideo(makeGatewayVideo({ recovering: true }));
  assert.equal(linkCalls, 1);
  assert.equal(badgeCalls, 2);
  assert.equal(store.getLinkSnapshot().recovering, true);
  assert.equal(store.getBadgeSnapshot().recovering, true);

  // Changing rtt notifies both link and badge slices; pacing-only change notifies neither.
  store.setRtt(0, 12);
  assert.equal(linkCalls, 1);
  assert.equal(badgeCalls, 2);
  store.setRtt(25, 25);
  assert.equal(linkCalls, 2);
  assert.equal(badgeCalls, 3);
  assert.equal(store.getLinkSnapshot().rtt, 25);
  assert.equal(store.getBadgeSnapshot().rtt, 25);

  unsubLink();
  unsubBadge();
  unsubAll();
});

test('setDiagSummary suppresses notifications when all summary fields and history match', () => {
  let state = createDiagnosticsState();
  state = recordPingSent(state, 1, 1000);
  state = recordPongReceived(state, 1, 1025);
  const initial = computeDiagnosticsSummary(state, 1100);
  const store = createTelemetryStore(initial);
  let calls = 0;
  store.subscribe(() => { calls++; });

  // Fresh object with identical values and history items should not notify.
  store.setDiagSummary(computeDiagnosticsSummary(state, 1200));
  assert.equal(calls, 0);

  // New history entry notifies even if scalar averages remain unchanged.
  state = recordPingSent(state, 2, 1300);
  state = recordPongReceived(state, 2, 1325);
  store.setDiagSummary(computeDiagnosticsSummary(state, 1400));
  assert.equal(calls, 1);
});

test('useTelemetryBadge returns link-only slice when includeSummary is false and summary fields when true', () => {
  const store = createTelemetryStore(makeSummary({ avgRttMs: 30, currentRttMs: 35, packetLossPct: 2, jitterMs: 5 }));
  store.setRtt(18);
  store.setGatewayVideo(makeGatewayVideo({ recovering: true }));

  let captured: unknown = undefined;
  function Probe({ target, includeSummary }: { target?: TelemetryStore; includeSummary: boolean }) {
    captured = useTelemetryBadge(target, includeSummary);
    return React.createElement('span');
  }

  renderToStaticMarkup(React.createElement(Probe, { includeSummary: false }));
  assert.equal(captured, null);
  renderToStaticMarkup(React.createElement(Probe, { target: store, includeSummary: false }));
  assert.deepEqual(captured, {
    rtt: 18, recovering: true, avgRttMs: null, currentRttMs: null, packetLossPct: 0, jitterMs: null,
  });
  renderToStaticMarkup(React.createElement(Probe, { target: store, includeSummary: true }));
  assert.deepEqual(captured, {
    rtt: 18, recovering: true, avgRttMs: 30, currentRttMs: 35, packetLossPct: 2, jitterMs: 5,
  });
});

test('diagnostic samples keep video at send time and match replies across probe resets', () => {
  let state = createDiagnosticsState();
  const store = createTelemetryStore(computeDiagnosticsSummary(state, 0));
  const publish = (time: number) => store.setDiagSummary(computeDiagnosticsSummary(state, time));
  const samples = () => store.getSnapshot().samples;
  const video = store.statsStore;
  video.setStats(prev => ({ ...prev, streamState: 'active', renderFps: 51 }));
  state = recordPingSent(state, 40, 1000);
  publish(1000);
  assert.equal(samples()[0].values.rtt, null);
  video.setStats(prev => ({ ...prev, renderFps: 32 }));
  state = recordPingSent(state, 41, 2000);
  publish(2000);
  state = recordPongReceived(state, 40, 2100);
  publish(2100);
  assert.deepEqual(samples().map(s => [s.values.fps, s.values.rtt]), [[51, 1100], [32, null]]);
  state = recordPongReceived(state, 41, 2150);
  publish(2150);
  assert.equal(samples()[1].values.rtt, 150);
  state = createDiagnosticsState();
  publish(2400);
  assert.equal(samples().length, 0);
  state = recordPingSent(state, 42, 3000);
  state = recordPongReceived(state, 42, 3031);
  publish(3031);
  assert.equal(samples()[0].values.rtt, 31);
});

test('trend history expires after 24 seconds and marks missed probes without inventing zero RTT', () => {
  let state = createDiagnosticsState();
  const store = createTelemetryStore(computeDiagnosticsSummary(state, 0));
  for (let seq = 1; seq <= 31; seq++) {
    state = recordPingSent(state, seq, seq * 1000);
    if (seq !== 30) state = recordPongReceived(state, seq, seq * 1000 + 30);
    store.setDiagSummary(computeDiagnosticsSummary(state, seq * 1000 + 30));
  }
  const { samples } = store.getSnapshot();
  assert.equal(samples.length, 24);
  assert.equal(samples[0].seq, 8);
  assert.equal(samples[22].lost, true);
  assert.equal(samples[22].values.rtt, null);
  assert.equal(samples[23].values.rtt, 30);
  state = recordPingSent(state, 32, 55_000);
  store.setDiagSummary(computeDiagnosticsSummary(state, 55_000));
  assert.equal(store.getSnapshot().samples.length, 1);
});
