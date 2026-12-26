import '../../src/index.css';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { RustDeskShell } from '../../src/components/RustDeskShell';
import { usePreferences } from '../../src/hooks/usePreferences';
import { useSavedDevices } from '../../src/hooks/useSavedDevices';
import { initPwa } from '../../src/lib/pwa';
import type { ConnectionPhase } from '../../src/types';

const result = { status: 'running', error: '' };
Object.assign(window, { updatesResult: result });
const get = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function check(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}
async function waitFor(condition: () => boolean, message: string) {
  for (let i = 0; i < 150; i++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(message);
}
const click = (id: string) => flushSync(() => get(id)!.click());
const noFiles = () => { throw new Error('Unexpected connection'); };
type Mode = ConnectionPhase | 'homeFiles' | 'desktopFiles' | 'retry' | 'resuming';

function Fixture({ mode, windows, locale }: { mode: Mode; windows: boolean; locale: 'zh' | 'en' }) {
  const preferences = usePreferences(true);
  const savedDevices = useSavedDevices();
  const phase = mode === 'live' || mode === 'connecting' || mode === 'error' ? mode : 'idle';
  return <RustDeskShell
    preferences={{ ...preferences, locale, homeStyle: windows ? 'windows' : 'classic' }}
    savedDevices={savedDevices}
    isDesktop={false} isTouchLayout
    gateway={{
      liveTarget: undefined, gatewayHealth: { status: 'disabled', refresh() {} },
      autoReconnect: mode === 'retry' ? { secondsLeft: 1, attempt: 1, maxAttempts: 3, waitingForNetwork: false, waitingForFocus: false } : null,
      cancelAutoReconnect() {}, releasedTarget: null, dismissReleasedTarget() {},
      async connectSession() {}, disconnect() {}, handleDismissError() {}, rejectGatewayToken() {},
    }}
    connection={{
      phase, resuming: mode === 'resuming', authRequired: false,
      detail: '', sessionWarning: null, gatewayTokenNeedsInput: false,
    }}
    files={{
      homeSession: mode === 'homeFiles' ? noFiles : null, setHomeSession() {},
      desktopConnection: mode === 'desktopFiles' ? noFiles : null, requestSwitch() {},
    }}
    onUpdateDisplayPrefs={() => {}} onResetDefaults={() => {}} onClose={() => {}}
  />;
}

async function run() {
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  const render = (mode: Mode, windows = false, locale: 'zh' | 'en' = 'zh') =>
    flushSync(() => root.render(<Fixture mode={mode} windows={windows} locale={locale} />));
  document.querySelector('script[type="module"]')!.setAttribute('src', '/assets/index-Initial1.js');
  const messages: { type: string; pageBuild: string }[] = [];
  let registrations = 0;
  let probes = 0;
  const active = { postMessage: (message: typeof messages[number]) => messages.push(message) };
  const registration = { active, waiting: null };
  const workers = Object.assign(new EventTarget(), {
    async getRegistration() { return undefined; },
    async register(path: string, options: RegistrationOptions) {
      registrations++;
      check(path === '/sw.js' && options.updateViaCache === 'none', 'Worker must bypass its HTTP cache');
      return registration;
    },
  });
  Object.defineProperty(navigator, 'serviceWorker', { value: workers });
  const fetch = window.fetch.bind(window);
  window.fetch = (input, options) => {
    if (String(input).includes('/version.json')) probes++;
    return fetch(input, options);
  };
  render('idle');
  initPwa();
  initPwa();
  await waitFor(() => messages.length === 1, 'Initial worker handshake');
  check(registrations === 1 && messages[0].pageBuild === 'Initial1', 'Retain exact running build once');
  const theme = (window as Window & { manualUpdateTheme?: string }).manualUpdateTheme;
  if (theme) await waitFor(() => document.documentElement.dataset.theme === theme, 'Requested theme');
  for (const locale of ['zh', 'en'] as const) {
    for (const windows of [true, false]) {
      render('idle', windows, locale);
      click('mobile-open-settings');
      click('settings-tab-about');
      const refresh = get('about-pwa-refresh-btn') as HTMLButtonElement;
      check(refresh && !refresh.disabled, 'Idle About offers refresh');
      check(refresh.textContent?.includes(locale === 'zh' ? '刷新' : 'Refresh'), 'Localized refresh label');
      check(get('about-app-build-time'), 'Exact build time remains visible');
      const version = get('about-app-version')!;
      const row = version.closest('.rd-info-row')!;
      // Worst-case long prerelease label without changing the release build.
      version.textContent = '123.456.789-rc.long-release-candidate-identifier+build.123456789';
      for (const el of [version, refresh]) {
        const rect = el.getBoundingClientRect();
        check(rect.x >= 0 && rect.right <= window.innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1, 'Version and refresh fit the viewport');
      }
      check(row.scrollWidth <= row.clientWidth + 1, 'Version row wraps');
      const rect = refresh.getBoundingClientRect();
      check(rect.width >= 44 && rect.height >= 44, 'Refresh retains 44px touch target');
      click('mobile-settings-back');
    }
  }
  render('idle');
  click('mobile-open-settings');
  click('settings-tab-about');
  for (const mode of ['live', 'connecting', 'homeFiles', 'desktopFiles', 'retry', 'resuming'] as const) {
    render(mode);
    check((get('about-pwa-refresh-btn') as HTMLButtonElement | null)?.disabled !== false,
      'Busy mode must not permit refresh: ' + mode);
    workers.dispatchEvent(new Event('controllerchange'));
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('focus'));
    check(!get('update-notice'), 'No interruption during ' + mode);
  }
  render('idle');
  check(!(get('about-pwa-refresh-btn') as HTMLButtonElement).disabled, 'Refresh re-enabled after work completes');
  click('mobile-settings-back');
  render('idle', true);
  const password = get('desktop-password') as HTMLInputElement;
  check(password, 'Draft input exists');
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(password, 'synthetic-unsaved-password');
  flushSync(() => password.dispatchEvent(new Event('input', { bubbles: true })));
  workers.dispatchEvent(new Event('controllerchange'));
  window.dispatchEvent(new Event('online'));
  window.dispatchEvent(new Event('focus'));
  await new Promise(resolve => setTimeout(resolve, 2250));
  check(password.value === 'synthetic-unsaved-password', 'Controller changes must never replace an unsent password or reload the document');
  // Editing a target while connected creates a draft held by the shell.
  render('live', true);
  const target = get('peer-id') as HTMLInputElement;
  setter.call(target, '123456789');
  flushSync(() => target.dispatchEvent(new Event('input', { bubbles: true })));
  render('idle', true);
  click('mobile-open-settings');
  click('settings-tab-about');
  check((get('about-pwa-refresh-btn') as HTMLButtonElement).disabled, 'Retained connection draft blocks Refresh');
  check(probes === 0 && registrations === 1 && messages.every(message => message.type === 'GET_RELEASE'),
    'No polling, activation commands or background reloads');
  result.status = 'passed';
}
void run().catch(error => { result.error = String(error); result.status = 'failed'; });
