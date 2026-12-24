import '../../src/index.css';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import App from '../../src/App';
import { deviceKeyFor, formatPeerId } from '../../src/lib/devices';
import { t } from '../../src/lib/i18n';
import { defaultVault, VAULT_STORAGE_KEY } from '../../src/lib/vault';

const result = { status: 'running', checks: 0, error: '' };
Object.assign(window, { legacyMigrationResult: result });
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
  result.checks++;
}

const get = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function waitFor(id: string, find = () => get(id)) {
  for (let i = 0; i < 500; i++) {
    const element = find();
    if (element) return element;
    if (get('vault-error')) throw new Error(get('vault-error')?.textContent ?? 'Vault error');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${id}`);
}
async function click(id: string) {
  const element = await waitFor(id);
  flushSync(() => element.click());
}
async function fill(id: string, value: string) {
  const input = await waitFor(id);
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const peer = () => (get('peer-id') as HTMLInputElement).value;
const remember = () => document.querySelector<HTMLInputElement>('input[name="rememberPassword"]')!;

function checkHomeHidden() {
  check(!['peer-id', 'desktop-password', 'connect', 'device-list', 'mobile-open-settings',
    'settings-tab-general', 'login-other-device', 'legacy-notice'].some(get),
    'The clock and password screen must not expose the home page or let users bypass the lock');
}

async function wakeWindowsClock(action: 'click' | 'Enter' | ' ' | 'Delete' = 'Delete') {
  const clock = await waitFor('focused Windows clock', () => {
    const active = document.activeElement;
    return active instanceof HTMLElement && active.matches('.rd-screen-clock') ? active : null;
  });
  checkHomeHidden();
  const press = (key: string, modifiers: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers });
    flushSync(() => clock.dispatchEvent(event));
    return event.defaultPrevented;
  };
  check(clock.querySelector('.rd-clock-time time')?.textContent, 'Windows displays the clock before the password form');
  press('x');
  press('Delete', { shiftKey: true });
  press('Delete', { altKey: true });
  check(clock.isConnected && !get('screen-lock-password'), 'Unrelated keys and incomplete shortcuts leave the clock active');
  check(!press('Tab') && !press('r', { ctrlKey: true }) && !press('r', { metaKey: true }),
    'The clock leaves Tab and browser refresh shortcuts alone');
  if (action === 'click') flushSync(() => clock.click());
  else check(press(action, action === 'Delete' ? { shiftKey: true, altKey: true } : {}), 'Windows consumes its wake shortcut');
  check(!clock.isConnected, 'Windows dismisses the clock on ' + action);
}

async function lockHome(style: 'classic' | 'windows', lockButton = 'screen-lock-now') {
  await click(lockButton);
  if (style === 'windows') await wakeWindowsClock();
  const field = await waitFor('screen-lock-password');
  check(field === document.activeElement && field.getAttribute('type') === 'password' && get('screen-unlock'),
    'The locked screen focuses the masked screen password');
  checkHomeHidden();
}

function escapePassword() {
  flushSync(() => get('screen-lock-password')!.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  ));
}

async function unlock(password: string) {
  await fill('screen-lock-password', password);
  await click('screen-unlock');
  await waitFor('screen-lock-now');
}

async function openGeneralSettings() {
  await click('mobile-open-settings');
  await click('settings-tab-general');
}

async function setScreenPassword(password: string) {
  await fill('vault-password', password);
  await fill('vault-confirm-password', password);
  await click('vault-submit');
  await waitFor('settings after saving', () => get('vault-modal') ? null : get('settings-vault-lock'));
}

async function checkLegacyRecovery(root: ReturnType<typeof createRoot>) {
  const tokenKey = 'rd_web_gateway_token_v1';
  localStorage.setItem(tokenKey, 'unreadable');
  localStorage.setItem('rd_web_prefs', '{');
  root.render(<App key="damaged-preferences" />);
  await click('review-legacy');
  await click('settings-tab-network');
  await waitFor('settings-gateway-logout');
  check(!get('legacy-import') && get('legacy-discard'), 'Signed-in users can delete an obsolete token without using it');
  await click('legacy-discard');
  const cancel = get('confirm-action-dialog')?.querySelector<HTMLButtonElement>('footer button:not([data-testid])');
  check(cancel, 'Deleting a previous token requires confirmation');
  flushSync(() => cancel.click());
  check(localStorage.getItem(tokenKey) === 'unreadable', 'Cancel preserves the original token');
  await click('legacy-discard');
  await click('confirm-action-submit');
  check(!localStorage.getItem(tokenKey) && !get('settings-legacy') && get('settings-gateway-logout'),
    'Deleting the old token preserves the active login');
  await click('settings-toggle-direct-ip');
  check(localStorage.getItem('rd_web_prefs') === '{', 'Changing a preference preserves the damaged record');

  root.render(<App key="reload-preferences" />);
  await click('review-legacy');
  await click('settings-tab-network');
  check((await waitFor('settings-toggle-direct-ip') as HTMLInputElement).checked,
    'New interface preferences survive reload before the old record is discarded');
  await click('settings-tab-general');
  await click('legacy-discard');
  await click('confirm-action-submit');
  check(!get('settings-legacy') && JSON.parse(localStorage.getItem('rd_web_prefs')!).directIpEnabled,
    'Only confirmed discard removes the damaged record and keeps the new preferences');
}

async function run() {
  const target = { mode: 'id' as const, peerId: '123456789', idServer: 'migration.example', serverKey: 'old-server-key' };
  const key = deviceKeyFor(target);
  const alias = 'Favorite workstation';
  const password = 'previous-device-password';
  const master = 'local-migration-test';
  const prefs = JSON.stringify({ ...target, webRtcOptIn: false });
  const devices = JSON.stringify([{ ...target, key, alias, favorite: true, hostname: 'Box', platform: 'Linux', lastConnectedAt: 123 }]);
  const passwords = JSON.stringify({ [key]: password });
  localStorage.setItem('rd_web_locale', 'en');

  const originalFetch = window.fetch;
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  try {
    let authenticated = true;
    window.fetch = async input => {
      if (input === '/api/health') return Response.json({ authRequired: true, webRtcEnabled: false });
      if (input === '/api/auth/status') return Response.json({ authRequired: true, authenticated });
      throw new Error('Unexpected network request during local import');
    };
    await checkLegacyRecovery(root);
    authenticated = false;
    localStorage.setItem('rd_web_prefs', prefs);
    localStorage.setItem('rd_web_devices', devices);
    localStorage.setItem('rd_web_saved_passwords', passwords);
    root.render(<App />);
    await waitFor('legacy-notice');
    check(!document.querySelector('.rd-screen-clock') && !get('screen-lock') && !get('screen-lock-now'),
      'Without a password classic opens home directly with no clock or lock button');
    check(!peer() && !get('device-list')?.textContent?.includes(alias), 'Old records must stay hidden until import');
    await click('defer-legacy');
    check(!get('legacy-notice') && !localStorage.getItem(VAULT_STORAGE_KEY), 'Later must dismiss without creating a vault');
    check(localStorage.getItem('rd_web_prefs') === prefs && localStorage.getItem('rd_web_devices') === devices &&
      localStorage.getItem('rd_web_saved_passwords') === passwords, 'Later must preserve all old records');

    await openGeneralSettings();
    await click('legacy-import');
    await setScreenPassword(master);
    check(!get('vault-modal') && !get('settings-legacy'), 'Completed migration must retire the import prompt');
    const raw = localStorage.getItem(VAULT_STORAGE_KEY);
    check(raw && ![target.idServer, target.peerId, target.serverKey, password, alias, master].some(value => raw.includes(value)),
      'The persisted vault must not expose the migrated values');
    check(localStorage.getItem('rd_web_devices') === null && localStorage.getItem('rd_web_saved_passwords') === null,
      'Verified migration must clear old history and credentials');
    const uiPrefs = JSON.parse(localStorage.getItem('rd_web_prefs') ?? '{}');
    check(uiPrefs.webRtcOptIn === false && Object.keys(target).every(field => !(field in uiPrefs)),
      'Only non-sensitive preferences should remain in legacy storage');
    await click('settings-tab-network');
    check((await waitFor('open-id-server-dialog')).textContent?.includes(target.idServer), 'Network settings must show the migrated server');
    await click('mobile-settings-back');
    await click('mobile-subtab-favorites');
    check(peer() === formatPeerId(target.peerId), 'The selected target must be restored');
    const list = await waitFor('device-list');
    check(list.textContent?.includes(alias), 'Favorite must retain its alias');
    check(list.querySelector(`[title="${t('en', 'savedPasswordIndicator')}"]`), 'Favorite must show the saved credential');

    await lockHome('classic');
    const classicLock = get('screen-lock');
    check(classicLock?.dataset.homeStyle === 'classic' && classicLock.querySelector('.rd-mobile-topbar') &&
      get('screen-unlock')?.textContent?.trim() === t('en', 'vaultUnlockAction'),
      'Classic uses its own top bar and a text unlock button');
    escapePassword();
    check(!document.querySelector('.rd-screen-clock') && get('screen-lock-password'),
      'Escape keeps the classic password form open without a clock');
    checkHomeHidden();
    check(!document.body.textContent?.includes(alias) && await defaultVault.readPassword(key) === '',
      'Locking the classic home hides favorites and disables credential access');
    const locked = localStorage.getItem(VAULT_STORAGE_KEY);
    await click('screen-lock-reset');
    const confirmation = await waitFor('confirm-action-dialog');
    const cancel = confirmation.querySelector<HTMLButtonElement>('footer button:not([data-testid="confirm-action-submit"])');
    check(cancel && get('confirm-action-submit'), 'Forgotten passwords require a reset confirmation');
    flushSync(() => cancel.click());
    check(!get('confirm-action-dialog') && get('screen-lock-password') && localStorage.getItem(VAULT_STORAGE_KEY) === locked,
      'Canceling reset leaves the password screen and encrypted data intact');
    checkHomeHidden();
    await unlock(master);
    check(peer() === formatPeerId(target.peerId) && get('device-list')?.textContent?.includes(alias),
      'The original master password restores the classic home and its imported devices');

    await click('mobile-open-settings');
    await click('settings-tab-general');
    await click('settings-system-style');
    await click('settings-home-style');
    const windows = document.querySelector<HTMLElement>('[role="listbox"] [role="option"][aria-selected="false"]');
    check(windows, 'Windows layout must be available');
    flushSync(() => windows.click());
    await click('mobile-settings-back');
    await waitFor('desktop-password');
    check(!document.querySelector('.rd-screen-clock') && get('screen-lock-now'),
      'Switching to Windows keeps the screen unlocked without starting the clock');
    await lockHome('windows');
    const windowsLock = get('screen-lock');
    check(windowsLock?.dataset.homeStyle === 'windows' && !windowsLock.querySelector('.rd-mobile-topbar') &&
      get('screen-unlock')?.querySelector('svg') && !get('screen-unlock')?.textContent?.trim(),
      'Windows keeps its icon-only unlock arrow without the classic top bar');
    escapePassword();
    await wakeWindowsClock('click');
    await unlock(master);
    check(document.querySelector('.rd-connection-heading h1')?.textContent === alias,
      'The same screen password unlocks Windows and restores the saved device name');
    check(remember().checked && remember().closest('label')?.textContent?.trim() === t('en', 'rememberPassword'),
      'Windows restores the remember choice for the migrated password');
    check(peer() === formatPeerId(target.peerId) && get('desktop-password')?.ariaLabel === t('en', 'savedPasswordIndicator'),
      'Unlock restores the selected device and saved password indicator');
    check(await defaultVault.readPassword(key) === password, 'The imported credential must survive lock and unlock');

    const changed = 'updated-screen-password';
    await openGeneralSettings();
    await click('settings-vault-section');
    await click('settings-vault-change-password');
    await fill('vault-current-password', master);
    await setScreenPassword(changed);
    await lockHome('windows', 'settings-vault-lock');
    await fill('screen-lock-password', master);
    await click('screen-unlock');
    await waitFor('incorrect password', () => document.querySelector<HTMLElement>('[data-testid="screen-lock-password"][aria-invalid="true"]'));
    check(document.querySelector('[role="alert"]') && !get('screen-lock-now'), 'The previous password must no longer unlock');
    checkHomeHidden();
    await unlock(changed);
    check(get('desktop-password') && await defaultVault.readPassword(key) === password,
      'Unlocking after a password change returns to the Windows home with the original credential');

    await openGeneralSettings();
    await click('settings-local-data');
    await click('settings-vault-reset');
    await click('confirm-action-submit');
    await waitFor('settings-vault-setup');
    check(!localStorage.getItem(VAULT_STORAGE_KEY), 'Confirming reset in settings removes the encrypted profile');
    await click('mobile-settings-back');
    await waitFor('desktop-password');
    check(!get('screen-lock-now') && !peer() && !remember().checked,
      'Reset returns to Windows without a lock button, target or remembered password');
    root.render(<App key="fresh-windows" />);
    await wakeWindowsClock('Enter');
    await waitFor('desktop-password');
    check(!get('screen-lock') && !get('screen-lock-now'),
      'A fresh Windows session without a password opens home as soon as the clock is dismissed');
    await openGeneralSettings();
    await click('settings-vault-setup');
    await setScreenPassword(changed);
    await click('mobile-settings-back');
    await waitFor('screen-lock-now');
    check(get('desktop-password') && !remember().checked, 'Setting a new screen password must not restore erased credentials');

    // Simulate a second tab setting a password while this one is still at the initial Windows clock.
    const newRecord = localStorage.getItem(VAULT_STORAGE_KEY)!;
    defaultVault.destroy();
    root.render(<App key="waiting-windows" />);
    await waitFor('Windows clock before external setup', () => document.querySelector<HTMLElement>('.rd-screen-clock'));
    localStorage.setItem(VAULT_STORAGE_KEY, newRecord);
    flushSync(() => window.dispatchEvent(new StorageEvent('storage', { key: VAULT_STORAGE_KEY, newValue: newRecord })));
    await wakeWindowsClock(' ');
    await unlock(changed);
    check(get('desktop-password') && !get('screen-lock'), 'External setup must not cause a second clock after unlock');
  } finally {
    root.unmount();
    window.fetch = originalFetch;
  }
  result.status = 'passed';
}

void run().catch(error => {
  result.error = error instanceof Error ? error.message : String(error);
  result.status = 'failed';
});
