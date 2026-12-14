import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deviceKeyFor,
  formatPeerId,
  formatPrimaryId,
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
