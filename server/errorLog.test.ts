import test from 'node:test';
import assert from 'node:assert/strict';
import { describeFailure } from '../shared/logFailure.ts';
import { logSessionReply } from './errorLog.ts';

test('protocol failures retain the safe reason and stage without arbitrary remote data', () => {
  const detail = 'WebRTC connection timed out [stage=ICE; private SDP and secret tokens]';
  const result = describeFailure({ code: 'TIMEOUT', stage: 'transport', detail });
  assert.equal(result.reason, 'WebRTC connection timed out');
  assert.equal(result.webRtcPhase, 'ICE');
  assert.equal(result.stage, 'transport');
  assert.ok(!JSON.stringify(result).includes('secret'));
  assert.equal(describeFailure(new Proxy({}, { get() { throw new Error('secret'); } })).code, 'UNKNOWN');
});

test('WSS diagnostics distinguish fixed identity failures and discard appended peer data', () => {
  for (const detail of [
    'identity server did not provide a signed peer public key',
    'peer public key changed during rendezvous',
    'invalid signed peer identity',
    'peer did not provide its signed identity',
    'identity server signature verification failed',
    'peer signature verification failed',
  ]) {
    const failure = { code: 'IDENTITY_INVALID', stage: 'identity', detail };
    assert.equal(describeFailure(failure).reason, detail);
    const untrusted = describeFailure({ ...failure, detail: detail + ' private-peer-data' });
    assert.equal(untrusted.reason, undefined);
    assert.ok(!JSON.stringify(untrusted).includes('private-peer-data'));
  }
});

test('gateway records structured errors without input, clipboard or credential fields', t => {
  const spy = t.mock.method(console, 'error', () => {});
  logSessionReply({ type: 'clipboard', text: 'private' });
  logSessionReply({ type: 'status', state: 'live', password: 'private' });
  logSessionReply({ type: 'status', state: 'error', code: 'PASSWORD_INVALID', stage: 'login', detail: 'private' });
  assert.equal(spy.mock.callCount(), 1);
  const line = spy.mock.calls[0].arguments[0];
  assert.ok(!line.includes('private'));
  const entry = JSON.parse(line);
  assert.equal(entry.failure.code, 'PASSWORD_INVALID');
  assert.equal(entry.failure.stage, 'login');
  assert.ok(Number.isFinite(Date.parse(entry.time)));
});

test('file failures are logged without paths or transferred data', t => {
  const spy = t.mock.method(console, 'error', () => {});
  logSessionReply({ type: 'fileEvent', action: 'block', data: 'private-file-content' });
  logSessionReply({ type: 'fileEvent', action: 'error', message: 'Cannot open /private-file-name' });
  assert.equal(spy.mock.callCount(), 1);
  const line = spy.mock.calls[0].arguments[0];
  assert.equal(JSON.parse(line).event, 'session.file_transfer');
  assert.ok(!line.includes('private-file'));
});
