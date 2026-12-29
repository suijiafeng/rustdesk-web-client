import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encryptionLabelKeyFor,
  isBrowserRoute,
  isDirectRoute,
  isRelayRoute,
  routeLabelKeyFor,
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
  assert.equal(routeLabelKeyFor('direct', 'udp-kcp'), 'routeDirectUdp');
  assert.equal(routeLabelKeyFor('relay', 'udp-kcp'), 'routeRelay');
  assert.equal(routeLabelKeyFor('webrtc-direct', 'udp-kcp'), 'routeWebRtc');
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
