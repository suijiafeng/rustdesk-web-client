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
const rememberLabel = () => document.querySelector('input[name="rememberPassword"]')?.closest('label')?.textContent?.trim();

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
  localStorage.setItem('rd_web_prefs', prefs);
  localStorage.setItem('rd_web_devices', devices);
  localStorage.setItem('rd_web_saved_passwords', passwords);

  const originalFetch = window.fetch;
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  try {
    window.fetch = async input => {
      if (input === '/api/health') return Response.json({ authRequired: true, webRtcEnabled: false });
      if (input === '/api/auth/status') return Response.json({ authRequired: true, authenticated: false });
      throw new Error('Unexpected network request during local import');
    };
    root.render(<App />);
    await waitFor('legacy-notice');
    check(!peer() && !get('device-list')?.textContent?.includes(alias), 'Old records must stay hidden until import');
    await click('defer-legacy');
    check(!get('legacy-notice') && !localStorage.getItem(VAULT_STORAGE_KEY), 'Later must dismiss without creating a vault');
    check(localStorage.getItem('rd_web_prefs') === prefs && localStorage.getItem('rd_web_devices') === devices &&
      localStorage.getItem('rd_web_saved_passwords') === passwords, 'Later must preserve all old records');

    await click('mobile-open-settings');
    await click('settings-tab-general');
    await click('legacy-import');
    await fill('vault-password', master);
    await fill('vault-confirm-password', master);
    await click('vault-submit');
    await waitFor('settings-vault-lock');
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

    await click('home-vault-lock');
    await waitFor('vault-locked-banner');
    check(!peer() && !document.body.textContent?.includes(alias), 'Lock must hide target and favorites');
    check(await defaultVault.readPassword(key) === '', 'Lock must disable credential access');
    await click('mobile-open-settings');
    await click('settings-tab-general');
    await click('settings-home-style');
    const windows = document.querySelector<HTMLElement>('[role="listbox"] [role="option"][aria-selected="false"]');
    check(windows, 'Windows layout must be available');
    flushSync(() => windows.click());
    await click('mobile-settings-back');
    // The Windows home screen starts behind the screen saver, which focuses itself when ready.
    await waitFor('screen saver', () => {
      const active = document.activeElement;
      return active instanceof HTMLElement && active.ariaKeyShortcuts === 'Shift+Alt+Delete' ? active : null;
    });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', shiftKey: true, altKey: true }));
    await waitFor('desktop-password');
    check(rememberLabel() === t('en', 'rememberPasswordSessionOnly'), 'Locked Windows login must explain temporary memory');
    await click('vault-banner-unlock');
    await fill('vault-password', master);
    await click('vault-submit');
    await waitFor('home-vault-lock');
    check(rememberLabel() === t('en', 'rememberPassword'), 'Unlocked Windows login must offer persistent memory');
    check(peer() === formatPeerId(target.peerId) && get('desktop-password')?.ariaLabel === t('en', 'savedPasswordIndicator'),
      'Unlock must restore the selected device and saved password indicator');
    check(await defaultVault.readPassword(key) === password, 'The imported credential must survive lock and unlock');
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
