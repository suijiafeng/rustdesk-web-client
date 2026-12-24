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

function Fixture({ mode, windows }: { mode: Mode; windows: boolean }) {
  const preferences = usePreferences(true);
  const savedDevices = useSavedDevices();
  const phase = mode === 'live' || mode === 'connecting' || mode === 'error' ? mode : 'idle';
  return <RustDeskShell
    preferences={{ ...preferences, locale: 'zh', homeStyle: windows ? 'windows' : 'classic' }}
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
  const render = (mode: Mode, windows = false) => flushSync(() => root.render(<Fixture mode={mode} windows={windows} />));
  // Match the production entry convention without loading a second script.
  document.querySelector('script[type="module"]')!.setAttribute('src', '/assets/index-Initial1.js');
  const initial = { build: 'Initial1', version: __APP_VERSION__, builtAt: Date.parse(__APP_BUILD_TIME__) };
  const nextVersion = (increment: number) => {
    const [major, minor, patch] = initial.version.split(/[.+-]/);
    return `${major}.${minor}.${Number(patch) + increment}`;
  };
  let release = initial;
  let probes = 0;
  let completed = 0;
  let workerChecks = 0;
  const messages: { type: string; build: string }[] = [];
  const waiting = Object.assign(new EventTarget(), {
    state: 'installed', postMessage: (message: typeof messages[number]) => messages.push(message),
  });
  const worker = Object.assign(new EventTarget(), {
    waiting,
    async update() { workerChecks++; },
  });
  const workers = Object.assign(new EventTarget(), {
    async register(path: string, options: RegistrationOptions) {
      check(path === '/sw.js' && options.updateViaCache === 'none', 'Worker must bypass its HTTP cache');
      return worker;
    },
  });
  Object.defineProperty(navigator, 'serviceWorker', { value: workers });
  window.fetch = async input => {
    if (!String(input).startsWith('/version.json?_rd_check=')) return new Response(null, { status: 404 });
    probes++;
    const response = Response.json(release);
    const read = response.json.bind(response);
    response.json = async () => {
      const value = await read();
      completed++;
      return value;
    };
    return response;
  };
  render('live');
  initPwa();
  initPwa();
  await waitFor(() => completed > 0 && messages.some(message => message.type === 'GET_RELEASE'),
    'Initial probe or worker handshake did not start');
  check(probes === 1, `Initialization must start just one probe, got ${probes}`);
  render('idle');
  check(!get('update-notice'), 'Current page must not prompt for its own worker');
  render('live');
  // The new worker is ready, but the CDN still serves a valid HTTP 200 for the old build.
  workers.dispatchEvent(Object.assign(new Event('message'), {
    source: waiting, data: { type: 'CLIENT_RELEASE', release: { build: 'Second02', version: nextVersion(1), builtAt: initial.builtAt + 1 } },
  }));
  window.dispatchEvent(new Event('online'));
  await waitFor(() => completed === 2, 'Reconnect must trigger a fresh manifest check');
  workers.dispatchEvent(new Event('controllerchange'));
  for (const mode of ['live', 'connecting', 'homeFiles', 'desktopFiles', 'retry', 'resuming'] as const) {
    render(mode);
    check(!get('update-notice'), `Busy mode ${mode} must not offer a reload`);
  }
  for (const windows of [true, false]) {
    render('idle', windows);
    const bar = get('update-notice')!;
    check(bar.textContent?.includes('发现新版本 ' + nextVersion(1)), 'A stale manifest must not hide the waiting release');
    check(bar.scrollWidth <= bar.clientWidth, 'Update actions must fit the phone viewport');
    check(Boolean(bar.closest('.rd-desktop-home')) === windows, 'Unexpected home layout');
  }
  click('update-later');
  window.dispatchEvent(new Event('online'));
  await waitFor(() => completed === 3, 'Recheck the dismissed release');
  check(!get('update-notice'), 'Rechecking the same release must respect Later');
  click('mobile-open-settings');
  click('settings-tab-about');
  check(get('about-pwa-update-btn')?.textContent?.includes(nextVersion(1)), 'About keeps the dismissed update');
  render('desktopFiles');
  check(!get('about-pwa-update-btn'), 'About also guards file transfers');
  render('idle');
  click('mobile-settings-back');
  const previousChecks = workerChecks;
  release = { build: 'Third003', version: nextVersion(2), builtAt: initial.builtAt + 2 };
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  await waitFor(() => Boolean(get('update-notice')?.textContent?.includes(nextVersion(2))),
    'A new build must prompt after Later');
  check(workerChecks === previousChecks + 1, 'Waiting workers must not block subsequent updates');
  check(!messages.some(message => message.build === 'Third003'), 'No automatic activation of a newer build');
  click('update-now');
  check(messages.at(-1)?.build === 'Third003' && messages.at(-1)?.type === 'SKIP_WAITING',
    'Manual upgrade targets the latest worker');
  check(get('update-now')?.textContent === '更新中…', 'Wait for activation before refreshing');
  render('live');
  waiting.state = 'activated';
  waiting.dispatchEvent(new Event('statechange'));
  workers.dispatchEvent(new Event('controllerchange'));
  await new Promise(resolve => setTimeout(resolve, 0));
  render('idle');
  check(get('update-now')?.textContent === '更新并刷新', 'A session started during activation cancels the reload');
  history.replaceState(null, '', '/?keep=1#section');
  click('update-now');
}

if (location.search.includes('_rd_build')) {
  result.status = location.search === '?keep=1&_rd_build=Third003' && location.hash === '#section' ? 'passed' : 'failed';
} else {
  void run().catch(error => { result.error = String(error); result.status = 'failed'; });
}
