import test from 'node:test';
import assert from 'node:assert/strict';
import {
  armFastProbeWindow,
  computeDiagnosticsSummary,
  connectionHealth,
  createDiagnosticsState,
  evaluateProbeTickGap,
  FAST_PROBE_WINDOW_MS,
  FAST_SILENT_LINK_MIN_UNANSWERED,
  FAST_SILENT_LINK_TIMEOUT_MS,
  isSilentLinkStalled,
  PING_INTERVAL_MS,
  PING_TIMEOUT_MS,
  recordPingSent,
  recordPongReceived,
  resetQualityWindow,
  resolveSilentLinkThresholds,
  SILENT_LINK_MIN_UNANSWERED,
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

test('resetQualityWindow clears RTT samples while preserving counters and trailing unanswered probes', () => {
  let st = createDiagnosticsState();
  st = recordPingSent(st, 1, 1000);
  st = recordPongReceived(st, 1, 1025); // 25ms
  st = recordPingSent(st, 2, 2000);
  st = recordPongReceived(st, 2, 2045); // 45ms
  // Two unanswered probes after last inbound traffic (1025 -> 2045)
  st = recordPingSent(st, 3, 3000);
  st = recordPingSent(st, 4, 4000);
  // Timeout probe 3 so both timed-out and in-flight unanswered probes are covered
  st = sweepTimeouts(st, 5600, 2500);

  const reset = resetQualityWindow(st, 2045);
  assert.equal(reset.probes.length, 0);
  assert.equal(reset.totalSent, 4);
  assert.equal(reset.totalReceived, 2);
  assert.equal(reset.totalLost, 1);
  assert.equal(reset.lastPongAt, 2045);
  assert.deepEqual(reset.carriedUnansweredAt, [3000, 4000]);

  // Summary starts clean for the new route (no pre-switch RTT or packet loss)
  const summary = computeDiagnosticsSummary(reset, 5600);
  assert.equal(summary.avgRttMs, null);
  assert.equal(summary.windowReceived, 0);
  assert.equal(summary.windowLost, 0);
  assert.equal(summary.packetLossPct, 0);
  assert.equal(summary.health, 'waiting');
  assert.deepEqual(summary.history, []);

  // Silent-link detection stays eligible for native peers and keeps the 2 unanswered probes
  const withThird = recordPingSent(reset, 5, 5600);
  assert.equal(isSilentLinkStalled({
    state: withThird, nowMs: 2045 + SILENT_LINK_TIMEOUT_MS, lastInboundAtMs: 2045, peerAnswersPings: false,
  }), true);

  // Repeated resetQualityWindow calls keep carried unanswered timestamps intact
  const resetAgain = resetQualityWindow(withThird, 2045);
  assert.deepEqual(resetAgain.carriedUnansweredAt, [3000, 4000, 5600]);

  // Advancing lastInboundAtMs invalidates older carried probes
  assert.equal(isSilentLinkStalled({
    state: resetAgain, nowMs: 10_000, lastInboundAtMs: 5000, peerAnswersPings: true,
    timeoutMs: FAST_SILENT_LINK_TIMEOUT_MS, minUnanswered: FAST_SILENT_LINK_MIN_UNANSWERED,
  }), false);

  // A new pong clears carried unanswered probes and keeps post-switch packet loss at 0%
  const afterPong = recordPongReceived(recordPingSent(resetAgain, 6, 6000), 6, 6040);
  assert.equal(afterPong.carriedUnansweredAt, undefined);
  const afterSummary = computeDiagnosticsSummary(afterPong, 6040);
  assert.equal(afterSummary.avgRttMs, 40);
  assert.equal(afterSummary.windowReceived, 1);
  assert.equal(afterSummary.windowLost, 0);
  assert.equal(afterSummary.packetLossPct, 0);
  assert.equal(afterSummary.health, 'good');
});

test('resetQualityWindow drops stale unanswered probes before lastInboundAtMs and after a later pong', () => {
  let st = createDiagnosticsState();
  st = recordPingSent(st, 1, 1000); // dropped before pong 2
  st = recordPingSent(st, 2, 2000);
  st = recordPongReceived(st, 2, 2020);
  st = recordPingSent(st, 3, 3000); // before unrelated inbound frame at 3500
  st = recordPingSent(st, 4, 4000); // after unrelated inbound frame

  const reset = resetQualityWindow(st, 3500);
  assert.deepEqual(reset.carriedUnansweredAt, [4000]);

  // No unanswered probes after the last answered probe when reset with no prior args
  let answered = createDiagnosticsState();
  answered = recordPingSent(answered, 1, 1000);
  answered = recordPingSent(answered, 2, 2000);
  answered = recordPongReceived(answered, 2, 2020);
  const resetAnswered = resetQualityWindow(answered);
  assert.equal(resetAnswered.carriedUnansweredAt, undefined);
  assert.equal(resetAnswered.totalReceived, 1);
});

test('network-switch fast probe tightens silent detection after one interval and cancels on pong or expiry', () => {
  const armedAt = 10_000;
  const window = armFastProbeWindow(armedAt);
  let st = createDiagnosticsState();
  st = recordPingSent(st, 1, 9000);
  st = recordPongReceived(st, 1, 9020);

  // Immediately on switch (t = armedAt), keep normal thresholds so surviving links get one probe chance.
  assert.deepEqual(resolveSilentLinkThresholds(window, st, armedAt), {
    timeoutMs: SILENT_LINK_TIMEOUT_MS,
    minUnanswered: SILENT_LINK_MIN_UNANSWERED,
    active: true,
  });
  assert.deepEqual(resolveSilentLinkThresholds(window, st, armedAt + PING_INTERVAL_MS - 1), {
    timeoutMs: SILENT_LINK_TIMEOUT_MS,
    minUnanswered: SILENT_LINK_MIN_UNANSWERED,
    active: true,
  });

  // After one ping interval, 2 unanswered probes + shortened timeout detect a dead half-open socket.
  const fast = resolveSilentLinkThresholds(window, st, armedAt + PING_INTERVAL_MS);
  assert.deepEqual(fast, {
    timeoutMs: FAST_SILENT_LINK_TIMEOUT_MS,
    minUnanswered: FAST_SILENT_LINK_MIN_UNANSWERED,
    active: true,
  });
  st = recordPingSent(st, 2, armedAt);
  st = recordPingSent(st, 3, armedAt + PING_INTERVAL_MS);
  assert.equal(isSilentLinkStalled({
    state: st,
    nowMs: armedAt + FAST_SILENT_LINK_TIMEOUT_MS,
    lastInboundAtMs: armedAt,
    peerAnswersPings: true,
    timeoutMs: fast.timeoutMs,
    minUnanswered: fast.minUnanswered,
  }), true);

  // Only 1 unanswered probe does not falsely drop the link.
  const oneProbe = recordPingSent(createDiagnosticsState(), 1, armedAt);
  assert.equal(isSilentLinkStalled({
    state: oneProbe,
    nowMs: armedAt + FAST_SILENT_LINK_TIMEOUT_MS,
    lastInboundAtMs: armedAt,
    peerAnswersPings: true,
    timeoutMs: fast.timeoutMs,
    minUnanswered: fast.minUnanswered,
  }), false);

  // A healthy pong received at or after armedAt cancels the fast-probe window immediately.
  const recovered = recordPongReceived(st, 3, armedAt + PING_INTERVAL_MS + 40);
  assert.deepEqual(resolveSilentLinkThresholds(window, recovered, armedAt + PING_INTERVAL_MS + 50), {
    timeoutMs: SILENT_LINK_TIMEOUT_MS,
    minUnanswered: SILENT_LINK_MIN_UNANSWERED,
    active: false,
  });

  // An expired fast-probe window falls back cleanly to normal thresholds.
  assert.deepEqual(resolveSilentLinkThresholds(window, st, armedAt + FAST_PROBE_WINDOW_MS), {
    timeoutMs: SILENT_LINK_TIMEOUT_MS,
    minUnanswered: SILENT_LINK_MIN_UNANSWERED,
    active: false,
  });
});

test('evaluateProbeTickGap defers once per brief stall without disabling silent-link detection indefinitely', () => {
  // Normal tick clears any prior deferral.
  assert.deepEqual(
    evaluateProbeTickGap({ tickGapMs: PING_INTERVAL_MS, lastInboundAtMs: 1000, deferredInboundAt: 1000 }),
    { action: 'normal', skipSilentCheck: false, deferredInboundAt: null },
  );

  // First brief GC / switch stall defers once so queued inbound messages can drain.
  const firstStall = evaluateProbeTickGap({
    tickGapMs: PING_TIMEOUT_MS + 100,
    lastInboundAtMs: 1000,
    deferredInboundAt: null,
  });
  assert.deepEqual(firstStall, { action: 'brief-stall', skipSilentCheck: true, deferredInboundAt: 1000 });

  // Consecutive brief stall with zero new inbound traffic must NOT defer again.
  const secondStallDead = evaluateProbeTickGap({
    tickGapMs: PING_TIMEOUT_MS + 500,
    lastInboundAtMs: 1000,
    deferredInboundAt: firstStall.deferredInboundAt,
  });
  assert.deepEqual(secondStallDead, { action: 'brief-stall', skipSilentCheck: false, deferredInboundAt: 1000 });

  // Once fresh inbound traffic arrives, a later stall may safely defer once again.
  const laterStallAlive = evaluateProbeTickGap({
    tickGapMs: SILENT_LINK_TIMEOUT_MS,
    lastInboundAtMs: 3600,
    deferredInboundAt: secondStallDead.deferredInboundAt,
  });
  assert.deepEqual(laterStallAlive, { action: 'brief-stall', skipSilentCheck: true, deferredInboundAt: 3600 });

  // Sleep/long-freeze gap triggers full reset and clears deferral.
  assert.deepEqual(
    evaluateProbeTickGap({ tickGapMs: SILENT_LINK_TIMEOUT_MS + 1, lastInboundAtMs: 3600, deferredInboundAt: 3600 }),
    { action: 'sleep-reset', skipSilentCheck: false, deferredInboundAt: null },
  );
});

test('resetQualityWindow preserves unanswered probes across consecutive network-type switches (wifi -> none -> cellular)', () => {
  let st = createDiagnosticsState();
  st = recordPingSent(st, 1, 1000);
  st = recordPongReceived(st, 1, 1020);
  st = recordPingSent(st, 2, 2000); // unanswered before wifi -> none

  st = resetQualityWindow(st, 1020); // wifi -> none
  st = recordPingSent(st, 3, 2500);
  st = resetQualityWindow(st, 1020); // none -> cellular
  const fast = armFastProbeWindow(2500);
  st = recordPingSent(st, 4, 2500);

  const thresholds = resolveSilentLinkThresholds(fast, st, 2500 + PING_INTERVAL_MS);
  assert.equal(thresholds.timeoutMs, FAST_SILENT_LINK_TIMEOUT_MS);
  assert.equal(thresholds.minUnanswered, FAST_SILENT_LINK_MIN_UNANSWERED);
  assert.equal(isSilentLinkStalled({
    state: st,
    nowMs: 2500 + PING_INTERVAL_MS,
    lastInboundAtMs: 1020,
    peerAnswersPings: true,
    timeoutMs: thresholds.timeoutMs,
    minUnanswered: thresholds.minUnanswered,
  }), true);
});
