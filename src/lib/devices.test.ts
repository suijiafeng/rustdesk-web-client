import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deviceKeyFor,
  formatPeerId,
  formatPrimaryId,
  loadSavedDevices,
  parseDirectAddress,
  parseDirectPort,
  removeDevice,
  renameDeviceAlias,
  toggleFavoriteDevice,
  upsertRecentDevice,
} from './devices.ts';

test('formatPeerId formats numeric RustDesk IDs into 3-digit spaced groups', () => {
  assert.equal(formatPeerId('187685134'), '187 685 134');
  assert.equal(formatPeerId('187 685 134'), '187 685 134');
  assert.equal(formatPeerId('workstation-01'), 'workstation-01');
});

test('direct ports only default when blank and canonicalize the displayed address and saved key', () => {
  for (const value of ['', ' ', undefined]) assert.equal(parseDirectPort(value), 21118);
  for (const value of ['0', '65536', '-1', '+2', '3.5', '1e3', '0xff', 'abc', '25x']) {
    assert.equal(parseDirectPort(value), null, value);
  }
  assert.equal(parseDirectPort('00001'), 1);
  assert.equal(parseDirectPort(' 65535 '), 65535);
  const device = { mode: 'direct', host: '2001:db8::1', port: '0022' } as const;
  assert.equal(formatPrimaryId(device), '[2001:db8::1]:22');
  assert.equal(deviceKeyFor(device), deviceKeyFor({ ...device, port: '22' }));
});

test('completed direct addresses use the inline port and leave bare IPv6 groups intact', () => {
  for (const [input, field, host, port] of [
    [' 192.0.2.10:0022 ', '21118', '192.0.2.10', '22'],
    ['Box.example：65535', 'bad', 'Box.example', '65535'],
    ['https://box.example:21119/path', '', 'box.example', '21119'],
    ['box.example', ' 1234 ', 'box.example', '1234'],
    ['[2001:db8::1]:00080', '21118', '2001:db8::1', '80'],
    ['[::1]', '22', '::1', '22'],
    ['2001:db8::1:1234', '', '2001:db8::1:1234', '21118'],
    ['::ffff:192.0.2.10', '7', '::ffff:192.0.2.10', '7'],
    ['[fe80::1%en0]:22', '', 'fe80::1%en0', '22'],
  ]) {
    const parsed = parseDirectAddress(input, field);
    assert.deepEqual(parsed, { host, port }, input);
    const target = { mode: 'direct' as const, host: input, port: field };
    const label = formatPrimaryId(target);
    assert.deepEqual(parseDirectAddress(label), parsed, label);
    assert.equal(deviceKeyFor(target), deviceKeyFor({ mode: 'direct', host, port }), input);
  }
});

test('invalid addresses retain both original fields and cannot silently use a fallback port', () => {
  for (const address of ['box:', 'box:0', 'box:65536', 'box:-3', 'box:1e3', '[::1]:2x', '[::1]:']) {
    const result = parseDirectAddress(address, '21118');
    assert.deepEqual(result, { host: address, port: '21118', error: 'errInvalidPort', errorField: 'host' });
    assert.equal(formatPrimaryId({ mode: 'direct', ...result }), address);
    assert.deepEqual(parseDirectAddress(result.host, result.port), result);
  }
  assert.deepEqual(parseDirectAddress('[::1]', ' 7x'), {
    host: '[::1]', port: ' 7x', error: 'errInvalidPort', errorField: 'port',
  });
  for (const host of ['', ':22', '[::1', '[::1]22', 'box:1:2', '2001:db8::1:21118']) {
    assert.equal(parseDirectAddress(host).error, 'errMissingHost', host);
  }
});

test('legacy direct history restores the actual address and keeps favorites through normalization', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const base = { mode: 'direct' as const, favorite: false, hostname: 'Office', platform: 'Linux' };
  const raw = JSON.stringify([
    { ...base, key: 'current', host: '::1', port: '22', lastConnectedAt: 5 },
    { ...base, key: 'old', host: '[::1]:22', port: '21118', favorite: true, alias: 'Lab', lastConnectedAt: 4 },
    { ...base, key: 'number', host: 'Box', port: 1234, lastConnectedAt: 3 },
    { ...base, key: 'bad', host: 'Box:0', port: '21118', lastConnectedAt: 2 },
  ]);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: { getItem: () => raw } } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const devices = loadSavedDevices();
  assert.equal(devices.length, 3);
  assert.equal(devices[0].favorite, true);
  assert.equal(devices[0].alias, 'Lab');
  assert.equal(devices[0].lastConnectedAt, 5);
  assert.equal(devices[1].key, 'direct:box:1234');
  assert.equal(parseDirectAddress(devices[2].host, devices[2].port).error, 'errInvalidPort');
  const updated = upsertRecentDevice(devices, { ...base, host: '[::1]:0022', port: '21118' }, 6);
  assert.equal(updated.length, 3);
  assert.equal(updated[0].host, '::1');
  assert.equal(updated[0].port, '22');
  assert.equal(updated[0].alias, 'Lab');
  assert.equal(updated[0].favorite, true);
});

test('ID keys follow the dial address and distinguish server ports and public keys', () => {
  const input = { mode: 'id', peerId: '187 685 134', idServer: ' HBBS.example:21116 ', serverKey: ' Key= ' } as const;
  const key = deviceKeyFor(input);
  assert.equal(key, deviceKeyFor({ ...input, peerId: '187685134', idServer: 'https://hbbs.example/path', serverKey: 'Key=' }));
  assert.notEqual(key, deviceKeyFor({ ...input, idServer: 'other.example' }));
  assert.notEqual(key, deviceKeyFor({ ...input, idServer: 'hbbs.example:21117' }));
  assert.notEqual(key, deviceKeyFor({ ...input, serverKey: 'key=' }));
  assert.notEqual(key, 'id:187685134');
});

test('upsertRecentDevice deduplicates by target key, preserves favorite and alias, and sorts newest first', () => {
  let list = upsertRecentDevice(
    [],
    {
      mode: 'id',
      peerId: '187 685 134',
      idServer: 'vm.suijf.site:21116',
      hostname: 'MacBook Pro',
      platform: 'Mac OS',
    },
    1000,
  );
  assert.equal(list.length, 1);
  assert.equal(list[0].peerId, '187685134');

  list = toggleFavoriteDevice(list, list[0].key);
  list = renameDeviceAlias(list, list[0].key, '  Studio Mac  ');
  assert.equal(list[0].favorite, true);
  assert.equal(list[0].alias, 'Studio Mac');

  list = upsertRecentDevice(
    list,
    {
      mode: 'direct',
      host: '192.168.1.50',
      port: '21118',
      hostname: 'Office PC',
      platform: 'Windows',
    },
    2000,
  );
  assert.equal(list.length, 2);
  assert.equal(list[0].hostname, 'Office PC');

  // Reconnecting to the first device moves it back to the top and preserves favorite and alias
  list = upsertRecentDevice(
    list,
    {
      mode: 'id',
      peerId: '187685134',
      idServer: 'vm.suijf.site:21116',
      hostname: 'MacBook Pro',
      platform: 'Mac OS',
    },
    3000,
  );
  assert.equal(list.length, 2);
  assert.equal(list[0].hostname, 'MacBook Pro');
  assert.equal(list[0].favorite, true);
  assert.equal(list[0].alias, 'Studio Mac');

  // Blank alias clears it cleanly
  list = renameDeviceAlias(list, list[0].key, '   ');
  assert.equal(list[0].alias, undefined);

  list = removeDevice(list, list[1].key);
  assert.equal(list.length, 1);
});
