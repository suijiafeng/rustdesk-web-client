import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceKeyFor } from './devices.ts';
import { loadWssProfiles, passwordKeyFor, serverIdentity, setServerWss, wssForServer, WSS_PROFILE_CONFLICT } from './directWss/profiles.ts';
import { parseDirectWssEndpoints } from './directWss/endpoints.ts';

const first = { mode: 'id' as const, idServer: 'A.example', serverKey: 'key-A', peerId: '123 456 789' };
const second = { ...first, idServer: 'b.example' };
const proxy = 'wss://proxy.example/first';

for (const [oldHost, idServer] of [
  ['a.example.', 'A.example:21116'],
  ['2001:0db8::1', '[2001:db8::1]:21116'],
  ['fe80:0::1%en0', 'fe80::1%en0'],
]) {
  test(`WSS and device identities preserve old bindings for ${oldHost}`, () => {
    const old = { ...first, idServer: oldHost };
    const edited = { ...first, idServer };
    const legacyServer = JSON.stringify([oldHost, 21116, first.serverKey]);
    const saved = loadWssProfiles({ directWssProfiles: { addresses: { [legacyServer]: proxy }, legacyServer } });
    assert.equal(serverIdentity(old), serverIdentity(edited));
    assert.equal(deviceKeyFor(old), deviceKeyFor(edited));
    assert.equal(wssForServer(saved, edited), proxy);
    assert.equal(passwordKeyFor(edited, saved), deviceKeyFor(old) + ':wss:' + proxy);
    assert.equal(wssForServer(saved, { ...edited, serverKey: 'key-B' }), '');
    const changed = setServerWss(saved, edited, 'https://new.example');
    assert.equal(wssForServer(changed, old), 'wss://new.example');
    assert.equal(Object.keys(changed.addresses).length, 1);
    const cleared = setServerWss(changed, old, '');
    assert.equal(wssForServer(cleared, edited), '');
    assert.equal(passwordKeyFor(edited, cleared), deviceKeyFor(edited) + ':gateway');
  });
}

test('equivalent server names with distinct old proxies require an explicit choice', () => {
  const addresses = {
    '["a.example.",21116,"key-A"]': proxy,
    '["a.example",21116,"key-A"]': 'wss://other.example',
    '["a.example",21117,"key-A"]': 'wss://port.example',
    '["a.example",21116,"key-B"]': 'wss://key.example',
  };
  const saved = loadWssProfiles({ directWssProfiles: { addresses } });
  for (const idServer of ['a.example', 'a.example.']) {
    const target = { ...first, idServer };
    const url = wssForServer(saved, target);
    assert.equal(url, WSS_PROFILE_CONFLICT);
    assert.equal(parseDirectWssEndpoints(url), null);
    assert.notEqual(passwordKeyFor(target, saved), deviceKeyFor(target));
  }
  const updated = setServerWss(saved, first, proxy);
  assert.equal(wssForServer(updated, first), proxy);
  assert.equal(wssForServer(updated, { ...first, idServer: 'a.example.:21117' }), 'wss://port.example');
  assert.equal(wssForServer(updated, { ...first, serverKey: 'key-B' }), 'wss://key.example');
  assert.equal(wssForServer(setServerWss(saved, first, ''), first), '');
  assert.deepEqual(saved.addresses, addresses);
});

test('server identity keeps IPv6 zones separate and does not change direct-IP keys', () => {
  const saved = setServerWss({ addresses: {} }, { idServer: 'fe80::1%en0' }, proxy);
  assert.equal(wssForServer(saved, { idServer: 'fe80::1%en1' }), '');
  assert.equal(deviceKeyFor({ mode: 'direct', host: '2001:0db8::1' }), 'direct:2001:0db8::1:21118');
});

test('migrate a global WSS address once and isolate ambiguous old passwords even when WSS is cleared', () => {
  const migrated = loadWssProfiles({ ...first, directWssUrl: 'https://PROXY.example/first/ws/id' });
  const same = { ...first, idServer: 'a.example:21116', serverKey: ' key-A ' };
  assert.equal(wssForServer(migrated, same), proxy);
  assert.equal(wssForServer(migrated, second), '');
  assert.equal(wssForServer(migrated, { ...first, serverKey: 'key-B' }), '');
  const proxyKey = passwordKeyFor(first, migrated);
  assert.equal(passwordKeyFor(same, migrated), proxyKey);
  assert.notEqual(proxyKey, deviceKeyFor(first));
  const cleared = setServerWss(migrated, first, '');
  const restored = loadWssProfiles({ ...first, directWssProfiles: JSON.parse(JSON.stringify(cleared)) });
  assert.equal(wssForServer(restored, first), '');
  assert.notEqual(passwordKeyFor(first, restored), deviceKeyFor(first));
  assert.notEqual(passwordKeyFor(first, restored), proxyKey);
  assert.equal(passwordKeyFor(second, restored), deviceKeyFor(second));
});

test('independent proxies keep distinct passwords and preserve known gateway and direct-IP credentials', () => {
  const initial = loadWssProfiles({});
  const a = setServerWss(initial, first, proxy);
  const both = setServerWss(a, second, 'b.example:8443');
  const changed = setServerWss(both, first, 'wss://proxy.example/other/');
  assert.equal(wssForServer(changed, second), 'wss://b.example:8443');
  assert.equal(wssForServer(changed, first), 'wss://proxy.example/other');
  assert.notEqual(passwordKeyFor(first, changed), passwordKeyFor(first, both));
  assert.equal(passwordKeyFor(second, changed), passwordKeyFor(second, both));
  assert.equal(passwordKeyFor(first, setServerWss(changed, first, '')), deviceKeyFor(first));
  const direct = { ...first, mode: 'direct' as const, host: '192.0.2.1' };
  assert.equal(passwordKeyFor(direct, changed), deviceKeyFor(direct));
});

test('invalid nonempty WSS preferences never select gateway credentials', () => {
  const invalid = loadWssProfiles({ ...first, directWssUrl: 'invalid address' });
  assert.equal(wssForServer(invalid, first), 'invalid address');
  assert.notEqual(passwordKeyFor(first, invalid), deviceKeyFor(first));
});
