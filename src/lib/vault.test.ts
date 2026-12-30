// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import assert from 'node:assert/strict';
import test from 'node:test';
import { passwordKeyFor } from './directWss/profiles';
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

// Resume at the next async boundary after the queued task has read its snapshot and started Web Crypto.
function afterNextRead(storage: VaultStorageBackend): Promise<void> {
  return new Promise(resolve => {
    const read = storage.getItem;
    storage.getItem = key => {
      storage.getItem = read;
      resolve();
      return read.call(storage, key);
    };
  });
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

test('old ID password indexes survive equivalent addresses, rotation and route-specific deletion', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  const target = { mode: 'id' as const, idServer: '[2001:db8::1]:21126', serverKey: 'key', peerId: '123456' };
  const oldKey = 'id-v2:["2001:0db8::1",21126,"key","123456"]';
  const legacyServer = '["2001:0db8::1",21126,"key"]';
  const proxy = 'wss://[2001:db8::2]:8443/branch';
  const profiles = { addresses: { [legacyServer]: proxy }, legacyServer };
  const profile = { ...EMPTY_VAULT_PROFILE, directWssProfiles: profiles };
  const key = passwordKeyFor(target, profiles);
  const gateway = passwordKeyFor(target, { addresses: {}, legacyServer });
  const otherProxy = passwordKeyFor(target, { addresses: { [legacyServer]: 'wss://other.test' } });
  await vault.setup('master-password', profile, {
    [oldKey + ':wss:' + proxy]: 'first',
    [oldKey + ':wss:wss://other.test']: 'second',
    [oldKey + ':gateway']: 'gateway',
    [oldKey]: 'unassigned',
    'id:123456': 'legacy',
  });
  vault.lock();
  const unlocked = await vault.unlock('master-password');
  assert.ok(unlocked.passwordKeys.has(key));
  assert.equal(await vault.readPassword(key), 'first');
  assert.equal(await vault.readPassword(gateway), 'gateway');
  assert.equal(await vault.readPassword(otherProxy), 'second');
  for (const fields of [{ serverKey: 'other' }, { idServer: '2001:db8::1' }, { peerId: '654321' }]) {
    assert.equal(await vault.readPassword(passwordKeyFor({ ...target, ...fields }, profiles)), '');
  }
  await vault.changeMasterPassword('master-password', 'new-password');
  assert.equal(await vault.readPassword(key), 'first');
  await vault.deletePassword(key, profile, 'wrong');
  assert.equal(await vault.readPassword(key), 'first');
  await vault.deletePassword(key, profile, 'first');
  vault.lock();
  await vault.unlock('new-password');
  assert.equal(await vault.readPassword(key), '');
  assert.equal(await vault.readPassword(gateway), 'gateway');
  assert.equal(await vault.readPassword(otherProxy), 'second');
  assert.equal(await vault.readPassword(oldKey), 'unassigned');
});

test('conflicting old password aliases are never guessed or revived after an explicit replacement', async () => {
  const vault = new VaultManager({ storage: memoryStorage(), iterations: 1000, minIterations: 1000 });
  const key = 'id-v2:["id.example",21116,"key","123456"]:wss:wss://proxy.test';
  const alias = key.replace('id.example', 'id.example.');
  const profile = EMPTY_VAULT_PROFILE;
  await vault.setup('master-password', profile, { [key]: 'first', [alias]: 'second' });
  vault.lock();
  const unlocked = await vault.unlock('master-password');
  assert.equal(unlocked.passwordKeys.has(key), false);
  assert.equal(vault.storedPasswordCount, 1);
  assert.deepEqual([...vault.getPasswordKeys('cleanup')], [key]);
  assert.equal(await vault.readPassword(key), '');
  assert.equal(await vault.readPassword(alias), '');
  assert.equal(await vault.deletePassword(key, profile, 'first'), null);
  await vault.writePassword(key, 'new', profile);
  vault.lock();
  await vault.unlock('master-password');
  assert.equal(await vault.readPassword(alias), 'new');
  await vault.deletePassword(key, profile);
  assert.equal(await vault.readPassword(alias), '');
  assert.equal(vault.getPasswordKeys().size, 0);
  assert.equal(vault.storedPasswordCount, 0);
});

test('removing a device and clearing the vault both include ambiguous route credentials', async () => {
  const vault = new VaultManager({ storage: memoryStorage(), iterations: 1000, minIterations: 1000 });
  const key = 'id-v2:["id.example",21116,"key","123456"]';
  const alias = key.replace('id.example', 'id.example.');
  const profile = EMPTY_VAULT_PROFILE;
  const credentials = {
    [key + ':gateway']: 'first', [alias + ':gateway']: 'second',
    [key + ':wss:wss://proxy.test']: 'third', [alias + ':wss:wss://proxy.test']: 'fourth',
  };
  await vault.setup('master-password', profile, credentials);
  assert.equal(vault.getPasswordKeys().size, 0);
  assert.equal(vault.storedPasswordCount, 2);
  for (const stored of vault.getPasswordKeys('cleanup')) await vault.deletePassword(stored, profile);
  vault.lock();
  await vault.unlock('master-password');
  assert.equal(vault.storedPasswordCount, 0);
  await vault.importLegacy(profile, credentials);
  await vault.clearPasswords(profile);
  vault.lock();
  await vault.unlock('master-password');
  assert.equal(vault.storedPasswordCount, 0);
});

test('screen lock checks new passwords without trimming, truncating or changing stored credentials on failure', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  const invalid = [' '.repeat(8), '\u3000'.repeat(8), 'abc\ndefgh', 'abcdefgh\0', 'abcdefgh\ud800', 'a'.repeat(1025)];
  for (const password of invalid) {
    await assert.rejects(vault.setup(password, sampleProfile), { code: 'PASSWORD_FORMAT' });
    assert.equal(storage.getItem(VAULT_STORAGE_KEY), null);
  }

  const original = ' 123456 ';
  await vault.setup(original, sampleProfile, { first: 'remembered' });
  const saved = storage.getItem(VAULT_STORAGE_KEY);
  for (const password of invalid) {
    await assert.rejects(vault.changeMasterPassword(original, password), { code: 'PASSWORD_FORMAT' });
    assert.equal(storage.getItem(VAULT_STORAGE_KEY), saved);
  }
  const next = ' ' + 'a'.repeat(1022) + ' ';
  await vault.changeMasterPassword(original, next);
  vault.lock();
  await assert.rejects(vault.unlock(next.trim()), { code: 'INVALID_PASSWORD' });
  await vault.unlock(next);
  assert.equal(await vault.readPassword('first'), 'remembered');
});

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
  assert.ok(cleared);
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

test('locking invalidates an in-flight encryption and all queued writes before the next unlock', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  await vault.setup('master-password', sampleProfile, { first: 'original' });
  const original = storage.getItem(VAULT_STORAGE_KEY);
  const started = afterNextRead(storage);
  const pending = [
    vault.writePassword('first', 'stale', EMPTY_VAULT_PROFILE),
    vault.deletePassword('first', EMPTY_VAULT_PROFILE),
    vault.saveProfile(EMPTY_VAULT_PROFILE),
    vault.importLegacy(EMPTY_VAULT_PROFILE, { second: 'stale' }),
    vault.changeMasterPassword('master-password', 'stale-password'),
  ];
  await started;
  vault.lock();
  const unlocked = vault.unlock('master-password');
  await Promise.all(pending.map(job => assert.rejects(job, { name: 'VaultError', code: 'LOCKED' })));
  assert.equal((await unlocked).profile.peerId, sampleProfile.peerId);
  assert.equal(storage.getItem(VAULT_STORAGE_KEY), original);
  assert.equal(await vault.readPassword('first'), 'original');
  assert.equal(await vault.readPassword('second'), '');
});

test('blocked reads report a storage failure while status probes and actual removal remain distinct', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  await vault.setup('master-password', sampleProfile, { first: 'saved' });
  const read = storage.getItem;
  storage.getItem = () => { throw new Error('Storage denied'); };
  await assert.rejects(vault.readPassword('first'), { code: 'STORAGE_UNAVAILABLE' });
  await assert.rejects(vault.clearPasswords(sampleProfile), { code: 'STORAGE_UNAVAILABLE' });
  assert.equal(vault.getStatus(), 'unconfigured');
  assert.equal(vault.syncExternalChange(), 'unconfigured');
  await assert.rejects(vault.unlock('master-password'), { code: 'STORAGE_UNAVAILABLE' });
  await assert.rejects(vault.setup('other-password', sampleProfile), { code: 'STORAGE_UNAVAILABLE' });
  storage.getItem = read;
  await vault.unlock('master-password');
  assert.equal(await vault.readPassword('first'), 'saved');
  storage.removeItem(VAULT_STORAGE_KEY);
  await assert.rejects(vault.clearPasswords(sampleProfile), { code: 'CHANGED' });
  assert.equal(vault.getUnlockedProfile(), null);
});

test('an empty encrypted record locks the page and requires explicit reset', async () => {
  const storage = memoryStorage({ [VAULT_STORAGE_KEY]: '' });
  const vault = new VaultManager({ storage });
  assert.equal(vault.getStatus(), 'locked');
  assert.equal(vault.syncExternalChange(), 'locked');
  await assert.rejects(vault.unlock('master-password'), { code: 'CORRUPT' });
  assert.equal(storage.getItem(VAULT_STORAGE_KEY), '');
});

test('a different vault appearing during read-back locks the stale session and preserves the replacement', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  await vault.setup('master-password', EMPTY_VAULT_PROFILE);
  const replacement = storage.getItem(VAULT_STORAGE_KEY)!;
  await vault.writePassword('first', 'saved', sampleProfile);
  const generation = vault.getLockGeneration();
  storage.setItem = key => { storage.data.set(key, replacement); };
  await assert.rejects(vault.clearPasswords(sampleProfile), { code: 'CHANGED' });
  assert.notEqual(vault.getLockGeneration(), generation);
  assert.equal(vault.getStatus(), 'locked');
  assert.equal(vault.getUnlockedProfile(), null);
  assert.equal(vault.getPasswordKeys().size, 0);
  assert.equal(storage.getItem(VAULT_STORAGE_KEY), replacement);
});

test('reset cancels setup and locking cancels unlock, but checking status cancels neither', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  const creating = afterNextRead(storage);
  const cancelledSetup = vault.setup('master-password', sampleProfile);
  await creating;
  vault.destroy();
  await assert.rejects(cancelledSetup, { code: 'LOCKED' });
  assert.equal(storage.getItem(VAULT_STORAGE_KEY), null);
  assert.equal(vault.getUnlockedProfile(), null);

  const setup = vault.setup('master-password', sampleProfile);
  assert.equal(vault.getStatus(), 'unconfigured');
  await setup;
  vault.lock();
  const unlocking = afterNextRead(storage);
  const cancelledUnlock = vault.unlock('master-password');
  await unlocking;
  vault.lock();
  await assert.rejects(cancelledUnlock, { code: 'LOCKED' });
  assert.equal(vault.getStatus(), 'locked');
  assert.equal(vault.getUnlockedProfile(), null);
  const unlock = vault.unlock('master-password');
  assert.equal(vault.syncExternalChange(), 'locked');
  assert.equal((await unlock).profile.peerId, sampleProfile.peerId);
});

async function pendingImport() {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  await vault.setup('master-password', sampleProfile, { first: 'original' });
  let written!: () => void;
  const ready = new Promise<void>(resolve => { written = resolve; });
  const write = storage.setItem;
  storage.setItem = (key, value) => {
    write(key, value);
    written();
  };
  const result = vault.importLegacy(sampleProfile, { second: 'imported' });
  await ready;
  return { storage, vault, result };
}

test('same-tab sync and queued reads do not lock or expose a partially verified import', async () => {
  const { vault, result } = await pendingImport();
  assert.equal(vault.syncExternalChange(), 'unlocked');
  assert.equal(vault.getPasswordKeys().has('second'), false);
  const read = vault.readPassword('second');
  await result;
  assert.equal(await read, 'imported');
  assert.equal(await vault.readPassword('first'), 'original');
  assert.equal(vault.syncExternalChange(), 'unlocked');
});

test('external replacement during import locks immediately and preserves the other tab’s data', async () => {
  const { storage, vault, result } = await pendingImport();
  const read = vault.readPassword('first');
  storage.setItem(VAULT_STORAGE_KEY, 'external replacement');
  assert.equal(vault.syncExternalChange(), 'locked');
  await assert.rejects(result, { code: 'LOCKED' });
  assert.equal(await read, '');
  assert.equal(storage.getItem(VAULT_STORAGE_KEY), 'external replacement');
});

test('destroy during import verification never restores the previous encrypted vault', async () => {
  const { storage, vault, result } = await pendingImport();
  vault.destroy();
  await assert.rejects(result, { code: 'LOCKED' });
  assert.equal(storage.getItem(VAULT_STORAGE_KEY), null);
  assert.equal(vault.getStatus(), 'unconfigured');
});

test('rejected passwords are compared and removed atomically and only committed changes update the profile', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  await vault.setup('master-password', EMPTY_VAULT_PROFILE, { first: 'old', second: 'saved' });
  const [, skipped] = await Promise.all([
    vault.writePassword('first', 'new', sampleProfile),
    vault.deletePassword('first', EMPTY_VAULT_PROFILE, 'old'),
  ]);
  assert.equal(skipped, null);
  assert.equal(await vault.deletePassword('missing', EMPTY_VAULT_PROFILE), null);
  assert.equal(await vault.readPassword('first'), 'new');
  assert.deepEqual(vault.getUnlockedProfile(), sampleProfile);
  const updated = { ...sampleProfile, peerId: '123456789' };
  const keys = await vault.deletePassword('first', updated, 'new');
  assert.ok(keys);
  assert.deepEqual([...keys], ['second']);
  assert.equal(await vault.readPassword('first'), '');
  assert.deepEqual(vault.getUnlockedProfile(), updated);
  await Promise.all([
    vault.deletePassword('second', updated, 'saved'),
    vault.writePassword('second', 'replacement', sampleProfile),
  ]);
  assert.equal(await vault.readPassword('second'), 'replacement');
  await vault.clearPasswords(EMPTY_VAULT_PROFILE);
  assert.deepEqual(vault.getUnlockedProfile(), EMPTY_VAULT_PROFILE);
});

test('password reads see preceding writes and never overtake a queued deletion', async () => {
  const vault = new VaultManager({ storage: memoryStorage(), iterations: 1000, minIterations: 1000 });
  await vault.setup('master-password', sampleProfile);
  const [, saved, , removed] = await Promise.all([
    vault.writePassword('first', 'new', sampleProfile),
    vault.readPassword('first'),
    vault.deletePassword('first', sampleProfile),
    vault.readPassword('first'),
  ]);
  assert.equal(saved, 'new');
  assert.equal(removed, '');
  assert.equal(await vault.readPassword('constructor'), '');
});

test('password rotation preserves queued writes and reports locked or corrupt credentials without overwriting them', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  await vault.setup('master-password', EMPTY_VAULT_PROFILE);
  await Promise.all([
    vault.changeMasterPassword('master-password', 'new-password'),
    vault.writePassword('first', 'saved', sampleProfile),
  ]);
  vault.lock();
  await assert.rejects(vault.changeMasterPassword('new-password', 'third-password'), { code: 'LOCKED' });
  await vault.unlock('new-password');
  assert.equal(await vault.readPassword('first'), 'saved');
  vault.lock();

  const envelope = JSON.parse(storage.getItem(VAULT_STORAGE_KEY)!);
  const id = Object.keys(envelope.secrets)[0];
  const ciphertext = envelope.secrets[id].ct;
  envelope.secrets[id].ct = (ciphertext[0] === 'A' ? 'B' : 'A') + ciphertext.slice(1);
  const damaged = JSON.stringify(envelope);
  storage.setItem(VAULT_STORAGE_KEY, damaged);
  await vault.unlock('new-password');
  await assert.rejects(vault.changeMasterPassword('new-password', 'third-password'), { name: 'VaultError', code: 'CORRUPT' });
  await assert.rejects(vault.readPassword('first'), { code: 'CORRUPT' });
  assert.equal(storage.getItem(VAULT_STORAGE_KEY), damaged);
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

test('importLegacy skips non-canonical WSS profile and password aliases that match existing vault entries', async () => {
  const storage = memoryStorage();
  const vault = new VaultManager({ storage, iterations: 1000, minIterations: 1000 });
  const canonicalProfileKey = JSON.stringify(['id.example', 21116, 'key']);
  const aliasProfileKey = JSON.stringify(['id.example.', 21116, 'key']);
  const canonicalPasswordKey = 'id-v2:' + JSON.stringify(['id.example', 21116, 'key', '123456']);
  const aliasPasswordKey = 'id-v2:' + JSON.stringify(['id.example.', 21116, 'key', '123456']);

  await vault.setup('master-password', {
    ...EMPTY_VAULT_PROFILE,
    directWssProfiles: { addresses: { [canonicalProfileKey]: 'wss://new.example' } },
  }, { [canonicalPasswordKey]: 'current-secret' });

  await vault.importLegacy({
    ...EMPTY_VAULT_PROFILE,
    directWssProfiles: { addresses: { [aliasProfileKey]: 'wss://old.example', '["other.example",21116,""]': 'wss://other.example' } },
  }, { [aliasPasswordKey]: 'old-secret', 'id-v2:["other.example",21116,"","999"]': 'other-secret' });

  const profile = vault.getUnlockedProfile()!;
  assert.deepEqual(profile.directWssProfiles.addresses, {
    [canonicalProfileKey]: 'wss://new.example',
    '["other.example",21116,""]': 'wss://other.example',
  });
  assert.equal(await vault.readPassword(canonicalPasswordKey), 'current-secret');
  assert.equal(await vault.readPassword('id-v2:["other.example",21116,"","999"]'), 'other-secret');
  assert.deepEqual([...vault.getPasswordKeys('login')].sort(), [canonicalPasswordKey, 'id-v2:["other.example",21116,"","999"]'].sort());
});
