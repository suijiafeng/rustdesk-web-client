import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RELAY_HIGH_LATENCY_RTT_MS,
  encryptionLabelKeyFor,
  isBrowserRoute,
  isDirectRoute,
  isRelayRoute,
  routeLabelKeyFor,
  selectNetworkDegradeTipKey,
  shouldNotifyHighLatencyRelay,
} from './routeDiagnostics';

test('isRelayRoute, isDirectRoute, and routeLabelKeyFor classify all transport paths accurately', () => {
  assert.equal(isRelayRoute('relay'), true);
  assert.equal(isRelayRoute('webrtc-relay'), true);
  assert.equal(isRelayRoute('wss-relay'), true);
  assert.equal(isRelayRoute('direct'), false);
  assert.equal(isRelayRoute('webrtc-direct'), false);
  assert.equal(isRelayRoute(undefined), false);

  assert.equal(isDirectRoute('direct'), true);
  assert.equal(isDirectRoute('webrtc-direct'), true);
  assert.equal(isDirectRoute('relay'), false);
  assert.equal(isDirectRoute('wss-relay'), false);

  assert.equal(routeLabelKeyFor('relay'), 'routeRelay');
  assert.equal(routeLabelKeyFor('webrtc-relay'), 'routeWebRtcRelay');
  assert.equal(routeLabelKeyFor('direct'), 'routeDirect');
  assert.equal(routeLabelKeyFor('webrtc-direct'), 'routeWebRtc');
  assert.equal(routeLabelKeyFor('webrtc'), 'routeWebRtcUnknown');
  assert.equal(routeLabelKeyFor('wss-relay'), 'routeWssRelay');
  assert.equal(routeLabelKeyFor(undefined), null);
});

test('diagnostics show remote RTT for browser routes and gateway RTT for gateway routes', () => {
  for (const route of ['webrtc', 'webrtc-direct', 'webrtc-relay', 'wss-relay'] as const) {
    assert.equal(isBrowserRoute(route), true);
  }
  for (const route of ['direct', 'relay', undefined] as const) {
    assert.equal(isBrowserRoute(route), false);
  }
});

test('WSS end-to-end encryption depends on the host handshake, independently of the transport label', () => {
  assert.equal(encryptionLabelKeyFor({ route: 'wss-relay', encrypted: true }), 'linkEndToEnd');
  assert.equal(encryptionLabelKeyFor({ route: 'wss-relay', encrypted: false }), 'linkNoEndToEnd');
  assert.equal(encryptionLabelKeyFor({ route: 'relay', encrypted: false }), 'linkPlain');
  assert.equal(encryptionLabelKeyFor({ route: 'webrtc-direct', encrypted: true }), 'linkEncrypted');
});

test('shouldNotifyHighLatencyRelay requires sustained high RTT on unforced relay and fires at most once', () => {
  // Single high-RTT sample does not trigger prematurely
  const first = shouldNotifyHighLatencyRelay({
    route: 'relay',
    forceRelay: false,
    rttMs: RELAY_HIGH_LATENCY_RTT_MS + 10,
    consecutiveSamples: 0,
    alreadyNotified: false,
  });
  assert.deepEqual(first, { notify: false, nextConsecutiveSamples: 1 });

  // Dip back below threshold resets streak
  const dipped = shouldNotifyHighLatencyRelay({
    route: 'relay',
    forceRelay: false,
    rttMs: 80,
    consecutiveSamples: first.nextConsecutiveSamples,
    alreadyNotified: false,
  });
  assert.deepEqual(dipped, { notify: false, nextConsecutiveSamples: 0 });

  // Two sustained high-RTT samples trigger notice
  const s1 = shouldNotifyHighLatencyRelay({
    route: 'webrtc-relay',
    forceRelay: false,
    rttMs: 180,
    consecutiveSamples: 0,
    alreadyNotified: false,
  });
  const s2 = shouldNotifyHighLatencyRelay({
    route: 'webrtc-relay',
    forceRelay: false,
    rttMs: 195,
    consecutiveSamples: s1.nextConsecutiveSamples,
    alreadyNotified: false,
  });
  assert.deepEqual(s2, { notify: true, nextConsecutiveSamples: 2 });

  // Never nags when user explicitly forced relay, when direct, or after already notifying
  assert.equal(
    shouldNotifyHighLatencyRelay({
      route: 'relay',
      forceRelay: true,
      rttMs: 300,
      consecutiveSamples: 5,
      alreadyNotified: false,
    }).notify,
    false,
  );
  assert.equal(
    shouldNotifyHighLatencyRelay({
      route: 'direct',
      forceRelay: false,
      rttMs: 300,
      consecutiveSamples: 5,
      alreadyNotified: false,
    }).notify,
    false,
  );
  assert.equal(
    shouldNotifyHighLatencyRelay({
      route: 'relay',
      forceRelay: false,
      rttMs: 300,
      consecutiveSamples: 5,
      alreadyNotified: true,
    }).notify,
    false,
  );
});

test('selectNetworkDegradeTipKey tailors guidance to relay vs direct routes', () => {
  assert.equal(
    selectNetworkDegradeTipKey({ route: 'relay', hasLowerResolution: true }),
    'relayWeakNetworkLowerResolutionHint',
  );
  assert.equal(
    selectNetworkDegradeTipKey({ route: 'webrtc-relay', hasLowerResolution: false }),
    'relayWeakNetworkQualityReduced',
  );
  assert.equal(
    selectNetworkDegradeTipKey({ route: 'direct', hasLowerResolution: true }),
    'weakNetworkLowerResolutionHint',
  );
  assert.equal(
    selectNetworkDegradeTipKey({ route: 'webrtc-direct', hasLowerResolution: false }),
    'weakNetworkQualityReduced',
  );
});
