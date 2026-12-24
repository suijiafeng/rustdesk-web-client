import type { ClientRelease } from './clientRelease';
import { activateClientUpdate, selectClientUpdate, updateUrl, watchClientUpdates } from './clientUpdates';
import { recordIssue } from './errorLog';
import { detectCoarsePointer } from './inputIsolation';
import { persistUiPreferences, readUiPreferences } from './legacyStorage';
import { useSyncExternalStore, type MouseEvent } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export type PwaOrientationMode = 'landscape' | 'portrait' | 'system';

interface PwaOrientation {
  mode: PwaOrientationMode;
  status: 'ready' | 'pending' | 'unsupported' | 'failed' | 'unsaved';
}

export interface PwaState {
  isStandalone: boolean;
  canInstall: boolean;
  isIosInstallable: boolean;
  update: (ClientRelease & { dismissed: boolean; worker?: ServiceWorker }) | null;
  updateStatus: 'idle' | 'applying' | 'failed' | 'updated';
  orientation: PwaOrientation | null;
}

const listeners = new Set<() => void>();
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let dismissedBuild: string | undefined;
let initialized = false;

function detectStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    nav.standalone === true
  );
}

// 2.1.3 can serve the newly deployed HTML before its replacement worker
// has installed. Ask that controller for its own cached page before mounting.
export async function restoreLegacyPwa(): Promise<boolean> {
  if (!detectStandalone() || !navigator.serviceWorker?.controller) return false;
  try {
    const names = await caches.keys();
    if (names.includes('rd-web-selection') && await caches.match('/selected-shell', { cacheName: 'rd-web-selection' })) {
      return false;
    }
    for (const name of names) {
      if (!/^rd-web-shell-[a-f0-9]{64}$/.test(name)) continue;
      if (await caches.match('/.rd-shell-state', { cacheName: name })) continue;
      const page = await caches.match('/', { cacheName: name });
      const html = await page?.text();
      const entry = html?.match(/src="(\/assets\/index-([\w-]{8,64})\.js)"/);
      if (!entry || !html?.includes('/theme-bootstrap.js?v=3') || !await caches.match(entry[1], { cacheName: name })) continue;
      if (document.querySelector('script[type="module"]')?.getAttribute('src') === entry[1]) return false;
      if (window.__rdStartupHealth?.failedBuild === entry[2]) return false;
      window.location.replace(updateUrl(window.location.href, entry[2]));
      return true;
    }
  } catch (error) {
    void recordIssue('logPwa', error, 'warning');
  }
  return false;
}

function detectIosSafari(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const isIos = /iP(hone|ad|od)/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isWebKit = /WebKit/i.test(ua);
  const isOtherIosBrowser = /CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
  return isIos && isWebKit && !isOtherIosBrowser;
}

let state: PwaState = {
  isStandalone: detectStandalone(),
  canInstall: false,
  isIosInstallable: !detectStandalone() && detectIosSafari(),
  update: null,
  updateStatus: 'idle',
  orientation: null,
};

function updateState(patch: Partial<PwaState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

// The lock belongs to the installed app, so opening a menu or ending a remote
// session never releases it. Only a confirmed user choice changes the preference.
export async function setPwaOrientation(mode: PwaOrientationMode, save = true): Promise<void> {
  const previous = state.orientation;
  if (!previous || previous.status === 'pending' || previous.status === 'unsupported') return;
  const request: PwaOrientation = { mode: previous.mode, status: 'pending' };
  updateState({ orientation: request });
  try {
    if (mode === 'system') {
      if (previous.mode !== 'system') window.screen.orientation.unlock();
    } else {
      await window.screen.orientation.lock(mode === 'landscape' ? 'landscape-primary' : 'portrait-primary');
    }
  } catch (error) {
    if (state.orientation !== request) return;
    void recordIssue('logPwa', error, 'warning');
    updateState({ orientation: { ...previous, status: 'failed' } });
    return;
  }
  if (state.orientation !== request) return;
  if (save) {
    try {
      persistUiPreferences({ pwaOrientation: mode });
    } catch (error) {
      void recordIssue('logPreferences', error, 'warning');
      updateState({ orientation: { mode, status: 'unsaved' } });
      return;
    }
  }
  updateState({ orientation: { mode, status: 'ready' } });
}

function restorePwaOrientation(): void {
  // Installing from a tab fires appinstalled in that tab, too.
  if (!detectStandalone() || !detectCoarsePointer()) {
    if (state.orientation) updateState({ orientation: null });
    return;
  }
  const orientation = window.screen.orientation;
  if (typeof orientation?.lock !== 'function' || typeof orientation.unlock !== 'function') {
    updateState({ orientation: { mode: 'system', status: 'unsupported' } });
    return;
  }
  let mode: PwaOrientationMode = 'portrait';
  try {
    const saved = readUiPreferences().pwaOrientation;
    if (saved === 'landscape' || saved === 'system') mode = saved;
  } catch (error) {
    void recordIssue('logPreferences', error, 'warning');
  }
  // The manifest allows rotation so unlock() can restore the system policy.
  updateState({ orientation: { mode: 'system', status: 'ready' } });
  if (mode !== 'system') void setPwaOrientation(mode, false);
}

export function initPwa(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  restorePwaOrientation();

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event as BeforeInstallPromptEvent;
    updateState({ canInstall: true });
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    updateState({ isStandalone: true, canInstall: false, isIosInstallable: false });
  });

  const displayModeQuery = window.matchMedia?.('(display-mode: standalone)');
  displayModeQuery?.addEventListener?.('change', (ev) => {
    updateState({
      isStandalone: ev.matches,
      isIosInstallable: !ev.matches && detectIosSafari(),
    });
    restorePwaOrientation();
  });

  if (import.meta.env.PROD) {
    const { updated, failedBuild } = window.__rdStartupHealth ?? {};
    if (updated) {
      updateState({ updateStatus: 'updated' });
      window.setTimeout(() => {
        if (state.updateStatus === 'updated') updateState({ updateStatus: 'idle' });
      }, 5_000);
    }
    watchClientUpdates((release, worker) => {
      if (release?.build === state.update?.build && (!release || worker === state.update?.worker)) return;
      updateState({
        update: release && { ...release, worker, dismissed: release.build === dismissedBuild },
        updateStatus: release && release.build === failedBuild ? 'failed' : 'idle',
      });
    }, { standalone: state.isStandalone });
  }
}

export async function promptPwaInstall(): Promise<boolean> {
  if (!deferredInstallPrompt) return false;
  const promptEvent = deferredInstallPrompt;
  deferredInstallPrompt = null;
  updateState({ canInstall: false });
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    return choice.outcome === 'accepted';
  } catch (error) {
    void recordIssue('logPwa', error, 'warning');
    return false;
  }
}

export function dismissPwaUpdate(): void {
  if (!state.update || state.updateStatus === 'applying') return;
  dismissedBuild = state.update.build;
  updateState({ update: { ...state.update, dismissed: true } });
}

export async function applyPwaUpdate(event: MouseEvent<HTMLButtonElement>): Promise<void> {
  const button = event.currentTarget;
  const update = state.update;
  if (!update || state.updateStatus === 'applying') return;
  updateState({ updateStatus: 'applying' });
  const fail = (error: unknown) => {
    void recordIssue('logPwa', error, 'warning');
    if (state.update === update) updateState({ updateStatus: 'failed' });
  };
  try {
    // Both actions unmount when a session starts. Never reload from a global
    // controllerchange, which can also be triggered by a different tab.
    if (update.worker) {
      await activateClientUpdate(update.worker, update.build);
      if (button.isConnected && state.update === update) {
        await selectClientUpdate(update.worker, update.build, state.isStandalone);
      }
    }
    if (state.update !== update) return;
    if (!button.isConnected) {
      updateState({ updateStatus: 'idle' });
      return;
    }
    window.location.replace(updateUrl(window.location.href, update.build));
    // replace() returns before the new document loads. Keep feedback visible
    // and allow retry if the browser cancels the navigation.
    window.setTimeout(() => fail(new Error('Update navigation timed out')), 15_000);
  } catch (error) {
    fail(error);
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): PwaState {
  return state;
}

export function usePwaState(): PwaState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
