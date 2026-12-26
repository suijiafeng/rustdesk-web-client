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
  let failManifest = false;
  let failWorker = false;
  let probes = 0;
  let completed = 0;
  let workerChecks = 0;
  const messages: { type: string; build: string; keepBuild?: string }[] = [];
  const waiting = Object.assign(new EventTarget(), {
    state: 'installed', postMessage: (message: typeof messages[number]) => messages.push(message),
  });
  const worker = Object.assign(new EventTarget(), {
    waiting: waiting as typeof waiting | null,
    installing: null as typeof waiting | null,
    active: null as typeof waiting | null,
    async update() { workerChecks++; if (failWorker) throw new Error('Synthetic worker check failure'); },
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
    if (failManifest) throw new TypeError('Synthetic manifest failure');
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
  const manualTheme = (window as Window & { manualUpdateTheme?: string }).manualUpdateTheme;
  if (manualTheme) {
    // A fresh probe and an already active, verified exact build can affirm "latest".
    worker.active = waiting;
    worker.waiting = null;
    waiting.state = 'activated';
    workers.dispatchEvent(Object.assign(new Event('message'), {
      source: waiting, data: { type: 'CLIENT_RELEASE', release: initial },
    }));
    render('idle');
    click('mobile-open-settings');
    click('settings-tab-about');
    check(!get('about-pwa-check-result'), 'Automatic probe must not create manual check feedback');
    await waitFor(() => document.documentElement.dataset.theme === manualTheme, 'Requested theme applies to About');
    const button = get('about-pwa-check-btn') as HTMLButtonElement;
    const feedback = () => get('about-pwa-check-result')?.textContent;
    const manual = async (expected: string) => {
      click('about-pwa-check-btn');
      await waitFor(() => !button.disabled && feedback() === expected, 'Manual update result: ' + expected);
      check(get('about-pwa-check-result')?.getAttribute('role') === 'status', 'Manual result announces inline');
    };
    const fit = (id: string, touch = false) => {
      const element = get(id)!;
      check(element, 'Missing ' + id);
      const rect = element.getBoundingClientRect();
      check(rect.x >= 0 && rect.right <= window.innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1,
        id + ' must wrap inside the viewport: ' + JSON.stringify({ x: rect.x, right: rect.right, scroll: element.scrollWidth, client: element.clientWidth }));
      if (touch) check(rect.width >= 44 && rect.height >= 44, id + ' must retain a 44px target');
    };
    const checkVersionRow = () => {
      const row = get('about-app-version')!.closest('.rd-info-row')!;
      check(row.scrollWidth <= row.clientWidth + 1, 'Long About feedback fits its row');
      fit('about-app-version');
      fit('about-pwa-check-btn', true);
      const action = get('about-pwa-update-btn');
      if (action) fit('about-pwa-update-btn', true);
    };
    await manual('已是最新版');
    failManifest = true;
    await manual('检查更新失败');
    failManifest = false;
    await manual('已是最新版');
    failWorker = true;
    await manual('检查更新失败');
    failWorker = false;
    await manual('已是最新版');
    worker.installing = Object.assign(new EventTarget(), { state: 'installing', postMessage: (message: typeof messages[number]) => messages.push(message) });
    await manual('暂无法确认最新版本');
    worker.installing = null;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    await manual('检查更新失败');
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    await manual('已是最新版');

    release = { ...initial, build: 'Rebuilt22', builtAt: initial.builtAt + 1 };
    await manual('发现同版本新构建');
    check(!get('about-pwa-update-btn'), 'Unverified same-version rebuild must not expose update action');
    const longVersion = nextVersion(1) + '-rc.' + 'long-release-identifier' + '-release-candidate' + '+build.123';
    check(longVersion.length <= 64, 'Use a valid long release identifier');
    release = { build: 'LongBuild', version: longVersion, builtAt: initial.builtAt + 2 };
    click('about-pwa-check-btn');
    await waitFor(() => !button.disabled && get('about-app-version')?.closest('.rd-info-row')?.textContent?.includes(longVersion) === true,
      'Preparing a distinct new version');
    check(!get('about-pwa-update-btn'), 'Preparing is not ready');
    checkVersionRow();
    const deferred = Object.assign(new EventTarget(), {
      state: 'installing', postMessage: (message: typeof messages[number]) => messages.push(message),
    });
    worker.installing = deferred;
    worker.dispatchEvent(new Event('updatefound'));
    workers.dispatchEvent(Object.assign(new Event('message'), {
      source: deferred, data: { type: 'RELEASE_DEFERRED', release },
    }));
    await waitFor(() => get('about-app-version')?.closest('.rd-info-row')?.textContent?.includes('旧版页面仍在使用') === true,
      'A safety-deferred download is distinguished in About');
    click('mobile-settings-back');
    check(!get('update-notice'), 'Safety deferral is not a homepage failure');
    click('mobile-open-settings');
    click('settings-tab-about');
    worker.installing = null;
    deferred.state = 'redundant';
    deferred.dispatchEvent(new Event('statechange'));
    const next = Object.assign(new EventTarget(), { state: 'installed', postMessage: (message: typeof messages[number]) => messages.push(message) });
    worker.waiting = next;
    workers.dispatchEvent(Object.assign(new Event('message'), {
      source: next, data: { type: 'CLIENT_RELEASE', release },
    }));
    await waitFor(() => Boolean(get('about-pwa-update-btn')), 'Ready new version action');
    check(get('about-pwa-update-btn')!.textContent?.includes(longVersion), 'Action retains the entire release label');
    checkVersionRow();
    workers.dispatchEvent(Object.assign(new Event('message'), {
      source: next, data: { type: 'RELEASE_INCOMPLETE' },
    }));
    await waitFor(() => !get('about-pwa-update-btn') && get('about-app-version')?.closest('.rd-info-row')?.textContent?.includes('新版下载未完成') === true,
      'Incomplete release has its own notice');
    checkVersionRow();
    workers.dispatchEvent(Object.assign(new Event('message'), {
      source: next, data: { type: 'CLIENT_RELEASE', release },
    }));
    await waitFor(() => Boolean(get('about-pwa-update-btn')), 'Recovered release');
    click('mobile-settings-back');
    check(!get('update-notice'), 'A routine ready update is silent at home');
    workers.dispatchEvent(Object.assign(new Event('message'), {
      source: next, data: { type: 'RELEASE_INCOMPLETE' },
    }));
    await waitFor(() => Boolean(get('update-retry-download')), 'Only an actionable download failure appears at home');
    fit('update-notice');
    fit('update-retry-download', true);
    fit('update-later', true);
    click('update-later');
    check(!get('update-notice'), 'Later dismisses the failed build without forcing a reload');
    result.status = 'passed';
    return;
  }

  check(!messages.at(-1)?.keepBuild, 'A normal browser tab must not pin the site');
  window.dispatchEvent(new Event('appinstalled'));
  check(messages.at(-1)?.keepBuild === initial.build, 'Installing from a tab should retain the running build');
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
    await new Promise(resolve => setTimeout(resolve, 2_250));
    check(!messages.some(message => message.type === 'SKIP_WAITING' && message.build === 'Second02'), `Busy mode ${mode} must not auto-activate`);
  }
  for (const windows of [true, false]) {
    render('idle', windows);
    check(!get('update-notice'), 'A verified update does not interrupt the idle home');
    check(Boolean(document.querySelector('.rd-desktop-home')) === windows, 'Unexpected home layout');
    click('mobile-open-settings');
    click('settings-tab-about');
    const action = get('about-pwa-update-btn')!;
    check(action.textContent?.includes(nextVersion(1)), 'A stale manifest must not hide the waiting release in About');
    check(action.scrollWidth <= action.clientWidth, 'Update actions must fit the phone viewport');
    click('mobile-settings-back');
  }
  render('idle', true);
  const password = get('desktop-password') as HTMLInputElement;
  check(password, 'Inline password field is needed for draft safety regression');
  password.value = 'synthetic-unsaved-password';
  await new Promise(resolve => setTimeout(resolve, 2_500));
  check(password.value === 'synthetic-unsaved-password' && !messages.some(message => message.type === 'SKIP_WAITING' && message.build === 'Second02'), 'Unsaved password blocks automatic update');
  password.value = '';
  render('idle');
  click('mobile-open-settings');
  click('settings-tab-about');
  click('about-pwa-later-btn');
  check(!get('about-pwa-later-btn'), 'Later applies to the current build');
  click('mobile-settings-back');
  const beforeDismissedProbe = completed;
  window.dispatchEvent(new Event('online'));
  await waitFor(() => completed > beforeDismissedProbe, 'Recheck the dismissed release');
  await new Promise(resolve => setTimeout(resolve, 2_250));
  check(!get('update-notice') && !messages.some(message => message.type === 'SKIP_WAITING' && message.build === 'Second02'),
    'Rechecking the same release must respect Later and never auto-apply');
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
  await waitFor(() => workerChecks > previousChecks, 'Waiting workers must not block subsequent updates');
  check(!get('update-notice'), 'Background preparation is quiet');
  click('mobile-open-settings');
  click('settings-tab-about');
  await waitFor(() => get('about-app-version')?.closest('.rd-info-row')?.textContent?.includes('正在准备新版') === true,
    'Preparing state remains visible in About');
  check(!get('about-pwa-update-btn'), 'A manifest and a different waiting worker are not a ready update');
  let failSelection = true;
  const next = Object.assign(new EventTarget(), {
    state: 'installing',
    postMessage(message: typeof messages[number], ports: MessagePort[] = []) {
      if (message.type === 'USE_RELEASE') {
        ports[0].postMessage(failSelection ? { error: true } : { build: message.build });
      }
      return messages.push(message);
    },
  });
  worker.installing = next;
  worker.dispatchEvent(new Event('updatefound'));
  check(!get('about-pwa-update-btn'), 'About also waits for a complete install');
  worker.installing = null;
  worker.waiting = next;
  next.state = 'installed';
  next.dispatchEvent(new Event('statechange'));
  check(!get('about-pwa-update-btn'), 'Installation without a build confirmation is not enough');
  workers.dispatchEvent(Object.assign(new Event('message'), {
    source: next, data: { type: 'CLIENT_RELEASE', release },
  }));
  await waitFor(() => Boolean(get('about-pwa-update-btn')?.textContent?.includes(nextVersion(2)) && get('about-pwa-later-btn')),
    'A different build resets Later and can be inspected in About');
  check(!messages.some(message => message.build === 'Third003'), 'A short idle grace period avoids interrupting interaction');
  click('about-pwa-update-btn');
  check(messages.at(-1)?.build === 'Third003' && messages.at(-1)?.type === 'SKIP_WAITING',
    'Manual upgrade targets the latest worker');
  check(get('about-pwa-update-btn')?.textContent?.includes('更新中…'), 'Wait for activation before refreshing');
  render('live');
  worker.waiting = null;
  worker.active = next;
  next.state = 'activated';
  next.dispatchEvent(new Event('statechange'));
  workers.dispatchEvent(new Event('controllerchange'));
  await new Promise(resolve => setTimeout(resolve, 0));
  render('idle');
  check(get('about-pwa-update-btn')?.textContent?.includes('立即更新'), 'A session started during activation cancels the reload');
  check(!messages.some(message => message.type === 'USE_RELEASE'), 'A canceled update must not switch the startup cache');
  click('mobile-settings-back');
  check(!get('update-notice'), 'Normal ready status remains quiet on home');
  await waitFor(() => get('update-now')?.textContent === '重试', 'Idle home must automatically retry after the interrupted activation, and a failed selection must allow manual retry');
  check(get('update-notice')?.textContent?.includes('更新失败'), 'Failed switch must not look like a fresh offer');
  const attempts = messages.filter(message => message.type === 'USE_RELEASE').length;
  await new Promise(resolve => setTimeout(resolve, 2_250));
  check(messages.filter(message => message.type === 'USE_RELEASE').length === attempts, 'Failed apply must not auto-loop');
  failSelection = false;
  history.replaceState(null, '', '/?keep=1#section');
  click('update-now');
}

if (location.search.includes('_rd_build')) {
  result.status = location.search === '?keep=1&_rd_build=Third003' && location.hash === '#section' ? 'passed' : 'failed';
} else {
  void run().catch(error => { result.error = String(error); result.status = 'failed'; });
}
