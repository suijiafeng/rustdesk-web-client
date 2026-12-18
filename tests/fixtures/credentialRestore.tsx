import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useState } from 'react';
import { LegacySettings } from '../../src/components/settings/LegacySettings';
import { useSavedDevices } from '../../src/hooks/useSavedDevices';
import { readLegacyData } from '../../src/lib/legacyStorage';
import { PASSWORD_STORAGE_PREFIX } from '../../src/lib/passwords';
import {
  EMPTY_VAULT_PROFILE,
  VAULT_STORAGE_KEY,
  VaultError,
  VaultManager,
} from '../../src/lib/vault';

const result = { status: 'running', checks: 0, violations: [] as string[], error: '' };
Object.assign(window, { credentialRestoreResult: result });
document.addEventListener('securitypolicyviolation', event => result.violations.push(event.violatedDirective));
const check = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
  result.checks++;
};
const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Vault fixture timed out');
};

const sessionKey = 'rd_web_session_credentials_v1';
const createVault = () => new VaultManager({ iterations: 1000, minIterations: 1000 });

async function migrateOtherTab() {
  const vault = createVault();
  await vault.unlock('migration-password');
  const source = await readLegacyData();
  await vault.importLegacy(source.profile, source.passwords);
  await source.cleanup();
}

async function run() {
  localStorage.clear();
  sessionStorage.clear();

  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const encoder = new TextEncoder();
  const encryptLegacy = async (value: unknown, context?: string) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({
      name: 'AES-GCM', iv, ...(context ? { additionalData: encoder.encode(context) } : {}),
    }, key, encoder.encode(JSON.stringify(value)));
    const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    return JSON.stringify({ iv: base64(iv), data: base64(new Uint8Array(data)) });
  };
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('rd_web_keys', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  const legacyKey = (write = false) => new Promise<unknown>((resolve, reject) => {
    const tx = db.transaction('keys', write ? 'readwrite' : 'readonly');
    const store = tx.objectStore('keys');
    const request = write ? store.put(key, 'tab-passwords') : store.get('tab-passwords');
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
  await legacyKey(true);
  const tokenKey = 'rd_web_gateway_token_v1';
  const deviceKey = 'direct:box:21118';
  const legacyPasswordKey = PASSWORD_STORAGE_PREFIX + deviceKey;
  const token = await encryptLegacy('fixture-gateway-credential', tokenKey);
  localStorage.setItem(tokenKey, token);
  localStorage.setItem(legacyPasswordKey, 'corrupted');
  localStorage.setItem('rd_web_saved_passwords', JSON.stringify({ 'id:legacy': 'plain' }));
  localStorage.setItem('rd_web_remember_password', '1');
  localStorage.setItem('rd_web_devices', JSON.stringify([{
    key: deviceKey, mode: 'direct', host: 'box', alias: 'Dev box', favorite: true,
  }]));
  localStorage.setItem('rd_web_prefs', JSON.stringify({
    directIpEnabled: true, webRtcOptIn: false, touchMode: true,
    idServer: 'secret.example.com', serverKey: 'pub-leak', peerId: '111222333',
  }));
  sessionStorage.setItem(sessionKey, await encryptLegacy({ 'direct:old:22': 'session-pass' }));

  const vault = createVault();
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  let saved: ReturnType<typeof useSavedDevices> | undefined;
  let profile = { ...EMPTY_VAULT_PROFILE };
  function Fixture() {
    const [busy, setBusy] = useState(false);
    saved = useSavedDevices({
      vault,
      getSensitiveProfile: () => profile,
      applySensitiveProfile: next => { profile = { ...profile, ...next }; },
      clearSensitiveProfile: () => { profile = { ...EMPTY_VAULT_PROFILE }; },
    });
    return <LegacySettings locale="en" section="network" migration={saved.migration}
      authRequired gatewayAuthenticated={saved.gatewayAuthenticated} persistentSessionDays={30}
      vaultStatus={saved.vaultStatus} busy={busy} setBusy={setBusy} onOpenVaultModal={() => {}} />;
  }
  flushSync(() => root.render(<Fixture />));
  const otherTab = window.open('?other-tab') as (Window & { migrateOtherTab?: typeof migrateOtherTab }) | null;
  try {
    if (!otherTab) throw new Error('Unable to open second migration tab');
    await waitFor(() => Boolean(otherTab.migrateOtherTab));
    const otherSession = await encryptLegacy({ 'direct:other:22': 'other-session-pass', [deviceKey]: 'older' });
    otherTab.sessionStorage.setItem(sessionKey, otherSession);
    check(saved!.migration.hasData && saved!.migration.hasGatewayToken, 'Startup detects pending data and token');
    flushSync(() => saved!.migration.dismissNotice());
    check(localStorage.getItem(legacyPasswordKey) === 'corrupted' && Boolean(await legacyKey()),
      'Deferring migration must not clear old credentials');
    let failed = false;
    try { await saved!.migration.migrateData('migration-password'); } catch { failed = true; }
    check(failed && !vault.hasVault(), 'Broken credentials abort migration before creating a vault');
    check(Boolean(localStorage.getItem('rd_web_devices')) && Boolean(sessionStorage.getItem(sessionKey)),
      'Failed migration preserves all old device and session records');
    localStorage.setItem(legacyPasswordKey, await encryptLegacy('device-pass', deviceKey));
    await saved!.migration.migrateData('migration-password');
    await waitFor(() => saved!.vaultStatus === 'unlocked' && !saved!.migration.hasData);
    check(profile.idServer === 'secret.example.com' && profile.peerId === '111222333', 'Migrated profile is applied');
    check(saved!.devices[0].favorite && saved!.devices[0].alias === 'Dev box', 'Favorite and alias are retained');
    check(await saved!.resolveDevicePassword(deviceKey) === 'device-pass', 'Legacy password is readable in the new vault');
    check(await saved!.resolveDevicePassword('direct:old:22') === 'session-pass', 'Old session is imported');
    check(await saved!.resolveDevicePassword('id:legacy') === 'plain', 'Legacy password stays bound to its original key');
    check(!localStorage.getItem(legacyPasswordKey) && !localStorage.getItem('rd_web_saved_passwords') &&
      !localStorage.getItem('rd_web_devices') && !sessionStorage.getItem(sessionKey),
      'Only verified records are removed');
    check(localStorage.getItem(tokenKey) === token && Boolean(await legacyKey()), 'Pending token keeps the old key alive');
    const originalFetch = window.fetch;
    let authorized = false;
    const requests: string[] = [];
    const rememberFlags: unknown[] = [];
    window.fetch = async (url, init) => {
      requests.push(String(url));
      if (url === '/api/auth/login' && JSON.parse(String(init?.body)).token === 'fixture-gateway-credential') {
        rememberFlags.push(JSON.parse(String(init?.body)).remember);
        return Response.json({ ok: true, authenticated: true });
      }
      if (url === '/api/auth/status') return Response.json({ authRequired: true, authenticated: authorized });
      throw new Error('Unexpected migration request');
    };
    try {
      const remember = mount.querySelector<HTMLInputElement>('[data-testid="legacy-gateway-remember"]')!;
      const login = mount.querySelector<HTMLButtonElement>('[data-testid="legacy-import"]')!;
      check(!remember.checked, 'Legacy login requires explicit consent to stay signed in');
      flushSync(() => login.click());
      await waitFor(() => Boolean(mount.querySelector('[role="alert"]')) && !login.disabled);
      check(rememberFlags.length === 1 && rememberFlags[0] === undefined && !saved!.gatewayAuthenticated,
        'Temporary login omits remember and must verify the cookie');
      check(localStorage.getItem(tokenKey) === token && Boolean(await legacyKey()), 'Unverified cookie retains both token and key');
      authorized = true;
      flushSync(() => remember.click());
      flushSync(() => login.click());
      await waitFor(() => saved!.gatewayAuthenticated && !saved!.migration.hasGatewayToken);
      check(rememberFlags[1] === true, 'An explicit retry sends the selected persistence flag');
      check(requests.join() === '/api/auth/login,/api/auth/status,/api/auth/login,/api/auth/status', 'Login checks the session');
      check(!localStorage.getItem(tokenKey) && Boolean(await legacyKey()), 'Confirmed login removes only the token');
      check(!localStorage.getItem(VAULT_STORAGE_KEY)?.includes('fixture-gateway-credential'), 'Token must not leak');
    } finally {
      window.fetch = originalFetch;
    }
    check(otherTab.sessionStorage.getItem(sessionKey) === otherSession, 'First tab leaves other session data intact');
    await otherTab.migrateOtherTab!();
    check(!otherTab.sessionStorage.getItem(sessionKey) && Boolean(await legacyKey()),
      'Second tab clears its verified session while preserving the shared key');
    otherTab.close();
    await waitFor(() => saved!.vaultStatus === 'locked');
    await saved!.unlockVault('migration-password');
    check(await saved!.resolveDevicePassword('direct:other:22') === 'other-session-pass',
      'The second tab can still decrypt its own credentials after the first tab finishes migration');
    check(await saved!.resolveDevicePassword(deviceKey) === 'device-pass',
      'The second migration preserves a newer password already in the vault');
    flushSync(() => saved!.resetVault());
    const scrubbedPrefs = JSON.parse(localStorage.getItem('rd_web_prefs') ?? '{}');
    check(scrubbedPrefs.directIpEnabled === true && scrubbedPrefs.webRtcOptIn === false && scrubbedPrefs.touchMode === true,
      'Non-sensitive UI preferences survive scrubbing');
    check(!('idServer' in scrubbedPrefs) && !('serverKey' in scrubbedPrefs) && !('peerId' in scrubbedPrefs),
      'Sensitive connection fields must be stripped from rd_web_prefs');

    // 2. A password submitted before setup must not be available for another connection.
    check(saved!.vaultStatus === 'unconfigured', 'Fresh state starts unconfigured');
    flushSync(() => saved!.rememberDevicePassword('id:before-setup', 'before-setup-pass'));
    check(localStorage.getItem(VAULT_STORAGE_KEY) === null, 'Remembering a password cannot create a vault');
    check(saved!.savedPasswordKeys.size === 0, 'No password key is tracked before setup');
    check(await saved!.resolveDevicePassword('id:before-setup') === '', 'Passwords cannot be reused before setup');

    // 3. Ordinary setup encrypts the current profile without importing any earlier login.
    profile = {
      ...EMPTY_VAULT_PROFILE,
      idServer: 'vault.internal.test',
      relayServer: 'relay.internal.test',
      serverKey: 'VaultPubKey123==',
      peerId: '555666777',
    };
    await saved!.setupVault('browser-master-pass-2026');
    await waitFor(() => saved!.vaultStatus === 'unlocked');
    const rawVault = localStorage.getItem(VAULT_STORAGE_KEY);
    check(Boolean(rawVault), 'Vault envelope is persisted');
    for (const secret of ['vault.internal.test', 'relay.internal.test', 'VaultPubKey123==', '555666777', 'before-setup-pass', 'browser-master-pass-2026']) {
      check(!rawVault!.includes(secret), `Vault storage must not contain plaintext "${secret}"`);
    }
    check(saved!.savedPasswordKeys.size === 0 && Object.keys(JSON.parse(rawVault!).secrets).length === 0,
      'A newly created vault contains no saved passwords');
    check(await saved!.resolveDevicePassword('id:before-setup') === '', 'Setup cannot recover a password entered before setup');

    // 4. Only an unlocked vault can save a device password.
    flushSync(() => saved!.rememberDevicePassword('id:second', 'second-secret'));
    await waitFor(() => saved!.savedPasswordKeys.has('id:second'));
    check(await saved!.resolveDevicePassword('id:second') === 'second-secret', 'Second password decrypts on demand');
    check(!localStorage.getItem(VAULT_STORAGE_KEY)!.includes('second-secret'), 'New password is never stored in plaintext');
    check(!localStorage.getItem(VAULT_STORAGE_KEY)!.includes('id:second'), 'Device key itself is not exposed in ciphertext keys');

    // 5. Locking wipes in-memory sensitive state and key.
    flushSync(() => saved!.lockVault());
    check(saved!.vaultStatus === 'locked', 'Manual lock sets status to locked');
    check(profile.idServer === '' && profile.serverKey === '', 'Locking clears in-memory sensitive profile');
    check(saved!.savedPasswordKeys.size === 0, 'Locking clears password key index');
    check(await saved!.resolveDevicePassword('id:second') === '', 'Locked vault refuses password decryption');

    const lockedSnapshot = localStorage.getItem(VAULT_STORAGE_KEY);
    flushSync(() => saved!.rememberDevicePassword('id:second', 'attempt-while-locked'));
    check(await saved!.resolveDevicePassword('id:second') === '', 'Locked mode cannot reuse newly submitted passwords');
    check(saved!.savedPasswordKeys.size === 0, 'Locked mode cannot add password indicators');
    flushSync(() => saved!.handleClearSavedPassword('id:second'));
    const clearError = await saved!.handleClearAllSavedPasswords().catch((error: unknown) => error);
    check(clearError instanceof VaultError && clearError.code === 'LOCKED', 'A locked vault rejects clearing passwords');
    check(localStorage.getItem(VAULT_STORAGE_KEY) === lockedSnapshot, 'Locked mode never changes the saved vault');

    // 6. Wrong master password fails cleanly; correct password unlocks profile without leaking plaintext passwords into state.
    let wrongRejected = false;
    try {
      await saved!.unlockVault('wrong-passphrase');
    } catch (err) {
      wrongRejected = err instanceof VaultError && err.code === 'INVALID_PASSWORD';
    }
    check(wrongRejected, 'Wrong master password must reject with INVALID_PASSWORD');
    check(saved!.vaultStatus === 'locked', 'Failed unlock keeps vault locked');

    await saved!.unlockVault('browser-master-pass-2026');
    await waitFor(() => saved!.vaultStatus === 'unlocked');
    check(profile.idServer === 'vault.internal.test' && profile.serverKey === 'VaultPubKey123==', 'Unlock restores sensitive profile');
    check(saved!.savedPasswordKeys.has('id:second'), 'Unlock restores password key presence');
    check(await saved!.resolveDevicePassword('id:second') === 'second-secret', 'Unlock restores on-demand password decryption');

    // 7. Rejecting a wrong one-off password must not delete a different saved password.
    flushSync(() => saved!.handleClearSavedPassword('id:second', 'wrong-guess'));
    await new Promise(resolve => setTimeout(resolve, 40));
    check(await saved!.resolveDevicePassword('id:second') === 'second-secret', 'Mismatched rejected password leaves valid password intact');

    // 8. Change master password and verify old password no longer unlocks.
    await saved!.changeVaultPassword('browser-master-pass-2026', 'rotated-master-pass-2026');
    flushSync(() => saved!.lockVault());
    let oldRejected = false;
    try {
      await saved!.unlockVault('browser-master-pass-2026');
    } catch (err) {
      oldRejected = err instanceof VaultError && err.code === 'INVALID_PASSWORD';
    }
    check(oldRejected, 'Old master password stops working after rotation');
    await saved!.unlockVault('rotated-master-pass-2026');
    check(await saved!.resolveDevicePassword('id:second') === 'second-secret', 'Secrets survive master password rotation');

    // No storage event is sent to the document making the change.
    flushSync(() => saved!.setDevices([{
      key: deviceKey, mode: 'direct', host: 'box', hostname: 'Private', platform: 'Linux',
      favorite: false, lastConnectedAt: 1,
    }]));
    await waitFor(() => vault.getUnlockedProfile()?.devices.length === 1);
    for (const operation of ['clear', 'change', 'save', 'read'] as const) {
      const changed = localStorage.getItem(VAULT_STORAGE_KEY) + ' ';
      localStorage.setItem(VAULT_STORAGE_KEY, changed);
      if (operation === 'save') saved!.persistProfileToVault();
      else if (operation === 'read') {
        check(await saved!.resolveDevicePassword('id:second') === '', 'A stale read must not disclose a password');
      } else {
        const request = operation === 'clear' ? saved!.handleClearAllSavedPasswords()
          : saved!.changeVaultPassword('rotated-master-pass-2026', 'unused-new-password');
        const error = await request.catch((failure: unknown) => failure);
        check(error instanceof VaultError && error.code === 'CHANGED', 'A changed snapshot rejects ' + operation);
      }
      await waitFor(() => saved!.vaultStatus === 'locked');
      check(!saved!.devices.length && !saved!.savedPasswordKeys.size && !profile.idServer && !saved!.passwordStorageFailed,
        'The hook clears sensitive state without a storage event after ' + operation);
      check(localStorage.getItem(VAULT_STORAGE_KEY) === changed, 'The changed snapshot survives ' + operation);
      await saved!.unlockVault('rotated-master-pass-2026');
      await waitFor(() => saved!.vaultStatus === 'unlocked');
      check(saved!.devices.length === 1 && saved!.savedPasswordKeys.size === 1, 'Unlock restores the changed record');
    }

    // Queue a new password in the same turn as cleanup for a rejected login.
    saved!.handleClearSavedPassword('id:second', 'second-secret');
    saved!.rememberDevicePassword('id:second', 'updated-secret');
    await saved!.changeVaultPassword('rotated-master-pass-2026', 'final-master-pass-2026');
    await navigator.locks.request(VAULT_STORAGE_KEY, () => {});
    check(await saved!.resolveDevicePassword('id:second') === 'updated-secret', 'Cleanup preserves a new password');

    // 9. Reset vault wipes storage and returns to unconfigured.
    flushSync(() => saved!.resetVault());
    check(saved!.vaultStatus === 'unconfigured' && localStorage.getItem(VAULT_STORAGE_KEY) === null, 'Reset vault removes encrypted container');
    check(profile.idServer === '' && saved!.savedPasswordKeys.size === 0, 'Reset vault clears memory state');
  } finally {
    otherTab?.close();
    db.close();
    flushSync(() => root.unmount());
    mount.remove();
  }

  check(result.violations.length === 0, 'Vault code must respect strict CSP');
  result.status = 'passed';
}

if (location.search === '?other-tab') {
  Object.assign(window, { migrateOtherTab });
} else {
  void run().catch(error => {
    result.error = error instanceof Error ? error.message : String(error);
    result.status = 'failed';
  });
}
