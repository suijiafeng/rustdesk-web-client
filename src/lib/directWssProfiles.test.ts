import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceKeyFor } from './devices.ts';
import { loadWssProfiles, passwordKeyFor, setServerWss, wssForServer } from './directWss/profiles.ts';

const first = { mode: 'id' as const, idServer: 'A.example', serverKey: 'key-A', peerId: '123 456 789' };
const second = { ...first, idServer: 'b.example' };
const proxy = 'wss://proxy.example/first';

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
