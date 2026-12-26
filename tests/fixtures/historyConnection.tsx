import '../../src/index.css';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { RustDeskShell } from '../../src/components/RustDeskShell';
import { useSavedDevices } from '../../src/hooks/useSavedDevices';
import { DEFAULT_DISPLAY_PREFS } from '../../src/lib/displayPrefs';
import { passwordKeyFor, setServerWss, type WssProfiles } from '../../src/lib/directWss/profiles';
import { deviceKeyFor, normalizeSavedDevices, type SavedDevice } from '../../src/lib/devices';
import { EMPTY_VAULT_PROFILE, VAULT_STORAGE_KEY, VaultManager } from '../../src/lib/vault';
import type { ConnectionField, ConnectionPhase, ConnectRequest } from '../../src/types';
import type { WebRtcMode } from '../../src/lib/webRtcMode';
import type { ErrorPayload } from '../../shared/errors';

const result = { status: 'running', checks: 0, error: '' };
Object.assign(window, { historyConnectionResult: result });
const check = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
  result.checks++;
};
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await settle();
  }
  throw new Error('History fixture did not become ready');
};
const id = '123456789';
const makeDevice = (server: string, peerId = id): SavedDevice => {
  const device = { mode: 'id' as const, peerId, idServer: server, serverKey: '', relayServer: '',
    forceRelay: false, hostname: `PC ${server.split('.')[0].toUpperCase()}`, platform: 'Windows', favorite: false, lastConnectedAt: 100 };
  return { ...device, key: deviceKeyFor(device) };
};
const deviceA = makeDevice('a.example');
const deviceB = makeDevice('b.example');
const deviceC = makeDevice('c.example', '333444555');
const directDevice: SavedDevice = { key: 'direct:192.0.2.10:21118', mode: 'direct', host: '192.0.2.10', port: '21118',
  hostname: 'Direct PC', platform: 'Windows', favorite: false, lastConnectedAt: 50 };
const requests: ConnectRequest[] = [];
let disconnects = 0;
const testVault = new VaultManager({ iterations: 1000, minIterations: 1000 });
let api: {
  saved: ReturnType<typeof useSavedDevices>;
  configure: (phase: ConnectionPhase, error?: ErrorPayload) => void;
  setWindows: (enabled?: boolean) => void;
  profiles: (profiles: WssProfiles) => void;
  setCurrentServer: (server: string) => void;
  setGatewayAuth: (authenticated: boolean) => void;
  setWebRtcMode: (mode: WebRtcMode) => void;
  currentServer: string;
  phase: ConnectionPhase;
};

function Fixture() {
  const saved = useSavedDevices({ vault: testVault });
  const [windows, setWindows] = useState(false);
  const [profiles, setProfiles] = useState<WssProfiles>({ addresses: {} });
  const [phase, setPhase] = useState<ConnectionPhase>('idle');
  const [connectionError, setConnectionError] = useState<ErrorPayload>();
  const [mode, setMode] = useState<'id' | 'direct'>('id');
  const [fields, setFields] = useState({ peerId: id, idServer: 'current.example', relayServer: '', serverKey: '', host: '', port: '21118' });
  const [forceRelay, setForceRelay] = useState(false);
  const [webRtcMode, setWebRtcMode] = useState<WebRtcMode>('off');
  const onChangeField = (field: ConnectionField, value: string) => setFields(previous => ({ ...previous, [field]: value }));
  api = {
    saved,
    currentServer: fields.idServer,
    phase,
    profiles: setProfiles,
    setWindows: (enabled = true) => setWindows(enabled),
    configure: (next, error) => { setPhase(next); setConnectionError(error); },
    setCurrentServer: idServer => setFields(previous => ({ ...previous, idServer })),
    setGatewayAuth: authenticated => saved.setGatewayAuthenticated(authenticated),
    setWebRtcMode,
  };
  return <RustDeskShell
    isDesktop
    isTouchLayout={false}
    preferences={{
      locale: 'en', localePreference: 'en', theme: 'light', homeStyle: windows ? 'windows' : 'classic',
      displayPrefs: DEFAULT_DISPLAY_PREFS, changeLocale() {}, changeTheme() {}, changeHomeStyle() {},
      desktopWallpaper: windows ? 'lake' : undefined, changeDesktopWallpaper() {},
      mode, directIpEnabled: true, webRtcMode, ...fields, forceRelay, directWssProfiles: profiles,
      setMode, handleToggleDirectIp() {}, setWebRtcMode,
      setConnectionField: onChangeField, vaultAutoLockMinutes: 15, setVaultAutoLockMinutes() {},
      saveServerSettings(settings) {
        const { idServer, relayServer, serverKey, forceRelay, directWssUrl } = settings;
        setFields(previous => ({ ...previous, idServer, relayServer, serverKey }));
        setForceRelay(forceRelay);
        setProfiles(previous => setServerWss(previous, settings, directWssUrl));
      },
    }}
    savedDevices={{ ...saved, logoutGatewaySession: async () => { saved.setGatewayAuthenticated(false); return true; } }}
    gateway={{
      liveTarget: deviceA, gatewayHealth: { status: 'disabled', authUnknown: saved.gatewayAuthUnknown,
        async refresh() { return saved.gatewayAuthenticated; } },
      autoReconnect: null, cancelAutoReconnect() {}, releasedTarget: null, dismissReleasedTarget() {},
      async connectSession(request) { requests.push(request!); setPhase('connecting'); setConnectionError(undefined); },
      disconnect() { disconnects++; setPhase('idle'); },
      handleDismissError() { setPhase('idle'); setConnectionError(undefined); },
      rejectGatewayToken() {},
    }}
    connection={{
      phase, authRequired: true, resuming: false, detail: '', connectionError, sessionWarning: null,
      gatewayTokenNeedsInput: !saved.gatewayAuthenticated || saved.gatewayAuthUnknown || saved.gatewayTokenRejected,
    }}
    files={{ homeSession: null, setHomeSession() {}, desktopConnection: null, requestSwitch() {} }}
    onUpdateDisplayPrefs={() => {}}
    onResetDefaults={() => {}}
    onClose={() => {}}
  />;
}
const findCard = (device: SavedDevice) => [...document.querySelectorAll<HTMLElement>('.rd-device-card')]
  .find(card => card.textContent?.includes(device.hostname))!;
const click = (element: Element | null | undefined) => {
  if (!(element instanceof HTMLElement)) throw new Error('Missing expected history control');
  flushSync(() => element.click());
};
const connect = (device: SavedDevice) => click(findCard(device)?.querySelector('button'));
const prompt = () => document.querySelector('[data-testid="password-modal"]');
const reset = () => flushSync(() => api.configure('idle'));
const get = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const closePrompt = () => click(prompt()?.querySelector('[aria-label="Close"]'));
const setInput = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  flushSync(() => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
};

async function checkGatewayCancellation() {
  const before = requests.length;
  const logins: Array<{ signal?: AbortSignal | null; finish: (response: Response) => void }> = [];
  const originalFetch = window.fetch;
  // Complete even aborted requests so the fixture also exercises late response handling.
  window.fetch = (url, init) => url === '/api/auth/login'
    ? new Promise<Response>(finish => logins.push({ signal: init?.signal, finish }))
    : originalFetch(url, init);
  const submitToken = () => {
    setInput(get('gateway-token') as HTMLInputElement, 'test-token');
    click(get('password-confirm-connect'));
    return logins.at(-1)!;
  };
  try {
    flushSync(() => api.setGatewayAuth(false));
    connect(deviceA);
    await waitFor(() => Boolean(get('gateway-token')));
    const first = submitToken();
    closePrompt();
    check(first.signal?.aborted && !prompt(), 'Closing the prompt aborts the gateway login request');

    connect(deviceA);
    await waitFor(() => Boolean(get('gateway-token')));
    const second = submitToken();
    first.finish(Response.json({ authenticated: true }));
    await settle();
    check(requests.length === before && !api.saved.gatewayAuthenticated && get('password-confirm-connect')?.matches(':disabled'),
      'A late success cannot connect, change the gateway state or close the new prompt');
    flushSync(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })));
    check(second.signal?.aborted && !prompt(), 'Escape aborts the new login independently');
    second.finish(Response.json({ error: 'Invalid token' }, { status: 401 }));
    await settle();
    check(!prompt() && !api.saved.gatewayTokenRejected && requests.length === before,
      'A late rejection cannot reopen a canceled prompt or mark the gateway token as rejected');

    connect(deviceA);
    await waitFor(() => Boolean(get('gateway-token')));
    submitToken().finish(Response.json({ authenticated: true }));
    await waitFor(() => requests.length === before + 1);
    check(!prompt() && api.saved.gatewayAuthenticated && requests.at(-1)?.password === 'correct-a' &&
      requests.at(-1)?.gatewayToken === undefined, 'A fresh login connects once with the device password and no raw token');
  } finally {
    window.fetch = originalFetch;
  }
}

async function run() {
  localStorage.clear();
  sessionStorage.clear();
  const legacyDeviceB = { ...deviceB, key: `id:${id}`, alias: 'Old favorites entry with a very long workstation name and an unbroken suffix ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', favorite: true };
  const normalized = normalizeSavedDevices([{ ...deviceA, forceRelay: true }, legacyDeviceB, deviceC, directDevice]);
  await testVault.setup('history-fixture-master', { ...EMPTY_VAULT_PROFILE, devices: normalized }, {
    [`id-v2:["a.example.",21116,"","${id}"]`]: 'correct-a',
    [legacyDeviceB.key]: 'unscoped-password',
    [deviceC.key]: 'old-c',
    [directDevice.key]: 'direct-password',
  });
  check(!localStorage.getItem(VAULT_STORAGE_KEY)!.includes('correct-a'), 'Vault never persists device password in plaintext');
  check(!localStorage.getItem(VAULT_STORAGE_KEY)!.includes('a.example'), 'Vault never persists server address in plaintext');
  const mount = document.createElement('main');
  document.body.append(mount);
  const root = createRoot(mount);
  flushSync(() => root.render(<Fixture />));
  check(!api.saved.gatewayAuthenticated, 'A gateway session needs verification before it is trusted');
  flushSync(() => api.saved.setGatewayTokenRejected(true));
  flushSync(() => api.setGatewayAuth(true));
  check(!api.saved.gatewayTokenRejected, 'A verified gateway session clears an earlier token rejection');
  try {
    check(get('peer-id') && get('device-list') && !get('screen-lock') && !document.querySelector('.rd-screen-clock'),
      'An unlocked classic home opens directly without a clock');
    check(api.saved.vaultStatus === 'unlocked', 'Fixture starts with unlocked vault');
    check(api.saved.savedPasswordKeys.has(deviceA.key), 'Password key index tracks saved device without storing plaintext in state');
    check(await api.saved.resolveDevicePassword(deviceA.key) === 'correct-a', 'On-demand WebCrypto decrypts the matching saved password');
    const migrated = api.saved.devices.find(device => device.key === deviceB.key);
    check(migrated?.alias === legacyDeviceB.alias && migrated?.favorite && api.saved.devices.length === 4,
      'History normalization keeps both same-ID devices and preserves alias and favorite');
    const inlineStatus = () => get('hero-input-box')?.closest('form')?.nextElementSibling;
    connect(deviceA);
    await waitFor(() => requests.length === 1);
    check(inlineStatus()?.contains(get('cancel-connect')) && inlineStatus()?.contains(get('status')),
      'Connection progress and cancel appear below the form');
    check(!prompt(), 'Idle history click must not open a password dialog');
    check(requests.length === 1 && requests[0].password === 'correct-a', 'Idle history click connects immediately exactly once');
    check(requests[0].idServer === 'a.example', 'History uses its server snapshot, not the previous global server');
    connect(deviceA);
    connect(deviceB);
    await settle();
    check(requests.length === 1 && api.currentServer === 'current.example',
      'Repeated clicks while connecting cannot start another session or change the default server');

    flushSync(() => api.configure('error', { code: 'UNREACHABLE', stage: 'transport', detail: 'Previous network failure' }));
    connect(deviceA);
    await waitFor(() => requests.length === 2);
    check(!prompt() && requests.length === 2, 'Previous network error must not force a password confirmation');
    check(requests[1].password === 'correct-a', 'Retry still uses the matching stored password');

    reset();
    flushSync(() => api.setCurrentServer('b.example'));
    connect(deviceA);
    click(document.querySelector('[data-testid="connect"]'));
    await testVault.readPassword(deviceA.key);
    check(requests.length === 2, 'A pending password lookup cannot bypass the new server choice');
    check(get('server-choice')?.textContent?.includes('a.example') && get('server-current')?.textContent?.includes('b.example')
      && !prompt() && requests.length === 2, 'A matching ID on another server requires an explicit route before authentication');
    const heldEnter = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', repeat: true });
    document.activeElement?.dispatchEvent(heldEnter);
    check(heldEnter.defaultPrevented, 'Holding Enter cannot silently choose a server');
    click(get('server-current'));
    check(Boolean(prompt()) && requests.length === 2, 'Changing ID server in the form requires a new password');
    check((prompt()?.querySelector('[data-testid="password"]') as HTMLInputElement).value === '', 'The new server never prefills a password from the old server or legacy ID');
    closePrompt();

    reset();
    flushSync(() => api.setCurrentServer(deviceA.idServer!));
    connect(deviceA);
    connect(deviceB);
    await testVault.readPassword(deviceA.key);
    check(requests.length === 2 && prompt(), 'A pending password lookup cannot replace another device login');
    check(prompt()?.textContent?.includes('123 456 789') && !prompt()?.textContent?.includes(deviceB.idServer!),
      'A same-ID password prompt shows the device ID without its server address');
    check(Boolean(prompt()) && requests.length === 2, 'A history entry without a saved password must prompt');
    check((prompt()?.querySelector('[data-testid="password"]') as HTMLInputElement).value === '', 'Another server password is never prefilled');
    closePrompt();
    check(api.currentServer === deviceA.idServer, 'Cancel must not commit the server of the selected history entry');

    reset();
    connect(deviceC);
    await waitFor(() => requests.length === 3);
    check(!prompt() && requests.length === 3, 'A saved password is tried directly without guessing validity');
    flushSync(() => { api.saved.handleClearSavedPassword(deviceC.key); api.configure('error', { code: 'PASSWORD_INVALID', stage: 'login', detail: 'Wrong password' }); });
    await waitFor(() => Boolean(prompt()) && !api.saved.savedPasswordKeys.has(deviceC.key));
    check(requests.length === 3, 'Password rejection must not automatically retry a bad password');
    check((prompt()?.querySelector('[data-testid="password"]') as HTMLInputElement).value === '', 'Rejected saved password is cleared from the prompt');
    check(prompt()?.textContent?.replace(/\s/g, '').includes(deviceC.peerId!), 'Password rejection reopens only the failed target');
    const retryInput = prompt()!.querySelector<HTMLInputElement>('[data-testid="password"]')!;
    const retryError = prompt()?.querySelector('[role="alert"]');
    check(retryError?.textContent?.includes('Incorrect Password') && document.activeElement === retryInput &&
      retryInput.getAttribute('aria-describedby') === retryError.id, 'The rejection is shown and announced next to the focused password field');
    setInput(retryInput, 'new-draft');
    check(!prompt()?.querySelector('[role="alert"]') && !retryInput.hasAttribute('aria-invalid'), 'Editing clears the previous rejection');
    check(await api.saved.resolveDevicePassword(deviceA.key) === 'correct-a', 'An invalid password does not delete unrelated credentials');
    closePrompt();
    connect(deviceA);
    await waitFor(() => requests.length === 4);
    check(!prompt() && requests.length === 4, 'Another valid history target connects immediately after password failure');

    reset();
    await checkGatewayCancellation();

    reset();
    connect(directDevice);
    await waitFor(() => requests.length === 6);
    check(!prompt() && requests.length === 6 && requests[5].password === 'direct-password', 'Existing direct-IP saved passwords keep working');

    reset();
    connect(deviceC);
    check(Boolean(prompt()) && requests.length === 6, 'A rejected password is no longer reused on the next history click');
    setInput(prompt()!.querySelector('[data-testid="password"]') as HTMLInputElement, 'corrected-c');
    click(prompt()!.querySelector('[data-testid="remember-password"]'));
    click(prompt()!.querySelector('[data-testid="password-confirm-connect"]'));
    check(requests.length === 7 && requests[6].password === 'corrected-c' && requests[6].remember === true,
      'Replacement password is submitted with the requested remember choice');
    flushSync(() => { api.saved.rememberDevicePassword(deviceC.key, 'corrected-c'); api.configure('idle'); });
    await waitFor(() => api.saved.savedPasswordKeys.has(deviceC.key));
    connect(deviceC);
    await waitFor(() => requests.length === 8);
    check(!prompt() && requests.length === 8 && requests[7].password === 'corrected-c',
      'A successfully replaced saved password connects directly on the next click');
    reset();
    const first = { addresses: { '["a.example.",21116,""]': 'wss://proxy.example/a' } };
    const second = setServerWss(first, deviceA, 'wss://proxy.example/other');
    flushSync(() => { api.profiles(first); api.setGatewayAuth(false); });
    connect(deviceA);
    check(Boolean(prompt()) && !prompt()?.querySelector('[data-testid="gateway-token"]') &&
      !(prompt()?.querySelector('[data-testid="password"]') as HTMLInputElement).value,
      'A proxy neither reuses a gateway password nor prompts for the optional gateway token');
    closePrompt();
    flushSync(() => api.saved.rememberDevicePassword(passwordKeyFor(deviceA, first), 'proxy-only'));
    await waitFor(() => api.saved.savedPasswordKeys.has(passwordKeyFor(deviceA, first)));
    connect(deviceC);
    await waitFor(() => Boolean(prompt()?.querySelector('[data-testid="gateway-token"]')));
    check(Boolean(prompt()?.querySelector('[data-testid="gateway-token"]')), 'A different server still needs gateway authentication');
    closePrompt();
    connect(deviceA);
    await waitFor(() => requests.length === 9);
    check(!prompt() && requests.at(-1)?.password === 'proxy-only' && requests.at(-1)?.directWssUrl === 'wss://proxy.example/a',
      'A history click selects its own WSS profile before the settings render catches up');
    check(requests.at(-1)?.forceRelay === true, 'The saved relay choice applies with WebRTC off');
    reset();
    flushSync(() => api.setWebRtcMode('turn'));
    setInput(get('peer-id') as HTMLInputElement, 'office-pc');
    click(get('connect'));
    check(!prompt() && get('hero-input-error')?.textContent?.includes('TURN'),
      'TURN only reports an incompatible custom ID before asking for credentials');
    setInput(get('peer-id') as HTMLInputElement, id);
    connect(deviceA);
    await waitFor(() => Boolean(get('gateway-token')));
    check(requests.length === 9, 'TURN only requires gateway authentication even with a saved WSS password');
    closePrompt();
    flushSync(() => api.setGatewayAuth(true));
    connect(deviceA);
    await waitFor(() => requests.length === 10);
    check(requests.at(-1)?.forceRelay === false && requests.at(-1)?.directWssUrl === 'wss://proxy.example/a',
      'A stale force-relay flag cannot override TURN only or change the WSS signaling endpoint');
    reset();
    flushSync(() => { api.setWebRtcMode('direct'); api.setGatewayAuth(false); });
    setInput(get('peer-id') as HTMLInputElement, 'office-pc');
    click(get('connect'));
    check(!prompt() && get('hero-input-error')?.textContent?.includes('WebRTC direct only'),
      'WebRTC direct only rejects custom IDs before requesting credentials');
    setInput(get('peer-id') as HTMLInputElement, id);
    connect(deviceA);
    await waitFor(() => requests.length === 11);
    check(!prompt() && requests.at(-1)?.forceRelay === false && requests.at(-1)?.directWssUrl === 'wss://proxy.example/a',
      'WebRTC direct only ignores stale relay flags and still supports WSS without gateway credentials');
    reset();
    flushSync(() => { api.profiles(second); api.setWebRtcMode('off'); api.setGatewayAuth(false); });
    connect(deviceA);
    check(Boolean(prompt()) && !(prompt()?.querySelector('[data-testid="password"]') as HTMLInputElement).value,
      'Changing the proxy path requires fresh credentials');
    closePrompt();
    flushSync(() => { api.profiles({ addresses: {} }); api.setGatewayAuth(true); api.setWindows(); });
    await waitFor(() => Boolean(get('desktop-password')) && Boolean(get('peer-id')));
    check(!document.querySelector('.rd-screen-clock'), 'Switching to Windows does not start the screen saver');
    check(!get('home-screensaver'), 'The Windows taskbar omits the screen saver button');
    const pin = () => get('desktop-password') as HTMLInputElement;
    const idField = get('peer-id') as HTMLInputElement;
    setInput(idField, id);
    setInput(pin(), 'desktop-only');
    idField.focus();
    await waitFor(() => Boolean(get('suggestion-files')));
    const fileButtons = [...document.querySelectorAll<HTMLElement>('[data-testid="suggestion-files"]')];
    check(fileButtons.length === 2 && fileButtons.every(button => {
      const row = button.closest('li')!;
      const name = row.querySelector('.rd-recent-name');
      const identifier = row.querySelector('.rd-recent-id');
      return name && identifier && identifier.textContent === '123 456 789' &&
        name.getBoundingClientRect().bottom <= identifier.getBoundingClientRect().top;
    }), 'Same-ID suggestions display the device name above the formatted ID');
    click(fileButtons.find(button => button.closest('li')?.querySelector('.rd-autocomplete-item')?.ariaLabel?.includes('b.example')));
    check(prompt() && pin().value === 'desktop-only', 'A file login on another server keeps the desktop password separate');
    closePrompt();
    check(pin().value === 'desktop-only', 'Canceling a file login preserves the same-target desktop draft');
    click(get('connect'));
    click(get('server-saved'));
    check(pin().value === '' && document.activeElement === pin() && !get('cancel-connect'),
      'Switching the server for a typed ID never sends its previous password');
    setInput(idField, '987001002');
    const remember = () => document.querySelector<HTMLInputElement>('input[name="rememberPassword"]')!;
    check(pin().type === 'password' && !remember().checked, 'New devices mask passwords and default to not remembering them');
    click(remember());
    click(remember());
    setInput(pin(), 'old-target-password');
    setInput(idField, '987001009');
    check(!remember().checked && !pin().value, 'Correcting the ID preserves the opt-out and removes the previous password');
    click(remember());
    check(!get('all-devices') && !get('home-subtab-bar'), 'Windows hides the device library entry and panel');
    setInput(pin(), 'manual-password');
    click(get('connect'));
    check(requests.at(-1)?.password === 'manual-password' && requests.at(-1)?.remember && !prompt(), 'Windows submits inline credentials');
    flushSync(() => api.configure('error', { code: 'PASSWORD_INVALID', stage: 'login', detail: 'Wrong password' }));
    await waitFor(() => document.activeElement === pin());
    check(!prompt() && pin().value === 'manual-password', 'Password rejection selects the existing inline draft');
    flushSync(() => api.configure('error', { code: 'UNREACHABLE', stage: 'transport', detail: 'Network unavailable' }));
    check(pin().value === 'manual-password', 'Network failure retains the draft');
    reset();
    flushSync(() => {
      api.setCurrentServer('');
      api.profiles({ addresses: {
        '["new.example.",21116,""]': 'wss://old.example',
        '["new.example",21116,""]': 'wss://other.example',
      } });
    });
    setInput(pin(), 'server-setup-draft');
    click(get('connect'));
    await waitFor(() => Boolean(get('id-server-modal')));
    click(get('id-server-modal')?.querySelector('[aria-label="Close"]'));
    check(pin().value === 'server-setup-draft', 'Canceling server setup keeps the same-target draft');

    const beforeSetup = requests.length;
    click(get('connect'));
    await waitFor(() => Boolean(get('id-server-modal')));
    setInput(get('id-server') as HTMLInputElement, 'new.example');
    const wss = get('settings-direct-wss-input') as HTMLInputElement;
    check(wss.value.includes('wss://old.example') && wss.value.includes('wss://other.example') &&
      get('id-server-modal')?.textContent?.includes('multiple saved WSS addresses'),
      'Conflicting aliases show both old proxies for correction');
    click(get('id-server-save'));
    check(get('id-server-modal') && requests.length === beforeSetup, 'No connection starts with an unresolved WSS conflict');
    setInput(get('settings-direct-wss-input') as HTMLInputElement, 'https://proxy.example/new/ws/id');
    click(get('id-server-save'));
    await waitFor(() => requests.length > beforeSetup);
    check(requests.length === beforeSetup + 1 && requests.at(-1)?.idServer === 'new.example' &&
      requests.at(-1)?.directWssUrl === 'wss://proxy.example/new' && requests.at(-1)?.password === 'server-setup-draft',
      'Initial Windows login uses the newly saved WSS route exactly once');
    reset();

    const target = get('hero-input-box')!;
    const targetTop = target.getBoundingClientRect().top;
    const passwordTop = pin().getBoundingClientRect().top;
    setInput(idField, 'Old favorites');
    const beforeSelection = requests.length;
    check(get('peer-autocomplete')?.querySelector('.rd-recent-name')?.textContent === legacyDeviceB.alias &&
      get('peer-autocomplete')?.querySelector('.rd-recent-id')?.textContent === '123 456 789',
      'Searching by alias displays both the alias and the matching ID');
    const suggestions = get('peer-autocomplete')!.getBoundingClientRect();
    check(target.getBoundingClientRect().top === targetTop && pin().getBoundingClientRect().top === passwordTop &&
      suggestions.height > 0 && suggestions.top - target.getBoundingClientRect().bottom === (matchMedia('(pointer: coarse)').matches ? 2 : -1),
      'Windows suggestions anchor to the ID without shifting either login field');
    const longName = get('peer-autocomplete')?.querySelector<HTMLElement>('.rd-recent-name');
    const fileButton = get('suggestion-files');
    check(longName?.title === legacyDeviceB.alias && longName.scrollWidth > longName.clientWidth &&
      getComputedStyle(longName).whiteSpace === 'nowrap' && getComputedStyle(longName).textOverflow === 'ellipsis' &&
      fileButton && fileButton.getBoundingClientRect().width >= 44,
      'Long device names stay on a single accessible line and preserve the file action hit target');
    const loginSurfaces = [target, pin().closest('.rd-desktop-password-row')!, get('peer-autocomplete')!];
    const backgrounds = () => loginSurfaces.map(element => getComputedStyle(element).backgroundColor);
    document.documentElement.dataset.theme = 'light';
    const light = backgrounds();
    document.documentElement.dataset.theme = 'dark';
    await Promise.all(loginSurfaces.flatMap(element => element.getAnimations().map(animation => animation.finished)));
    check(backgrounds().every((color, index) => color !== light[index]),
      'Windows target, password and suggestions all respond to theme changes');
    delete document.documentElement.dataset.theme;
    idField.focus();
    flushSync(() => idField.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    get('connect')!.focus();
    click(get('connect'));
    check(requests.length === beforeSelection && !get('peer-autocomplete') && idField.value.replace(/\s/g, '') === deviceB.peerId,
      'Clicking the login arrow after highlighting a suggestion selects its ID without submitting the search query');
    check(api.currentServer === 'new.example' && !remember().checked,
      'Picking another device neither changes the default server nor carries over permission to save a password');
    check(document.querySelector('.rd-connection-heading h1')?.textContent === legacyDeviceB.alias,
      'Windows login keeps the selected device alias as its heading');
    check(document.activeElement === pin() && pin().value === '', 'History selection focuses a fresh password for the new target');
    click(get('connect'));
    check(requests.length === beforeSelection + 1 && requests.at(-1)?.peerId === deviceB.peerId &&
      requests.at(-1)?.idServer === deviceB.idServer, 'The login arrow connects once to the selected device and server');
    reset();
    click(get('mode-direct'));
    const hostInput = get('host') as HTMLInputElement;
    setInput(hostInput, 'Direct PC');
    click(document.querySelector('#rd-peer-suggestions button'));
    check(hostInput.value === directDevice.host, 'Direct history restores the selected host');
    const windowsPort = get('port') as HTMLInputElement;
    setInput(windowsPort, '-22');
    check(windowsPort.value === directDevice.port, 'A signed port does not change the selected Windows target');
    check(pin().type === 'password' && pin().value === '' && /^•+$/.test(pin().placeholder),
      'A saved device displays only a fixed mask without filling its password into the input');
    check(!pin().readOnly, 'A saved password can be replaced directly in the masked field');
    setInput(pin(), 'replacement-password');
    click(get('connect'));
    check(requests.at(-1)?.password === 'replacement-password', 'A typed password takes precedence over the saved credential');
    reset();
    setInput(pin(), '');
    click(remember());
    const beforeDirect = requests.length;
    click(get('connect'));
    await waitFor(() => requests.length === beforeDirect + 1);
    check(requests.at(-1)?.password === 'direct-password' && requests.at(-1)?.remember === false,
      'The arrow reuses the saved credential and honors opting out of remembering it');
    check(get('cancel-connect')?.closest('.rd-desktop-password-row') && !document.querySelector('.rd-connection-status'),
      'Windows shows the connection action inline and omits the status row');
    click(get('cancel-connect'));
    check(Boolean(get('connect')), 'Canceling restores the login arrow');
    flushSync(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    check(!document.querySelector('.rd-screen-clock'), 'Escape cannot accidentally start the screen saver');
    click(get('mobile-open-settings'));
    await waitFor(() => Boolean(get('settings-tab-general')));
    click(get('settings-tab-general'));
    check(get('settings-home-style')?.closest('details') === null, 'Home style is directly visible');
    click(get('settings-home-style'));
    const menu = document.querySelector('.adaptive-select-menu[role="listbox"]');
    check(menu?.getAttribute('data-home-overlay') === 'windows', 'The settings menu retains its Windows style outside the window');
    const escape = () => flushSync(() => document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    ));
    escape();
    check(!menu?.isConnected && document.activeElement === get('settings-home-style'),
      'Escape dismisses the menu and returns focus to its control inside settings');
    click(get('settings-system-style'));
    escape();
    check(document.activeElement === get('settings-system-style'), 'Escape collapses Wallpaper before leaving settings');
    escape();
    await waitFor(() => document.activeElement === get('mobile-open-settings'));
    flushSync(() => api.configure('live'));
    check(Boolean(document.querySelector('[data-home-style="classic"]')), 'Live session management uses the classic shell');
    check(inlineStatus()?.contains(get('disconnect')) && inlineStatus()?.contains(get('status')),
      'Active connection status and disconnect appear below the form');
    const beforeSwitch = requests.length;
    const beforeDisconnect = disconnects;
    const oldServer = api.currentServer;
    connect(deviceB);
    check(get('confirm-action-dialog')?.textContent?.includes('Same device ID') &&
      !get('confirm-action-dialog')?.textContent?.includes(deviceB.idServer!), 'Switching warns about a matching ID without listing server addresses');
    click(get('confirm-action-dialog')?.querySelector('footer button'));
    check(api.phase === 'live' && api.currentServer === oldServer && requests.length === beforeSwitch,
      'Canceling the switch keeps the original session and preferences');
    connect(deviceB);
    click(get('confirm-action-submit'));
    check(Boolean(prompt()) && api.phase === 'live', 'The original session stays connected through credential entry');
    closePrompt();
    check(api.phase === 'live' && api.currentServer === oldServer && requests.length === beforeSwitch && disconnects === beforeDisconnect,
      'Canceling credentials leaves the original session untouched');
    connect(deviceB);
    click(get('confirm-action-submit'));
    click(get('password-confirm-connect'));
    check(api.phase === 'connecting' && disconnects === beforeDisconnect + 1 &&
      requests.length === beforeSwitch + 1 && requests.at(-1)?.idServer === deviceB.idServer,
      'The confirmed switch submits the selected device once');
    reset();
    flushSync(() => api.setWindows(false));
    click(get('mode-direct'));
    setInput(get('host') as HTMLInputElement, '192.0.2.8');
    const port = get('port') as HTMLInputElement;
    setInput(port, '22');
    for (const value of ['99x', '+80', '1.5', '1e3', '12 34', '端口']) {
      setInput(port, value);
      check(port.value === '22', 'A non-digit edit must keep the previous port');
    }
    setInput(port, '');
    check(port.value === '', 'The user can clear the port to use the default');
    setInput(port, '65536');
    click(get('connect'));
    check(!prompt() && document.activeElement === port && port.getAttribute('aria-invalid') === 'true',
      'An out-of-range numeric port blocks authentication and focuses the port');
    setInput(port, '00022');
    click(get('connect'));
    check(prompt()?.textContent?.includes('192.0.2.8:22'), 'The prompt shows the normalized port');
    click(get('password-confirm-connect'));
    check(requests.at(-1)?.port === '22', 'The normalized port is sent to the gateway');
    reset();
    const host = get('host') as HTMLInputElement;
    const paste = (text: string) => {
      host.select();
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', text);
      flushSync(() => host.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })));
    };
    paste('[2001:db8::12]:23456');
    check(host.value === '2001:db8::12' && port.value === '23456', 'A pasted IPv6 address separates its port');
    setInput(port, '24567');
    click(get('connect'));
    click(get('password-confirm-connect'));
    check(requests.at(-1)?.host === '2001:db8::12' && requests.at(-1)?.port === '24567',
      'Editing the port after pasting sends only the edited value');
    reset();
    setInput(host, 'pc.example:99999');
    click(get('connect'));
    check(!prompt() && document.activeElement === host && host.getAttribute('aria-invalid') === 'true',
      'An invalid inline port focuses the field containing it');
    click(findCard(deviceB)?.querySelector('[data-testid="device-menu-btn"]'));
    click(get('device-menu-remove'));
    const removal = get('device-remove-dialog')?.textContent;
    check(removal?.includes('123 456 789') && !removal.includes(deviceB.idServer!), 'Removal identifies the device without its server');
    click(get('device-remove-confirm'));
    check(api.saved.devices.some(device => device.key === deviceA.key) && !api.saved.devices.some(device => device.key === deviceB.key),
      'Removing a same-ID history entry keeps the other device');

    flushSync(() => api.saved.resetVault());
    check(!get('screen-lock-now'), 'A home without a screen password has no lock button');
    const beforeVaultSetup = requests.length;
    setInput(get('host') as HTMLInputElement, '192.0.2.44');
    setInput(get('port') as HTMLInputElement, '21118');
    click(get('connect'));
    const devicePassword = () => get('password') as HTMLInputElement;
    const rememberOption = () => get('remember-password') as HTMLInputElement;
    setInput(devicePassword(), 'typed-device-password');
    check(rememberOption().closest('label')?.textContent?.trim() === 'Remember password' && !rememberOption().checked,
      'Classic login offers the same unchecked remember option before vault setup');
    click(rememberOption());
    check(get('vault-confirm-password') && get('vault-modal')?.contains(document.activeElement),
      'Remembering a password opens and focuses vault setup');
    escape();
    check(!get('vault-modal') && !rememberOption().checked && devicePassword().value === 'typed-device-password' &&
      api.saved.vaultStatus === 'unconfigured', 'Canceling setup keeps the device password without remembering it');
    click(rememberOption());
    setInput(get('vault-password') as HTMLInputElement, 'new-fixture-master');
    setInput(get('vault-confirm-password') as HTMLInputElement, 'new-fixture-master');
    click(get('vault-submit'));
    await waitFor(() => api.saved.vaultStatus === 'unlocked' && !get('vault-modal'));
    check(rememberOption().checked && devicePassword().value === 'typed-device-password' &&
      requests.length === beforeVaultSetup && api.saved.savedPasswordKeys.size === 0,
      'Setup restores the checked prompt without connecting or saving a password early');
    click(get('password-confirm-connect'));
    const request = requests.at(-1);
    check(requests.length === beforeVaultSetup + 1 && request?.host === '192.0.2.44' && request.port === '21118' &&
      request.password === 'typed-device-password' && request.remember, 'Explicit confirmation submits the original target and credentials once');
    result.status = 'passed';
  } finally {
    flushSync(() => root.unmount());
    mount.remove();
  }
}
void run().catch(error => { result.error = String(error); result.status = 'failed'; });
