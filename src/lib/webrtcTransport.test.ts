import assert from 'node:assert/strict';
import test from 'node:test';
import { CandidatePreference } from './webrtc/ice';
import { readSelectedTransport } from './webrtc/transport';

test('only the selected pair describes the path, with no raw addresses or speculative family', async () => {
  const reports = new Map<string, unknown>([
    ['transport', { type: 'transport', selectedCandidatePairId: 'selected' }],
    ['selected', { type: 'candidate-pair', localCandidateId: 'a', remoteCandidateId: 'b' }],
    ['other', { type: 'candidate-pair', state: 'succeeded', localCandidateId: 'c', remoteCandidateId: 'd' }],
    ['c', { candidateType: 'host', address: '2001:db8::1' }],
    ['d', { candidateType: 'prflx', address: '2001:db8::2' }],
  ]);
  const pc = { getStats: async () => reports as unknown as RTCStatsReport };
  const read = async (a: string, b: string, type = 'host') => {
    reports.set('a', { candidateType: 'host', address: a, protocol: 'udp' });
    reports.set('b', { candidateType: type, ip: b, protocol: 'udp' });
    return (await readSelectedTransport(pc))?.path;
  };
  assert.deepEqual(await read('192.168.1.2', '192.168.1.5'),
    { family: 'IPv4', protocol: 'UDP', lan: true, alternateFamily: 'IPv6' });
  reports.delete('other');
  assert.equal((await read('10.0.0.1', '10.0.1.2'))?.lan, false);
  assert.equal((await read('fd00::1', 'fd00::2'))?.lan, true);
  assert.equal((await read('fd00::1', 'fd00::2', 'srflx'))?.lan, false);
  assert.equal((await read('2001:db8::1', '2001:db8::2'))?.lan, false);
  assert.equal((await read('hidden.local', 'hidden.local'))?.family, undefined);
  assert.equal((await read('hidden.local', '2001:db8::1'))?.family, 'IPv6');
  assert.equal((await read('10.0.0.1', '2001:db8::1'))?.family, undefined);
  reports.set('a', { candidateType: 'relay', protocol: 'udp', relayProtocol: 'tls', address: '192.0.2.4' });
  assert.deepEqual((await readSelectedTransport(pc))?.path, { protocol: 'TCP' });
});

test('the preferred family gets a bounded head start without dropping fallbacks or delaying mDNS', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pref = new CandidatePreference('IPv6');
  const order: string[] = [];
  const send = (ip: string, type = 'host') => {
    const apply = () => { order.push(ip); };
    if (!pref.defer('candidate:1 1 UDP 1 ' + ip + ' 1234 typ ' + type, apply)) apply();
  };
  send('10.0.0.1');
  send('fd00::1');
  send('host.local');
  send('192.0.2.1', 'relay');
  assert.deepEqual(order, ['fd00::1', 'host.local', '192.0.2.1']);
  t.mock.timers.tick(160);
  assert.equal(order.at(-1), '10.0.0.1');
  send('10.0.0.2');
  assert.equal(order.at(-1), '10.0.0.2');
  const cancelled = new CandidatePreference('IPv4');
  assert.ok(cancelled.defer('candidate:1 1 UDP 1 fd00::2 4567 typ host', () => assert.fail('closed')));
  cancelled.close();
  t.mock.timers.tick(200);
});

test('an established preferred connection keeps late candidates in reserve until a disconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pc = {
    connectionState: 'connected' as RTCPeerConnectionState,
    iceConnectionState: 'completed' as RTCIceConnectionState,
    addIceCandidate: t.mock.fn(async () => {}),
  };
  const pref = new CandidatePreference('IPv4', pc);
  const remote = { candidate: 'candidate:1 1 UDP 1 fd00::1 4567 typ host' };
  await pref.add(pc as unknown as RTCPeerConnection, remote);
  t.mock.timers.tick(1000);
  assert.equal(pc.addIceCandidate.mock.callCount(), 0);
  pc.iceConnectionState = 'disconnected';
  pref.checkConnection();
  pref.checkConnection();
  assert.equal(pc.addIceCandidate.mock.callCount(), 1);
});
