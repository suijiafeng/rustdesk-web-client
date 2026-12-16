// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EMPTY_VAULT_PROFILE,
  VAULT_STORAGE_KEY,
  VaultError,
  VaultManager,
  type VaultProfileContent,
  type VaultStorageBackend,
} from './vault';

function memoryStorage(initial: Record<string, string> = {}): VaultStorageBackend & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: key => { data.delete(key); },
  };
}

const sampleProfile: VaultProfileContent = {
  mode: 'id',
  host: '192.168.50.10',
  port: '21118',
  peerId: '987654321',
  idServer: 'id.internal.corp:21116',
  relayServer: 'relay.internal.corp:21117',
  serverKey: 'SecretPubKey_ABC123XYZ==',
  forceRelay: true,
  directWssProfiles: {
    addresses: {
      '["id.internal.corp",21116,"SecretPubKey_ABC123XYZ=="]': 'https://wss.internal.corp',
    },
  },
  devices: [
    {
      key: 'id-v2:["id.internal.corp",21116,"SecretPubKey_ABC123XYZ==","987654321"]',
      mode: 'id',
      peerId: '987654321',
      idServer: 'id.internal.corp:21116',
      relayServer: 'relay.internal.corp:21117',
      serverKey: 'SecretPubKey_ABC123XYZ==',
      forceRelay: true,
      hostname: 'Finance-Workstation',
      alias: 'CEO Laptop',
      platform: 'Windows',
      favorite: true,
      lastConnectedAt: 1700000000000,
    },
  ],
};

test('VaultManager encrypts all sensitive fields opaquely and decrypts device passwords strictly on demand', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  assert.equal(vault.getStatus(), 'unconfigured');

  await assert.rejects(
    () => vault.setup('short', sampleProfile),
    (err: unknown) => err instanceof VaultError && err.code === 'WEAK_PASSWORD',
  );

  const deviceKey = sampleProfile.devices[0].key;
  const setup = await vault.setup('correct-horse-battery-staple', sampleProfile, {
    [deviceKey]: 'super-secret-remote-pass',
  });
  assert.equal(vault.getStatus(), 'unlocked');
  assert.equal(setup.passwordKeys.has(deviceKey), true);

  // Verify ZERO sensitive metadata or secret appears in plaintext in localStorage.
  const rawStored = storage.data.get(VAULT_STORAGE_KEY);
  assert.ok(rawStored);
  for (const sensitive of [
    'id.internal.corp',
    'relay.internal.corp',
    'SecretPubKey_ABC123XYZ==',
    '987654321',
    '192.168.50.10',
    'wss.internal.corp',
    'Finance-Workstation',
    'CEO Laptop',
    'super-secret-remote-pass',
    'correct-horse-battery-staple',
  ]) {
    assert.equal(rawStored.includes(sensitive), false, `Stored vault must not leak "${sensitive}"`);
  }

  // On-demand read returns the exact password.
  assert.equal(await vault.readPassword(deviceKey), 'super-secret-remote-pass');
  assert.equal(await vault.readPassword('id:missing'), '');

  // Locking wipes key material and prevents reads/writes.
  vault.lock();
  assert.equal(vault.getStatus(), 'locked');
  assert.equal(await vault.readPassword(deviceKey), '');

  // Wrong master password is rejected cleanly.
  await assert.rejects(
    () => vault.unlock('wrong-master-password'),
    (err: unknown) => err instanceof VaultError && err.code === 'INVALID_PASSWORD',
  );
  assert.equal(vault.getStatus(), 'locked');

  // Correct master password unlocks profile & key index, then on-demand decryption works.
  const unlocked = await vault.unlock('correct-horse-battery-staple');
  assert.equal(vault.getStatus(), 'unlocked');
  assert.equal(unlocked.profile.idServer, sampleProfile.idServer);
  assert.equal(unlocked.profile.serverKey, sampleProfile.serverKey);
  assert.equal(unlocked.profile.devices[0].alias, 'CEO Laptop');
  assert.equal(unlocked.passwordKeys.has(deviceKey), true);
  assert.equal(await vault.readPassword(deviceKey), 'super-secret-remote-pass');

  // Updating a password rotates its opaque secret ID and drops the previous ciphertext.
  const beforeIds = Object.keys(JSON.parse(storage.data.get(VAULT_STORAGE_KEY)!).secrets);
  await vault.writePassword(deviceKey, 'rotated-remote-pass', sampleProfile);
  const afterIds = Object.keys(JSON.parse(storage.data.get(VAULT_STORAGE_KEY)!).secrets);
  assert.equal(afterIds.length, 1);
  assert.notEqual(afterIds[0], beforeIds[0]);
  assert.equal(await vault.readPassword(deviceKey), 'rotated-remote-pass');

  // Changing master password re-encrypts profile and secrets under a fresh salt.
  const oldSalt = JSON.parse(storage.data.get(VAULT_STORAGE_KEY)!).kdf.salt;
  await vault.changeMasterPassword('correct-horse-battery-staple', 'new-master-passphrase-2026');
  const newSalt = JSON.parse(storage.data.get(VAULT_STORAGE_KEY)!).kdf.salt;
  assert.notEqual(newSalt, oldSalt);
  vault.lock();
  await assert.rejects(
    () => vault.unlock('correct-horse-battery-staple'),
    (err: unknown) => err instanceof VaultError && err.code === 'INVALID_PASSWORD',
  );
  await vault.unlock('new-master-passphrase-2026');
  assert.equal(await vault.readPassword(deviceKey), 'rotated-remote-pass');

  // Clearing passwords removes all secret ciphertexts while preserving profile.
  const cleared = await vault.clearPasswords(sampleProfile);
  assert.equal(cleared.size, 0);
  assert.deepEqual(Object.keys(JSON.parse(storage.data.get(VAULT_STORAGE_KEY)!).secrets), []);
  assert.equal(await vault.readPassword(deviceKey), '');

  // Destroying removes the vault completely.
  vault.destroy();
  assert.equal(vault.getStatus(), 'unconfigured');
  assert.equal(storage.data.has(VAULT_STORAGE_KEY), false);
});

test('clearing passwords fails on a blocked or ignored write and keeps the original credentials', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  const key = sampleProfile.devices[0].key;
  await vault.setup('screen-password', sampleProfile, { [key]: 'saved-password' });
  const original = storage.getItem(VAULT_STORAGE_KEY);
  const setItem = storage.setItem;
  for (const write of [() => {}, () => { throw new Error('Storage denied'); }]) {
    storage.setItem = write;
    await assert.rejects(vault.clearPasswords(sampleProfile), { code: 'STORAGE_UNAVAILABLE' });
    assert.equal(storage.getItem(VAULT_STORAGE_KEY), original);
    assert.ok(vault.getPasswordKeys().has(key));
    assert.equal(await vault.readPassword(key), 'saved-password');
  }
  storage.setItem = setItem;
  const pending = vault.clearPasswords(sampleProfile);
  vault.lock();
  await assert.rejects(pending, { code: 'LOCKED' });
  assert.equal(storage.getItem(VAULT_STORAGE_KEY), original);
  await vault.unlock('screen-password');
  await vault.clearPasswords(sampleProfile);
  vault.lock();
  const restored = await vault.unlock('screen-password');
  assert.equal(restored.passwordKeys.size, 0);
  assert.deepEqual(restored.profile.devices, sampleProfile.devices);
});

test('a failed reset keeps the encrypted data locked and reports the storage error', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  await vault.setup('screen-password', sampleProfile);
  vault.lock();
  const record = storage.getItem(VAULT_STORAGE_KEY);
  for (const remove of [() => {}, () => { throw new Error('Storage denied'); }]) {
    storage.removeItem = remove;
    assert.throws(() => vault.destroy(), (error: unknown) =>
      error instanceof VaultError && error.code === 'STORAGE_UNAVAILABLE');
    assert.equal(vault.getStatus(), 'locked');
    assert.equal(storage.getItem(VAULT_STORAGE_KEY), record);
  }
  const { profile } = await vault.unlock('screen-password');
  assert.equal(profile.idServer, sampleProfile.idServer);
  assert.deepEqual(profile.devices, sampleProfile.devices);
});

test('VaultManager detects cross-tab re-keying or removal via syncExternalChange', async () => {
  const storage = memoryStorage();
  const tabA = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  const tabB = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  await tabA.setup('master-password-one', EMPTY_VAULT_PROFILE);
  await tabB.unlock('master-password-one');
  assert.equal(tabA.getStatus(), 'unlocked');
  assert.equal(tabB.getStatus(), 'unlocked');

  // Tab A rotates master password -> Tab B must lock on sync.
  await tabA.changeMasterPassword('master-password-one', 'master-password-two');
  assert.equal(tabB.syncExternalChange(), 'locked');
  assert.equal(tabB.getStatus(), 'locked');

  // Tab A destroys vault -> Tab B becomes unconfigured.
  tabA.destroy();
  assert.equal(tabB.syncExternalChange(), 'unconfigured');
});

test('setup cannot replace a vault, including one created while deriving a key', async () => {
  const storage = memoryStorage();
  const options = { storage, iterations: 1000, minIterations: 1000 };
  const first = new VaultManager(options);
  const second = new VaultManager(options);
  const started = await Promise.allSettled([
    first.setup('first-password', sampleProfile),
    second.setup('second-password', EMPTY_VAULT_PROFILE),
  ]);
  assert.equal(started.filter(r => r.status === 'fulfilled').length, 1);
  const winner = started[0].status === 'fulfilled' ? 'first-password' : 'second-password';
  const saved = storage.getItem(VAULT_STORAGE_KEY);
  await assert.rejects(second.setup('other-password', EMPTY_VAULT_PROFILE), { code: 'CHANGED' });
  assert.equal(storage.getItem(VAULT_STORAGE_KEY), saved);
  await new VaultManager(options).unlock(winner);
});

test('import keeps current settings and secrets, adding only missing devices and passwords', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  const current = { ...EMPTY_VAULT_PROFILE, idServer: 'current.example', serverKey: 'new-key', peerId: '888888888' };
  await vault.setup('current-password', current, { first: 'current' });
  const firstSecret = Object.entries(JSON.parse(storage.getItem(VAULT_STORAGE_KEY)!).secrets)[0];
  await vault.importLegacy(sampleProfile, { first: 'outdated', second: 'imported' });
  assert.deepEqual(Object.entries(JSON.parse(storage.getItem(VAULT_STORAGE_KEY)!).secrets)[0], firstSecret);
  vault.lock();
  await assert.rejects(vault.importLegacy(sampleProfile, {}), { code: 'LOCKED' });
  const { profile } = await vault.unlock('current-password');
  assert.equal(profile.idServer, current.idServer);
  assert.equal(profile.serverKey, current.serverKey);
  assert.equal(profile.peerId, current.peerId);
  assert.equal(profile.devices[0].alias, sampleProfile.devices[0].alias);
  assert.equal(await vault.readPassword('first'), 'current');
  assert.equal(await vault.readPassword('second'), 'imported');
  await vault.importLegacy(sampleProfile, { second: 'stale' });
  assert.equal(vault.getUnlockedProfile()?.devices.length, 1);
  assert.equal(await vault.readPassword('second'), 'imported');
});

test('failed import preserves the previous vault on quota errors and catches failed read-back', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  await vault.setup('original-password', EMPTY_VAULT_PROFILE, { first: 'current' });
  const original = storage.getItem(VAULT_STORAGE_KEY);
  storage.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
  await assert.rejects(vault.importLegacy(sampleProfile, { second: 'new' }), { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(storage.getItem(VAULT_STORAGE_KEY), original);
  storage.setItem = () => {};
  await assert.rejects(vault.importLegacy(sampleProfile, { second: 'new' }), { code: 'CHANGED' });
  assert.equal(storage.getItem(VAULT_STORAGE_KEY), original);
  assert.equal(await vault.readPassword('first'), 'current');
  assert.equal(await vault.readPassword('second'), '');
});

test('an already unlocked tab cannot overwrite an import with its old password index', async () => {
  const storage = memoryStorage();
  const options = { storage, iterations: 1000, minIterations: 1000 };
  const owner = new VaultManager(options);
  const stale = new VaultManager(options);
  await owner.setup('master-password', EMPTY_VAULT_PROFILE);
  await stale.unlock('master-password');
  await owner.importLegacy(sampleProfile, { first: 'imported' });
  await assert.rejects(stale.saveProfile(EMPTY_VAULT_PROFILE), { code: 'CHANGED' });
  assert.equal(stale.getStatus(), 'locked');
  assert.equal(await owner.readPassword('first'), 'imported');
  assert.equal((await stale.unlock('master-password')).profile.devices[0].alias, sampleProfile.devices[0].alias);
});

test('import repairs missing entries but preserves the source when existing ciphertext is corrupt', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  await vault.setup('master-password', sampleProfile, { first: 'damaged' });
  vault.lock();
  const envelope = JSON.parse(storage.getItem(VAULT_STORAGE_KEY)!);
  const first = Object.keys(envelope.secrets)[0];
  envelope.secrets[first].ct = 'not-authentic';
  storage.setItem(VAULT_STORAGE_KEY, JSON.stringify(envelope));
  await vault.unlock('master-password');
  await assert.rejects(vault.importLegacy(sampleProfile, { first: 'recovered' }), { code: 'CORRUPT' });
  vault.lock();
  delete envelope.secrets[first];
  storage.setItem(VAULT_STORAGE_KEY, JSON.stringify(envelope));
  await vault.unlock('master-password');
  await vault.importLegacy(sampleProfile, { first: 'recovered' });
  assert.equal(await vault.readPassword('first'), 'recovered');
});
