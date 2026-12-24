import type { ClientRelease } from './clientRelease';
import { activateClientUpdate, updateUrl, watchClientUpdates } from './clientUpdates';
import { recordIssue } from './errorLog';
import { useSyncExternalStore, type MouseEvent } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export interface PwaState {
  isStandalone: boolean;
  canInstall: boolean;
  isIosInstallable: boolean;
  update: (ClientRelease & { dismissed: boolean }) | null;
  applying: boolean;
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
  applying: false,
};

function updateState(patch: Partial<PwaState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function initPwa(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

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
  });

  if (import.meta.env.PROD) {
    watchClientUpdates(release => {
      if (release?.build === state.update?.build) return;
      updateState({ update: release && { ...release, dismissed: release.build === dismissedBuild } });
    });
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
  if (!state.update) return;
  dismissedBuild = state.update.build;
  updateState({ update: { ...state.update, dismissed: true } });
}

export async function applyPwaUpdate(event: MouseEvent<HTMLButtonElement>): Promise<void> {
  const button = event.currentTarget;
  const update = state.update;
  if (!update || state.applying) return;
  updateState({ applying: true });
  try {
    await activateClientUpdate(update.build);
    // Both actions unmount when a session starts. Never reload from a global
    // controllerchange, which can also be triggered by a different tab.
    if (button.isConnected && state.update === update) {
      window.location.replace(updateUrl(window.location.href, update.build));
    }
  } catch (error) {
    void recordIssue('logPwa', error, 'warning');
  } finally {
    updateState({ applying: false });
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
