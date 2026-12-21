import assert from 'node:assert/strict';
import test from 'node:test';
import type { Dispatch, SetStateAction } from 'react';
import { normalizeAuthenticatedTarget, recordAuthenticatedDevice } from './deviceAuth';
import { deviceKeyFor, type SavedDevice } from './devices';
import { passwordKeyFor, serverIdentity, setServerWss } from './directWss/profiles';

function createEffects() {
  let devices: SavedDevice[] = [];
  const events: Array<[string, ...unknown[]]> = [];
  const setDevices: Dispatch<SetStateAction<SavedDevice[]>> = (next) => {
    devices = typeof next === 'function' ? next(devices) : next;
  };
  return {
    get devices() { return devices; },
    events,
    effects: {
      setDevices,
      setGatewayTokenRejected: (value: SetStateAction<boolean>) => { events.push(['tokenRejected', value]); },
      setGatewayAuthenticated: (value: SetStateAction<boolean>) => { events.push(['gatewayAuth', value]); },
      rememberDevicePassword: (key: string, password: string) => { events.push(['remember', key, password]); },
      clearSavedPassword: (key: string, rejectedPassword?: string) => {
        events.push(rejectedPassword === undefined ? ['clearPassword', key] : ['clearPassword', key, rejectedPassword]);
      },
      onPeerSaved: (key: string) => {
        events.push(['peerSaved', key, devices.some((d) => d.key === key)]);
      },
    },
  };
}

test('normalizeAuthenticatedTarget trims fields and defaults blank direct ports to 21118', () => {
  assert.deepEqual(
    normalizeAuthenticatedTarget({
      mode: 'direct',
      host: '  192.168.1.10  ',
      port: '   ',
      peerId: 'ignored',
      idServer: 'ignored',
    }),
    { mode: 'direct', host: '192.168.1.10', port: '21118' },
  );

  assert.deepEqual(
    normalizeAuthenticatedTarget({
      mode: 'direct',
      host: ' 10.0.0.2 ',
    }),
    { mode: 'direct', host: '10.0.0.2', port: '21118' },
  );

  assert.deepEqual(
    normalizeAuthenticatedTarget({
      mode: 'id',
      peerId: ' 123 456 789 ',
      idServer: ' id.example ',
      relayServer: ' relay.example ',
      serverKey: ' abc123 ',
      forceRelay: true,
      host: 'ignored',
      port: '9999',
    }),
    {
      mode: 'id',
      peerId: '123 456 789',
      idServer: 'id.example',
      relayServer: 'relay.example',
      serverKey: 'abc123',
      forceRelay: true,
    },
  );
});

test('recordAuthenticatedDevice upserts direct target with default port, updates gateway auth and saves password', () => {
  const f = createEffects();
  const result = recordAuthenticatedDevice(
    {
      target: { mode: 'direct', host: ' 192.168.1.25 ', port: '' },
      password: 'secret',
      remember: true,
      peer: { hostname: 'Workstation', platform: 'Linux' },
      now: 1000,
    },
    f.effects,
  );

  const expectedKey = deviceKeyFor({ mode: 'direct', host: '192.168.1.25', port: '21118' });
  assert.equal(result.deviceKey, expectedKey);
  assert.equal(result.passwordKey, expectedKey);
  assert.equal(f.devices.length, 1);
  assert.deepEqual(f.devices[0], {
    mode: 'direct',
    host: '192.168.1.25',
    port: '21118',
    peerId: undefined,
    hostname: 'Workstation',
    platform: 'Linux',
    key: expectedKey,
    alias: undefined,
    favorite: false,
    lastConnectedAt: 1000,
  });
  assert.deepEqual(f.events, [
    ['peerSaved', expectedKey, true],
    ['tokenRejected', false],
    ['gatewayAuth', true],
    ['remember', expectedKey, 'secret'],
  ]);
});

test('recordAuthenticatedDevice scopes id password key to directWssProfiles and skips gateway auth updates when directWssUrl is set', () => {
  const f = createEffects();
  const baseTarget = {
    mode: 'id' as const,
    peerId: ' 123 456 789 ',
    idServer: ' id.example ',
    relayServer: ' relay.example ',
    serverKey: ' key1 ',
    forceRelay: false,
  };
  const profiles = setServerWss({ addresses: {} }, { idServer: 'id.example', serverKey: 'key1' }, 'wss://proxy.example');
  const expectedDeviceKey = deviceKeyFor({ mode: 'id', peerId: '123456789', idServer: 'id.example', serverKey: 'key1' });
  const expectedPasswordKey = passwordKeyFor({ mode: 'id', peerId: '123456789', idServer: 'id.example', serverKey: 'key1' }, profiles);
  assert.notEqual(expectedPasswordKey, expectedDeviceKey);

  const result = recordAuthenticatedDevice(
    {
      target: baseTarget,
      directWssProfiles: profiles,
      directWssUrl: 'wss://proxy.example',
      password: 'pw',
      remember: true,
      peer: { hostname: '', platform: undefined },
      now: 2000,
    },
    f.effects,
  );

  assert.equal(result.deviceKey, expectedDeviceKey);
  assert.equal(result.passwordKey, expectedPasswordKey);
  assert.equal(f.devices[0].peerId, '123456789');
  assert.equal(f.devices[0].idServer, 'id.example');
  assert.equal(f.devices[0].relayServer, 'relay.example');
  assert.equal(f.devices[0].serverKey, 'key1');
  assert.equal(f.devices[0].hostname, '');
  assert.equal(f.devices[0].platform, '');
  assert.deepEqual(f.events, [
    ['peerSaved', expectedDeviceKey, true],
    ['remember', expectedPasswordKey, 'pw'],
  ]);
});

test('recordAuthenticatedDevice infers directWssUrl from profiles when omitted and honors explicit empty or blank values', () => {
  const target = { mode: 'id' as const, peerId: '123456789', idServer: 'id.example', serverKey: 'key1' };
  const profiles = setServerWss({ addresses: {} }, { idServer: 'id.example', serverKey: 'key1' }, 'wss://proxy.example');
  const wssPasswordKey = passwordKeyFor(target, profiles);

  const inferred = createEffects();
  recordAuthenticatedDevice(
    { target, directWssProfiles: profiles, password: 'pw', remember: true },
    inferred.effects,
  );
  assert.deepEqual(inferred.events, [['remember', wssPasswordKey, 'pw']]);

  const explicitGateway = createEffects();
  recordAuthenticatedDevice(
    { target, directWssProfiles: profiles, directWssUrl: '', password: 'pw', remember: true },
    explicitGateway.effects,
  );
  assert.deepEqual(explicitGateway.events, [
    ['tokenRejected', false],
    ['gatewayAuth', true],
    ['remember', wssPasswordKey, 'pw'],
  ]);

  const whitespaceUrl = createEffects();
  recordAuthenticatedDevice(
    { target, directWssUrl: '   ', password: 'pw', remember: true },
    whitespaceUrl.effects,
  );
  assert.deepEqual(whitespaceUrl.events, [
    ['tokenRejected', false],
    ['gatewayAuth', true],
    ['remember', deviceKeyFor(target), 'pw'],
  ]);
});

test('recordAuthenticatedDevice handles legacy gateway password scope, inline direct host:port, and peerless authenticated: false', () => {
  const idTarget = { mode: 'id' as const, peerId: '123 456 789', idServer: 'id.example', serverKey: 'k' };
  const legacyProfiles = { addresses: {}, legacyServer: serverIdentity({ idServer: 'id.example', serverKey: 'k' }) };
  const legacy = createEffects();
  const legacyResult = recordAuthenticatedDevice(
    { target: idTarget, directWssProfiles: legacyProfiles, password: 'pw', remember: true },
    legacy.effects,
  );
  assert.equal(legacyResult.deviceKey, deviceKeyFor(idTarget));
  assert.equal(legacyResult.passwordKey, `${deviceKeyFor(idTarget)}:gateway`);
  assert.deepEqual(legacy.events, [
    ['tokenRejected', false],
    ['gatewayAuth', true],
    ['remember', `${deviceKeyFor(idTarget)}:gateway`, 'pw'],
  ]);

  const direct = createEffects();
  const directResult = recordAuthenticatedDevice(
    {
      target: { mode: 'direct', host: '  [2001:db8::1]:21119  ', port: '' },
      peer: { hostname: 'IPv6 Box', platform: 'Linux' },
      authenticated: false,
      now: 5000,
    },
    direct.effects,
  );
  assert.equal(directResult.deviceKey, 'direct:2001:db8::1:21119');
  assert.equal(direct.devices[0].host, '2001:db8::1');
  assert.equal(direct.devices[0].port, '21119');

  const noop = createEffects();
  recordAuthenticatedDevice({ target: idTarget, authenticated: false, password: 'pw', remember: true }, noop.effects);
  assert.equal(noop.devices.length, 0);
  assert.deepEqual(noop.events, []);
});

test('recordAuthenticatedDevice handles gateway auth for empty directWssUrl and explicit remember true/false/undefined', () => {
  const target = { mode: 'id' as const, peerId: '999', idServer: 'id.example', serverKey: '' };
  const key = deviceKeyFor(target);

  const clearCase = createEffects();
  recordAuthenticatedDevice({ target, directWssUrl: '', password: 'old', remember: false }, clearCase.effects);
  assert.deepEqual(clearCase.events, [
    ['tokenRejected', false],
    ['gatewayAuth', true],
    ['clearPassword', key],
  ]);

  const keepCase = createEffects();
  recordAuthenticatedDevice({ target, directWssUrl: '', password: 'old', remember: undefined }, keepCase.effects);
  assert.deepEqual(keepCase.events, [
    ['tokenRejected', false],
    ['gatewayAuth', true],
  ]);

  const emptyPasswordCase = createEffects();
  recordAuthenticatedDevice({ target, directWssUrl: '', password: '', remember: true }, emptyPasswordCase.effects);
  assert.deepEqual(emptyPasswordCase.events, [
    ['tokenRejected', false],
    ['gatewayAuth', true],
  ]);
});

test('recordAuthenticatedDevice with authenticated: false only upserts peer history and calls onPeerSaved', () => {
  const f = createEffects();
  const target = { mode: 'direct' as const, host: '10.1.2.3', port: '21119' };
  const key = deviceKeyFor(target);
  recordAuthenticatedDevice(
    {
      target,
      peer: { hostname: 'Lab', platform: 'Windows' },
      password: 'ignored',
      remember: true,
      authenticated: false,
      now: 3000,
    },
    f.effects,
  );
  assert.equal(f.devices.length, 1);
  assert.equal(f.devices[0].hostname, 'Lab');
  assert.equal(f.devices[0].platform, 'Windows');
  assert.deepEqual(f.events, [['peerSaved', key, true]]);
});

test('recordAuthenticatedDevice honors explicit passwordKey override while keeping deviceKey for history', () => {
  const f = createEffects();
  const target = { mode: 'id' as const, peerId: '123456789', idServer: 'id.example', serverKey: '' };
  const result = recordAuthenticatedDevice(
    {
      target,
      passwordKey: 'id:123456789',
      password: 'pw',
      remember: true,
      peer: { hostname: 'Box', platform: 'macOS' },
      now: 4000,
    },
    f.effects,
  );
  assert.equal(result.deviceKey, deviceKeyFor(target));
  assert.equal(result.passwordKey, 'id:123456789');
  assert.deepEqual(f.events, [
    ['peerSaved', deviceKeyFor(target), true],
    ['tokenRejected', false],
    ['gatewayAuth', true],
    ['remember', 'id:123456789', 'pw'],
  ]);
});

test('recordAuthenticatedDevice preserves existing favorite, alias, and prefs via upsertRecentDevice', () => {
  const f = createEffects();
  const target = { mode: 'direct' as const, host: '10.0.0.5', port: '21118' };
  const key = deviceKeyFor(target);
  f.effects.setDevices([
    {
      mode: 'direct',
      host: '10.0.0.5',
      port: '21118',
      key,
      hostname: 'Old',
      platform: 'Linux',
      alias: 'Office PC',
      favorite: true,
      lastConnectedAt: 10,
      prefs: { viewStyle: 'original', zoom: 1.5 },
    },
  ]);

  recordAuthenticatedDevice(
    {
      target,
      peer: { hostname: 'New', platform: 'Windows' },
      authenticated: false,
      now: 20,
    },
    f.effects,
  );
  assert.equal(f.devices.length, 1);
  assert.equal(f.devices[0].hostname, 'New');
  assert.equal(f.devices[0].platform, 'Windows');
  assert.equal(f.devices[0].alias, 'Office PC');
  assert.equal(f.devices[0].favorite, true);
  assert.deepEqual(f.devices[0].prefs, { viewStyle: 'original', zoom: 1.5 });
  assert.equal(f.devices[0].lastConnectedAt, 20);
});
