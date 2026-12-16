import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useSavedDevices } from '../../src/hooks/useSavedDevices';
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

async function run() {
  localStorage.clear();
  sessionStorage.clear();

  const vault = new VaultManager({ iterations: 1000, minIterations: 1000 });
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  let saved: ReturnType<typeof useSavedDevices> | undefined;
  let profile = { ...EMPTY_VAULT_PROFILE };
  function Fixture() {
    saved = useSavedDevices({
      vault,
      getSensitiveProfile: () => profile,
      applySensitiveProfile: next => { profile = { ...profile, ...next }; },
      clearSensitiveProfile: () => { profile = { ...EMPTY_VAULT_PROFILE }; },
    });
    return null;
  }
  flushSync(() => root.render(<Fixture />));
  try {
    // 2. Unconfigured mode keeps data strictly in memory (nothing persisted).
    check(saved!.vaultStatus === 'unconfigured', 'Fresh state starts unconfigured');
    flushSync(() => saved!.rememberDevicePassword('id:mem-only', 'ephemeral-pass'));
    check(localStorage.getItem(VAULT_STORAGE_KEY) === null, 'Memory-only passwords never touch localStorage');
    check(saved!.savedPasswordKeys.has('id:mem-only'), 'Memory-only password key is tracked');
    check(await saved!.resolveDevicePassword('id:mem-only') === 'ephemeral-pass', 'Memory-only password resolves in current tab');

    // 3. Setting up the vault encrypts profile + passwords under a memory-only PBKDF2 key.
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
    for (const secret of ['vault.internal.test', 'relay.internal.test', 'VaultPubKey123==', '555666777', 'ephemeral-pass', 'browser-master-pass-2026']) {
      check(!rawVault!.includes(secret), `Vault storage must not contain plaintext "${secret}"`);
    }
    check(await saved!.resolveDevicePassword('id:mem-only') === 'ephemeral-pass', 'Migrated session password decrypts on demand');

    // 4. Write another device password and verify opaque secret rotation.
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
    flushSync(() => saved!.rememberDevicePassword('id:second', 'temporary-while-locked'));
    check(await saved!.resolveDevicePassword('id:second') === 'temporary-while-locked', 'Locked mode honors temporary remember');
    flushSync(() => saved!.handleClearSavedPassword('id:second', 'other-guess'));
    check(saved!.savedPasswordKeys.has('id:second'), 'Wrong rejected password keeps the temporary one');
    flushSync(() => saved!.handleClearSavedPassword('id:second'));
    check(!saved!.savedPasswordKeys.has('id:second'), 'Temporary password can be forgotten');
    flushSync(() => saved!.rememberDevicePassword('id:second', 'temporary-while-locked'));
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

    // 9. Reset vault wipes storage and returns to unconfigured.
    flushSync(() => saved!.resetVault());
    check(saved!.vaultStatus === 'unconfigured' && localStorage.getItem(VAULT_STORAGE_KEY) === null, 'Reset vault removes encrypted container');
    check(profile.idServer === '' && saved!.savedPasswordKeys.size === 0, 'Reset vault clears memory state');
  } finally {
    flushSync(() => root.unmount());
    mount.remove();
  }

  check(result.violations.length === 0, 'Vault code must respect strict CSP');
  result.status = 'passed';
}

void run().catch(error => {
  result.error = error instanceof Error ? error.message : String(error);
  result.status = 'failed';
});
