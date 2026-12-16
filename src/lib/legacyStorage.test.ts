// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { passwordKeyFor, wssForServer } from './directWss/profiles';
import {
  detectLegacyStorage,
  persistUiPreferences,
  readLegacyData,
  readLegacyGatewayToken,
} from './legacyStorage';
import { PASSWORD_STORAGE_PREFIX } from './passwords';

const tokenKey = 'rd_web_gateway_token_v1';
const sessionKey = 'rd_web_session_credentials_v1';

function storageFixture(t: TestContext) {
  const local: Record<string, string> = {};
  const session: Record<string, string> = {};
  const storage = (values: Record<string, string>) => Object.defineProperties(values, {
    getItem: { value: (name: string) => values[name] ?? null },
    setItem: { value: (name: string, raw: string) => { values[name] = raw; } },
    removeItem: { value: (name: string) => { delete values[name]; } },
  });
  const db = { key: undefined as CryptoKey | undefined, blocked: false, opens: 0 };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: storage(local), sessionStorage: storage(session) },
  });
  // Supply the old key through a minimal IndexedDB transaction, keeping Web Crypto real.
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      open(name: string) {
        assert.equal(name, 'rd_web_keys');
        db.opens++;
        const open = {
          result: {
            close() {},
            transaction(store: string, mode: string) {
              assert.equal(store, 'keys');
              const tx = {
                objectStore: () => ({
                  get(key: string) {
                    assert.equal(key, 'tab-passwords');
                    assert.equal(mode, 'readonly');
                    return { result: db.key };
                  },
                  delete(key: string) {
                    assert.equal(key, 'tab-passwords');
                    assert.equal(mode, 'readwrite');
                    db.key = undefined;
                    return { result: undefined };
                  },
                }),
                oncomplete() {},
              };
              queueMicrotask(() => tx.oncomplete());
              return tx;
            },
          },
          onblocked() {},
          onsuccess() {},
        };
        queueMicrotask(() => db.blocked ? open.onblocked() : open.onsuccess());
        return open;
      },
    },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'indexedDB');
  });
  return { local, session, db };
}

const makeKey = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
async function encrypt(key: CryptoKey, value: unknown, context?: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = context === undefined ? undefined : new TextEncoder().encode(context);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key,
    new TextEncoder().encode(JSON.stringify(value)));
  return JSON.stringify({ iv: Buffer.from(iv).toString('base64'), data: Buffer.from(data).toString('base64') });
}

test('empty legacy defaults do not prompt an import or open IndexedDB', async t => {
  const { local, db } = storageFixture(t);
  local.rd_web_prefs = JSON.stringify({
    mode: 'id', host: '', port: '21118', peerId: '', idServer: '', relayServer: '', serverKey: '',
    forceRelay: false, directWssProfiles: { addresses: {} }, directIpEnabled: true, webRtcOptIn: false,
  });
  local.rd_web_devices = '[]';
  assert.deepEqual(detectLegacyStorage(), { hasData: false, hasGatewayToken: false, unavailable: false });
  await assert.rejects(readLegacyData(), { code: 'CHANGED' });
  assert.equal(db.opens, 0);
});

test('deferred migration preserves connection settings and merges recent UI choices at cleanup', async t => {
  const { local, db } = storageFixture(t);
  local.rd_web_prefs = JSON.stringify({
    host: 'box:22', port: '21118', idServer: 'id.example', serverKey: 'key', directWssUrl: 'wss.example/ws/id',
    peerId: '123456', directIpEnabled: true,
  });
  local.rd_web_devices = JSON.stringify([
    { mode: 'id', key: 'new', peerId: '123456', idServer: 'id.example', serverKey: 'key', hostname: 'Box' },
    { mode: 'id', key: 'id:123456', peerId: '123456', idServer: 'id.example', serverKey: 'key', alias: 'Lab', favorite: true },
    { mode: 'id', key: 'other', peerId: '123456', idServer: 'other.example', serverKey: 'key' },
  ]);
  local.rd_web_saved_passwords = JSON.stringify({ 'id:123456': 'unscoped' });
  local.rd_web_remember_password = '1';
  persistUiPreferences({ touchMode: true });
  assert.equal(detectLegacyStorage().hasData, true);
  const { profile, passwords, cleanup } = await readLegacyData();
  assert.equal(profile.host, 'box');
  assert.equal(profile.port, '22');
  assert.equal(profile.devices.length, 2);
  assert.equal(profile.devices[0].hostname, 'Box');
  assert.equal(profile.devices[0].alias, 'Lab');
  assert.equal(profile.devices[0].favorite, true);
  assert.equal(profile.devices[1].favorite, false);
  assert.equal(wssForServer(profile.directWssProfiles, profile), 'wss://wss.example');
  assert.equal(passwords['id:123456'], 'unscoped');
  assert.equal(passwords[passwordKeyFor(profile.devices[0], profile.directWssProfiles)], undefined);
  assert.equal(passwords[passwordKeyFor(profile.devices[1], profile.directWssProfiles)], undefined);
  persistUiPreferences({ touchMode: false });
  assert.equal(JSON.parse(local.rd_web_prefs).idServer, 'id.example');
  assert.ok(local.rd_web_devices && local.rd_web_saved_passwords);
  await cleanup();
  assert.deepEqual(Object.keys(local), ['rd_web_prefs']);
  assert.deepEqual(JSON.parse(local.rd_web_prefs), { directIpEnabled: true, touchMode: false });
  assert.equal(db.opens, 0);
});

test('encrypted passwords and an independently confirmed gateway login share the legacy key until both complete', async t => {
  const { local, session, db } = storageFixture(t);
  const key = db.key = await makeKey();
  const deviceKey = 'direct:box:21118';
  local[tokenKey] = await encrypt(key, 'old-token', tokenKey);
  local[PASSWORD_STORAGE_PREFIX + deviceKey] = await encrypt(key, 'newer', deviceKey);
  session[sessionKey] = await encrypt(key, { [deviceKey]: 'older', 'direct:other:22': 'other' });
  assert.deepEqual(detectLegacyStorage(), { hasData: true, hasGatewayToken: true, unavailable: false });
  assert.equal(db.opens, 0);
  const data = await readLegacyData();
  assert.deepEqual({ ...data.passwords }, { [deviceKey]: 'newer', 'direct:other:22': 'other' });
  assert.ok(local[tokenKey] && session[sessionKey]);
  await data.cleanup();
  assert.equal(session[sessionKey], undefined);
  assert.equal(local[PASSWORD_STORAGE_PREFIX + deviceKey], undefined);
  assert.equal(db.key, key);
  const login = await readLegacyGatewayToken();
  assert.equal(login.token, 'old-token');
  assert.ok(local[tokenKey]);
  await login.cleanup();
  assert.equal(local[tokenKey], undefined);
  assert.equal(db.key, undefined);
});

test('changed snapshots preserve new data and a token migrated first leaves pending passwords readable', async t => {
  const { local, db } = storageFixture(t);
  const key = db.key = await makeKey();
  const deviceKey = 'direct:box:21118';
  local[PASSWORD_STORAGE_PREFIX + deviceKey] = await encrypt(key, 'password', deviceKey);
  local[tokenKey] = await encrypt(key, 'first', tokenKey);
  local.rd_web_prefs = JSON.stringify({ idServer: 'one.example' });
  const data = await readLegacyData();
  const login = await readLegacyGatewayToken();
  local.rd_web_prefs = JSON.stringify({ idServer: 'two.example' });
  local[tokenKey] = await encrypt(key, 'second', tokenKey);
  await assert.rejects(data.cleanup(), { code: 'CHANGED' });
  await assert.rejects(login.cleanup(), { code: 'CHANGED' });
  assert.equal(JSON.parse(local.rd_web_prefs).idServer, 'two.example');
  await (await readLegacyGatewayToken()).cleanup();
  assert.equal(db.key, key);
  assert.equal((await readLegacyData()).passwords[deviceKey], 'password');
});

test('invalid records, unavailable keys and wrong credential bindings do not mutate storage', async t => {
  const { local, db } = storageFixture(t);
  local.rd_web_devices = '[{"mode":"id","key":"old"}]';
  await assert.rejects(readLegacyData(), { code: 'INVALID_DATA' });
  assert.equal(local.rd_web_devices, '[{"mode":"id","key":"old"}]');
  delete local.rd_web_devices;
  local.rd_web_prefs = '{';
  assert.throws(() => persistUiPreferences({ touchMode: true }), { code: 'INVALID_DATA' });
  assert.equal(local.rd_web_prefs, '{');
  delete local.rd_web_prefs;
  const name = PASSWORD_STORAGE_PREFIX + 'direct:box:22';
  const key = await makeKey();
  const raw = local[name] = await encrypt(key, 'secret', 'direct:other:22');
  await assert.rejects(readLegacyData(), { code: 'KEY_UNAVAILABLE' });
  db.key = key;
  db.blocked = true;
  await assert.rejects(readLegacyData(), { code: 'KEY_UNAVAILABLE' });
  db.blocked = false;
  await assert.rejects(readLegacyData(), { code: 'DECRYPT_FAILED' });
  assert.equal(local[name], raw);
  assert.equal(db.key, key);
});
