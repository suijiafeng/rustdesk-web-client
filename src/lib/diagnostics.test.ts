import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDiagnosticsSummary,
  connectionHealth,
  createDiagnosticsState,
  isSilentLinkStalled,
  recordPingSent,
  recordPongReceived,
  SILENT_LINK_TIMEOUT_MS,
  sweepTimeouts,
} from './diagnostics.ts';

test('connection health follows the slower link even with a fast gateway or closed panel', () => {
  const empty = computeDiagnosticsSummary(createDiagnosticsState(), 0);
  const fast = computeDiagnosticsSummary(recordPongReceived(recordPingSent(createDiagnosticsState(), 1, 0), 1, 23), 23);
  assert.equal(connectionHealth(0, empty, null), 'waiting');
  assert.equal(connectionHealth(0, fast, null), 'good');
  assert.equal(connectionHealth(340, fast, null), 'poor');
  assert.equal(connectionHealth(510, undefined, null), 'poor');
  assert.equal(connectionHealth(80, empty, null), 'fair');
  assert.equal(connectionHealth(23, { ...fast, avgRttMs: 200 }, null), 'poor');
  assert.equal(connectionHealth(23, { ...fast, currentRttMs: 300 }, null), 'poor');
  assert.equal(connectionHealth(23, { ...fast, jitterMs: 55 }, null), 'poor');
  assert.equal(connectionHealth(23, { ...fast, packetLossPct: 1 }, null), 'fair');
  assert.equal(connectionHealth(23, undefined, null), 'good');
  assert.equal(connectionHealth(0, undefined, null), 'waiting');
  assert.equal(connectionHealth(510, fast, null, true), 'recovering');
});

test('diagnostics computes raw ping-pong latency, min/avg/max, and jitter accurately', () => {
  let st = createDiagnosticsState();
  st = recordPingSent(st, 1, 1000);
  st = recordPongReceived(st, 1, 1020); // 20ms
  st = recordPingSent(st, 2, 2000);
  st = recordPongReceived(st, 2, 2030); // 30ms
  st = recordPingSent(st, 3, 3000);
  st = recordPongReceived(st, 3, 3040); // 40ms

  const summary = computeDiagnosticsSummary(st, 3100);
  assert.equal(summary.currentRttMs, 40);
  assert.equal(summary.minRttMs, 20);
  assert.equal(summary.maxRttMs, 40);
  assert.equal(summary.avgRttMs, 30);
  assert.equal(summary.jitterMs, 10);
  assert.equal(summary.packetLossPct, 0);
  assert.equal(summary.windowReceived, 3);
  assert.equal(summary.windowLost, 0);
  assert.equal(summary.health, 'good');
});

test('diagnostics detects packet loss from both timeouts and skipped sequence numbers', () => {
  let st = createDiagnosticsState();
  // seq 1 answered in 25ms
  st = recordPingSent(st, 1, 1000);
  st = recordPongReceived(st, 1, 1025);
  // seq 2 dropped by proxy before seq 3 pong arrives
  st = recordPingSent(st, 2, 2000);
  st = recordPingSent(st, 3, 3000);
  st = recordPongReceived(st, 3, 3035);
  // seq 4 times out (>2500ms without pong)
  st = recordPingSent(st, 4, 4000);

  st = sweepTimeouts(st, 6600, 2500);
  const summary = computeDiagnosticsSummary(st, 6600, 2500);

  assert.equal(summary.windowReceived, 2);
  assert.equal(summary.windowLost, 2);
  assert.equal(summary.packetLossPct, 50);
  assert.equal(summary.totalLost, 2);
  assert.equal(summary.health, 'poor');
  assert.equal(summary.history.length, 4);
  assert.equal(summary.history[1].lost, true);
  assert.equal(summary.history[3].lost, true);
});

test('diagnostics ignores duplicate or late pongs and enforces rolling window size', () => {
  let st = createDiagnosticsState();
  const pending = recordPingSent(st, 1, 1000);
  assert.equal(recordPongReceived(pending, 999, 1010), pending);
  for (let i = 1; i <= 5; i++) {
    st = recordPingSent(st, i, i * 1000, 3);
    st = recordPongReceived(st, i, i * 1000 + 10 * i);
  }
  // Duplicate pong for seq 5 should not change counts
  st = recordPongReceived(st, 5, 9999);
  // Unknown seq should be ignored
  st = recordPongReceived(st, 999, 9999);

  const summary = computeDiagnosticsSummary(st, 6000);
  assert.equal(summary.windowSent, 3);
  assert.equal(summary.windowReceived, 3);
  assert.equal(summary.totalSent, 5);
  assert.equal(summary.totalReceived, 5);
  assert.equal(summary.minRttMs, 30);
  assert.equal(summary.maxRttMs, 50);
  assert.equal(summary.currentRttMs, 50);
});

test('isSilentLinkStalled detects blackholes without penalizing silent legacy peers or active links', () => {
  let st = createDiagnosticsState();
  st = recordPingSent(st, 1, 1000);
  st = recordPingSent(st, 2, 2000);
  st = recordPingSent(st, 3, 3000);

  // Legacy host that never replied to ping and isn't a gateway socket must not be disconnected.
  assert.equal(isSilentLinkStalled({
    state: st, nowMs: 1000 + SILENT_LINK_TIMEOUT_MS, lastInboundAtMs: 0, peerAnswersPings: false,
  }), false);

  // Gateway socket with >=3 unanswered probes and silence past timeout triggers reconnect.
  assert.equal(isSilentLinkStalled({
    state: st, nowMs: SILENT_LINK_TIMEOUT_MS, lastInboundAtMs: 0, peerAnswersPings: true,
  }), true);

  // Silence shorter than timeout or recent inbound frame resets stall detection.
  assert.equal(isSilentLinkStalled({
    state: st, nowMs: SILENT_LINK_TIMEOUT_MS - 1, lastInboundAtMs: 0, peerAnswersPings: true,
  }), false);
  assert.equal(isSilentLinkStalled({
    state: st, nowMs: 8000, lastInboundAtMs: 2500, peerAnswersPings: true,
  }), false);

  // Native peer that previously answered at least one pong is eligible once probes stall.
  let native = createDiagnosticsState();
  native = recordPingSent(native, 1, 0);
  native = recordPongReceived(native, 1, 20);
  native = recordPingSent(native, 2, 1000);
  native = recordPingSent(native, 3, 2000);
  native = recordPingSent(native, 4, 3000);
  assert.equal(isSilentLinkStalled({
    state: native, nowMs: 20 + SILENT_LINK_TIMEOUT_MS, lastInboundAtMs: 20, peerAnswersPings: false,
  }), true);
});
