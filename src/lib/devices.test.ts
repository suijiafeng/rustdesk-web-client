import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPort, isValidPort, isValidServerAddress, MAX_ADDRESS_LENGTH } from '../../shared/serverAddress.ts';
import {
  deviceKeyFor,
  formatPeerId,
  formatPrimaryId,
  isValidDeviceAlias,
  normalizeDeviceDisplayPrefs,
  normalizeSavedDevices,
  parseDirectAddress,
  parseDirectPort,
  removeDevice,
  renameDeviceAlias,
  resolveEffectiveTouchMode,
  toggleFavoriteDevice,
  updateDeviceDisplayPrefs,
  upsertRecentDevice,
} from './devices.ts';

test('formatPeerId formats numeric RustDesk IDs into 3-digit spaced groups', () => {
  assert.equal(formatPeerId('187685134'), '187 685 134');
  assert.equal(formatPeerId('187 685 134'), '187 685 134');
  assert.equal(formatPeerId('workstation-01'), 'workstation-01');
});

test('direct ports only default when blank and canonicalize the displayed address and saved key', () => {
  for (const value of ['', ' ', undefined]) assert.equal(parseDirectPort(value), 21118);
  for (const value of ['0', '65536', '-1', '+2', '3.5', '1e3', '0xff', 'abc', '25x', '000001', '22\n', '\t']) {
    assert.equal(parseDirectPort(value), null, value);
  }
  for (const value of [0, 65536, -1, 1.5, NaN, Infinity, '22', null, true]) assert.equal(isValidPort(value), false);
  for (const value of [1, 21118, 65535]) assert.equal(isValidPort(value), true);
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
    ['office_pc:21118', '', 'office_pc', '21118'],
    ['192.0.2.20 : 21118', '', '192.0.2.20', '21118'],
    ['[2001:db8::1] ： 21119', '21118', '2001:db8::1', '21119'],
    ['rd_server : 21116/proxy', '', 'rd_server', '21116'],
    ['https://box.example:21119/path', '', 'box.example', '21119'],
    ['https://例子.测试:21116/path?q=1', '', '例子.测试', '21116'],
    ['my-box.example.', '', 'my-box.example.', '21118'],
    ['box.example', ' 1234 ', 'box.example', '1234'],
    ['[2001:db8::1]:00080', '21118', '2001:db8::1', '80'],
    ['[::1]', '22', '::1', '22'],
    ['2001:db8::1:1234', '', '2001:db8::1:1234', '21118'],
    ['::ffff:192.0.2.10', '7', '::ffff:192.0.2.10', '7'],
    ['[fe80::1%en0]:22', '', 'fe80::1%en0', '22'],
  ]) {
    const parsed = parseDirectAddress(input, field);
    assert.deepEqual(parsed, { host, port }, input);
    assert.equal(isValidServerAddress(input), true, input);
    assert.deepEqual(checkPort(input, Number(field) || 21118), { host, port: Number(port) }, input);
    const target = { mode: 'direct' as const, host: input, port: field };
    const label = formatPrimaryId(target);
    assert.deepEqual(parseDirectAddress(label), parsed, label);
    assert.equal(deviceKeyFor(target), deviceKeyFor({ mode: 'direct', host, port }), input);
  }
});

test('server and direct addresses reject malformed hosts before normalization or dialing', () => {
  for (const raw of [undefined, null, {}, 222]) assert.equal(isValidServerAddress(raw), false);
  const longest = 'https://box.example/'.padEnd(MAX_ADDRESS_LENGTH, 'x');
  assert.equal(isValidServerAddress(longest), true);
  for (const raw of [
    longest + 'x', '', ' ', '.', 'bad..example', '-box', 'box-.local', '_box', 'box_', 'x'.repeat(64) + '.example',
    Array(4).fill('x'.repeat(63)).join('.'), 'exa\u200bmple.com', 'bad\nhost', '\tbox', 'box\u202e.example',
    '127.1', '0x7f000001', '192.168.001.1', '192.168.0.256', '1.2.3.4.5', '1.2.3.4:65536',
    '[host]:12', '[::1]oops', '[::1]:80a', '[::1]:', '[2001:::1]', '::1%en0%eth0',
    'https://user:pass@box.example/path', 'user@host', 'box\\other', 'box%2eexample', 'box:',
    'bad host : 22', 'box : 2 2', 'box :\t22', 'box : 65536', '2001:db8:: 1', 'box/folder',
  ]) {
    assert.equal(isValidServerAddress(raw), false, raw);
    const parsed = parseDirectAddress(raw, '21118');
    assert.equal(parsed.errorField, 'host', raw);
    assert.equal(parsed.host, raw);
    assert.equal(parsed.port, '21118');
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

test('legacy direct history restores the actual address and keeps favorites through normalization', () => {
  const base = { mode: 'direct' as const, favorite: false, hostname: 'Office', platform: 'Linux' };
  const raw = [
    { ...base, key: 'current', host: '::1', port: '22', lastConnectedAt: 5 },
    { ...base, key: 'old', host: '[::1]:22', port: '21118', favorite: true, alias: 'Lab', lastConnectedAt: 4 },
    { ...base, key: 'number', host: 'Box', port: 1234, lastConnectedAt: 3 },
    { ...base, key: 'bad', host: 'Box:0', port: '21118', lastConnectedAt: 2 },
  ];
  const devices = normalizeSavedDevices(raw);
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

test('equivalent ID server spellings keep favorites, aliases and preferences when restoring history', () => {
  const item = { mode: 'id', peerId: '123456', serverKey: 'key' };
  const devices = normalizeSavedDevices([
    { ...item, key: 'first', idServer: 'id.example', hostname: 'latest' },
    { ...item, key: 'second', idServer: 'id.example.', favorite: true, alias: 'Office', prefs: { targetFps: 30 } },
    { ...item, key: 'third', idServer: 'id.example.', serverKey: 'other' },
  ]);
  assert.equal(devices.length, 2);
  assert.equal(devices[0].hostname, 'latest');
  assert.equal(devices[0].favorite, true);
  assert.equal(devices[0].alias, 'Office');
  assert.equal(devices[0].prefs?.targetFps, 30);
});

test('invalid remarks never overwrite the current label, while blank remarks clear it', () => {
  const devices = normalizeSavedDevices([{ key: 'old', mode: 'id', peerId: '123456', alias: 'Office' }]);
  const { key } = devices[0];
  for (const value of ['a'.repeat(65), '😀'.repeat(33), 'a\u0000', 'b\n', '\tc', 'd\u2028',
    'a\u202eb', 'a\u2067b', 'a\u200bb', '\u200d', '\ud800']) {
    assert.equal(isValidDeviceAlias(value), false);
    assert.equal(renameDeviceAlias(devices, key, value), devices);
  }
  assert.equal(isValidDeviceAlias({}), false);
  for (const value of ['  东京 办公室 👩‍💻  ', '😀'.repeat(32), 'a'.repeat(64), '  ', '']) {
    assert.equal(isValidDeviceAlias(value), true);
    assert.equal(renameDeviceAlias(devices, key, value)[0].alias, value.trim() || undefined);
  }
});

test('restoring saved devices keeps readable legacy labels and repairs malformed display fields', () => {
  const legacy = '工作站'.repeat(25);
  const [first, second] = normalizeSavedDevices([
    { key: 'old', mode: 'id', peerId: '123456', alias: legacy, hostname: 'PC\u202e1', platform: false },
    { key: 'old2', mode: 'direct', host: 'box', alias: {}, hostname: [], platform: 'Linux' },
  ]);
  assert.equal(first.alias, legacy);
  assert.equal(first.hostname, 'PC1');
  assert.equal(first.platform, '');
  assert.equal(second.alias, undefined);
  assert.equal(second.hostname, '');
  assert.equal(second.platform, 'Linux');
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

test('per-device display prefs normalize cleanly and survive reconnects and vault normalization', () => {
  let list = upsertRecentDevice([], {
    mode: 'id', peerId: '123 456 789', idServer: 'hbbs.example', hostname: 'Office 4K', platform: 'Mac OS',
  }, 1000);
  const key = list[0].key;
  list = updateDeviceDisplayPrefs(list, key, {
    qualityPreset: 'custom', customBitrate: 121, targetFps: 90, codec: 'vp9', trueColor: true, viewStyle: 'original', zoom: 1.567,
  });
  assert.deepEqual(list[0].prefs, {
    qualityPreset: 'custom', customBitrate: 122, targetFps: 60, codec: 'vp9', trueColor: true, viewStyle: 'original', zoom: 1.57,
  });
  assert.equal(updateDeviceDisplayPrefs(list, key, { zoom: 1.57 }), list);
  assert.equal(updateDeviceDisplayPrefs(list, 'missing', { targetFps: 30 }), list);

  list = upsertRecentDevice(list, {
    mode: 'id', peerId: '123456789', idServer: 'hbbs.example', hostname: 'Office 4K', platform: 'Mac OS',
  }, 2000);
  assert.deepEqual(list[0].prefs, {
    qualityPreset: 'custom', customBitrate: 122, targetFps: 60, codec: 'vp9', trueColor: true, viewStyle: 'original', zoom: 1.57,
  });

  const restored = normalizeSavedDevices([{ ...list[0], prefs: { viewStyle: 'bad', zoom: 99, targetFps: 5, codec: 'bogus', trueColor: 'yes' } }]);
  assert.deepEqual(restored[0].prefs, { zoom: 4, targetFps: 10 });
  assert.equal(normalizeDeviceDisplayPrefs({}), undefined);
  assert.equal(normalizeDeviceDisplayPrefs('invalid'), undefined);
});

test('per-device touchMode and custom viewStyle normalize, isolate across devices, and fall back to global defaults', () => {
  let list = upsertRecentDevice([], {
    mode: 'id', peerId: '111111111', idServer: 'hbbs.example', hostname: 'Device A', platform: 'Linux',
  }, 1000);
  list = upsertRecentDevice(list, {
    mode: 'id', peerId: '222222222', idServer: 'hbbs.example', hostname: 'Device B', platform: 'Windows',
  }, 2000);
  const keyB = list[0].key;
  const keyA = list[1].key;

  list = updateDeviceDisplayPrefs(list, keyA, { touchMode: false, viewStyle: 'custom', zoom: 0.67 });
  const deviceA = list.find(d => d.key === keyA)!;
  const deviceB = list.find(d => d.key === keyB)!;
  assert.deepEqual(deviceA.prefs, { touchMode: false, viewStyle: 'custom', zoom: 0.67 });
  assert.equal(deviceB.prefs, undefined);

  assert.equal(resolveEffectiveTouchMode(true, deviceA.prefs), false);
  assert.equal(resolveEffectiveTouchMode(false, deviceA.prefs), false);
  assert.equal(resolveEffectiveTouchMode(true, deviceB.prefs), true);
  assert.equal(resolveEffectiveTouchMode(false, deviceB.prefs), false);

  assert.deepEqual(normalizeDeviceDisplayPrefs({ touchMode: true, viewStyle: 'custom', zoom: 2.5 }), {
    touchMode: true, viewStyle: 'custom', zoom: 2.5,
  });
  assert.deepEqual(normalizeDeviceDisplayPrefs({ touchMode: 'false', viewStyle: 'custom' }), {
    viewStyle: 'custom',
  });
  assert.equal(normalizeDeviceDisplayPrefs({ touchMode: 1 }), undefined);

  // Survives reconnect upsert and vault normalization
  list = upsertRecentDevice(list, {
    mode: 'id', peerId: '111111111', idServer: 'hbbs.example', hostname: 'Device A', platform: 'Linux',
  }, 3000);
  const restored = normalizeSavedDevices(list);
  assert.deepEqual(restored.find(d => d.key === keyA)?.prefs, {
    touchMode: false, viewStyle: 'custom', zoom: 0.67,
  });
  assert.equal(restored.find(d => d.key === keyB)?.prefs, undefined);
});

test('normalizeSavedDevices isolates missing relayServer and forceRelay for devices with their own idServer', () => {
  const [custom, bare] = normalizeSavedDevices([
    { key: 'custom', mode: 'id', peerId: '123456', idServer: 'legacy.example' },
    { key: 'bare', mode: 'id', peerId: '654321' },
  ]);
  assert.equal(custom.serverKey, '');
  assert.equal(custom.relayServer, '');
  assert.equal(custom.forceRelay, false);
  assert.equal(bare.serverKey, undefined);
  assert.equal(bare.relayServer, undefined);
  assert.equal(bare.forceRelay, undefined);
});

test('upsertRecentDevice retains the newly connected non-favorite device when favorites fill maxItems', () => {
  let list: ReturnType<typeof upsertRecentDevice> = Array.from({ length: 20 }, (_, i) => ({
    key: `id:fav-${i}`,
    mode: 'id' as const,
    peerId: String(100000 + i),
    hostname: `Fav ${i}`,
    platform: 'Linux',
    favorite: true,
    lastConnectedAt: 1000 + i,
  }));
  list = upsertRecentDevice(list, {
    mode: 'id',
    peerId: '999999',
    hostname: 'New Device',
    platform: 'Windows',
  }, 5000);
  assert.equal(list.filter(d => d.favorite).length, 20);
  assert.ok(list.some(d => d.peerId === '999999'));
  assert.equal(list[0].peerId, '999999');
});
