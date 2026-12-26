import type { ClientRelease } from './clientRelease';
import { activateClientUpdate, selectClientUpdate, updateUrl, watchClientUpdates, type UpdateReadiness, type UpdateCheckResult } from './clientUpdates';
import { recordIssue } from './errorLog';
import { detectCoarsePointer } from './inputIsolation';
import { hasOpenModalDialog, isLocalEditableTarget } from './inputScope';
import { useLayoutEffect, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export type PwaOrientationMode = 'landscape' | 'portrait';

interface PwaOrientation {
  mode: PwaOrientationMode;
  status: 'ready' | 'pending' | 'fullscreen-required' | 'unsupported' | 'failed';
}

export interface PwaState {
  isStandalone: boolean;
  canInstall: boolean;
  isIosInstallable: boolean;
  update: (ClientRelease & { dismissed: boolean; worker?: ServiceWorker; readiness: UpdateReadiness }) | null;
  updateStatus: 'idle' | 'applying' | 'failed' | 'updated';
  manualRetry: boolean;
  orientation: PwaOrientation | null;
}

const listeners = new Set<() => void>();
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let dismissedBuild: string | undefined;
let initialized = false;
let checkNow: (() => Promise<UpdateCheckResult>) | undefined;
let autoApplyAllowed = false;
const APPLY_TIMEOUT_MS = 30_000;
interface ApplyAttempt {
  build: string;
  deadline: number;
  cleanup: () => void;
}
let applyingAttempt: ApplyAttempt | null = null;

function clearApplyAttempt(attempt: ApplyAttempt) {
  if (applyingAttempt !== attempt) return false;
  applyingAttempt = null;
  attempt.cleanup();
  return true;
}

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
  manualRetry: false,
  orientation: null,
};

function updateState(patch: Partial<PwaState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

// Fullscreen entered for rotation belongs to the app, independently of the remote stage.
let orientationFullscreen = false;

async function exitOrientationFullscreen(): Promise<void> {
  if (!orientationFullscreen || document.fullscreenElement !== document.documentElement) return;
  orientationFullscreen = false;
  try {
    await document.exitFullscreen();
  } catch (error) {
    orientationFullscreen = document.fullscreenElement === document.documentElement;
    void recordIssue('logPwa', error, 'warning');
  }
}

const orientationLocks = { portrait: 'portrait-primary', landscape: 'landscape-primary' } as const;

async function lockPwaOrientation(mode: PwaOrientationMode, allowFullscreen: boolean): Promise<boolean> {
  const target = orientationLocks[mode];
  const orientation = window.screen.orientation;
  try {
    await orientation.lock(target);
    return true;
  } catch (error) {
    // Android Chromium can require element fullscreen even in a standalone PWA.
    if (!(error instanceof DOMException && error.name === 'SecurityError') ||
        document.hidden || document.fullscreenElement || !document.fullscreenEnabled) throw error;
  }

  // Startup and settings resets have no gesture for entering fullscreen.
  if (!allowFullscreen) return false;
  await document.documentElement.requestFullscreen();
  orientationFullscreen = true;
  try {
    await orientation.lock(target);
    return true;
  } catch (error) {
    await exitOrientationFullscreen();
    throw error;
  }
}

function screenMode(): PwaOrientationMode {
  const type = window.screen.orientation?.type;
  const landscape = type ? type.startsWith('landscape') : window.matchMedia('(orientation: landscape)').matches;
  return landscape ? 'landscape' : 'portrait';
}

let resetAfter: PwaOrientation | undefined;
let stopPortraitRetry: (() => void) | undefined;

export async function setPwaOrientation(
  mode: PwaOrientationMode,
  source: 'gesture' | 'reset' = 'gesture',
): Promise<PwaOrientation['status'] | undefined> {
  stopPortraitRetry?.();
  const previous = state.orientation;
  if (!previous || previous.status === 'unsupported') return;
  if (previous.status === 'pending') {
    // Browser locks can finish out of order. Apply reset last and suppress the stale tip.
    if (source === 'reset') resetAfter = previous;
    return;
  }
  const request: PwaOrientation = { mode: previous.mode, status: 'pending' };
  updateState({ orientation: request });
  const finish = (orientation: PwaOrientation) => {
    if (state.orientation !== request) return;
    updateState({ orientation });
    if (resetAfter === request) {
      resetAfter = undefined;
      if (orientation.status !== 'ready' || orientation.mode !== 'portrait') {
        void setPwaOrientation('portrait', 'reset');
      }
      return;
    }
    return orientation.status;
  };
  try {
    if (!await lockPwaOrientation(mode, source === 'gesture')) {
      return finish({ mode: screenMode(), status: 'fullscreen-required' });
    }
  } catch (error) {
    if (state.orientation !== request) return;
    void recordIssue('logPwa', error, 'warning');
    if (error instanceof DOMException && error.name === 'NotSupportedError') {
      // Release an earlier landscape lock to restore the manifest's fixed portrait.
      try {
        if (previous.mode !== 'portrait') window.screen.orientation.unlock();
        await exitOrientationFullscreen();
        return finish({ mode: screenMode(), status: 'unsupported' });
      } catch (unlockError) {
        void recordIssue('logPwa', unlockError, 'warning');
      }
    }
    return finish({ mode: screenMode(), status: 'failed' });
  }
  return finish({ mode, status: 'ready' });
}

async function initPwaOrientation(afterUpdate = false): Promise<void> {
  // Installing from a tab fires appinstalled in that tab, too.
  if (!detectStandalone() || !detectCoarsePointer()) {
    if (state.orientation) updateState({ orientation: null });
    return;
  }
  const orientation = window.screen.orientation;
  if (typeof orientation?.lock !== 'function' || typeof orientation.unlock !== 'function') {
    updateState({ orientation: { mode: screenMode(), status: 'unsupported' } });
    return;
  }
  // Landscape is a manual choice for this document only, including on older installs.
  updateState({ orientation: { mode: 'portrait', status: 'ready' } });
  const result = await setPwaOrientation('portrait', 'reset');
  if (!afterUpdate || result !== 'fullscreen-required') return;

  // Old manifests may still allow rotation. Never take fullscreen from a form
  // interaction, a manual direction choice or a phone already in portrait.
  function retryPortrait(event: MouseEvent) {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    if (event.target.closest('input, textarea, select, label, form, [contenteditable], dialog, [data-adaptive-select], .stage')) return;
    stopRetry();
    if (state.orientation?.status === 'fullscreen-required' && !document.fullscreenElement && screenMode() === 'landscape') {
      void setPwaOrientation('portrait');
    }
  }
  function stopRetry() {
    window.removeEventListener('click', retryPortrait);
    window.clearTimeout(timer);
    stopPortraitRetry = undefined;
  }
  stopPortraitRetry = stopRetry;
  const timer = window.setTimeout(stopRetry, 30_000);
  window.addEventListener('click', retryPortrait);
}

export function initPwa(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  void initPwaOrientation(window.__rdStartupHealth?.updated);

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
    // Element fullscreen temporarily replaces the standalone display mode.
    // Keep the in-flight lock across that transition.
    if (document.fullscreenElement || (ev.matches && state.orientation)) return;
    updateState({
      isStandalone: ev.matches,
      isIosInstallable: !ev.matches && detectIosSafari(),
    });
    void initPwaOrientation();
  });

  // When a lock is unavailable, show the physical direction without requesting
  // landscape. Prefer screen orientation over viewport changes from a keyboard.
  const screenDirection = window.screen.orientation ?? window.matchMedia?.('(orientation: landscape)');
  screenDirection?.addEventListener?.('change', () => {
    const current = state.orientation;
    if (!current || current.status === 'pending' || current.status === 'ready') return;
    const mode = screenMode();
    if (mode !== current.mode) updateState({ orientation: { ...current, mode } });
  });

  document.addEventListener('fullscreenchange', () => {
    if (!orientationFullscreen || document.fullscreenElement) return;
    orientationFullscreen = false;
    // Android releases the lock when Back exits fullscreen.
    if (state.orientation) updateState({ orientation: { mode: screenMode(), status: 'fullscreen-required' } });
  });

  if (import.meta.env.PROD) {
    const { updated, failedBuild } = window.__rdStartupHealth ?? {};
    if (updated) {
      updateState({ updateStatus: 'updated' });
      window.setTimeout(() => {
        if (state.updateStatus === 'updated') updateState({ updateStatus: 'idle' });
      }, 5_000);
    }
    checkNow = watchClientUpdates((release, worker, readiness = 'network-only') => {
      if (release?.build === state.update?.build && (!release || (worker === state.update?.worker && readiness === state.update?.readiness))) return;
      const sameBuild = Boolean(release && release.build === state.update?.build);
      if (!sameBuild && applyingAttempt) clearApplyAttempt(applyingAttempt);
      // The verified waiting worker becomes active during the same update.
      // Keep the current attempt/failure attached to its build, not UI object identity.
      const status = sameBuild && (state.updateStatus === 'applying' || state.updateStatus === 'failed')
        ? state.updateStatus : release && release.build === failedBuild ? 'failed' : 'idle';
      updateState({
        update: release && { ...release, worker, readiness, dismissed: release.build === dismissedBuild },
        updateStatus: status,
        manualRetry: sameBuild && status === 'applying' && state.manualRetry,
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

export async function applyPwaUpdate(event: ReactMouseEvent<HTMLButtonElement>): Promise<void> {
  const button = event.currentTarget;
  return applyUpdate(() => button.isConnected, state.updateStatus === 'failed');
}

export async function checkPwaUpdate(): Promise<UpdateCheckResult> {
  return await checkNow?.() ?? 'unconfirmed';
}

export function canApplyRelease(update: PwaState['update']) {
  return update?.readiness === 'ready' || update?.readiness === 'network-only';
}

async function applyUpdate(allowed: () => boolean, manualRetry = false): Promise<void> {
  const update = state.update;
  if (!update || !canApplyRelease(update) || !allowed() || applyingAttempt || state.updateStatus === 'applying') return;
  const attempt: ApplyAttempt = {
    build: update.build, deadline: Date.now() + APPLY_TIMEOUT_MS, cleanup: () => {},
  };
  applyingAttempt = attempt;
  updateState({ updateStatus: 'applying', manualRetry });
  const isCurrent = () => applyingAttempt === attempt && state.update?.build === attempt.build;
  const fail = (error: unknown) => {
    if (!isCurrent() || !clearApplyAttempt(attempt)) return;
    void recordIssue('logPwa', error, 'warning');
    updateState({ updateStatus: 'failed', manualRetry: false });
  };
  const cancel = () => {
    if (isCurrent() && clearApplyAttempt(attempt)) updateState({ updateStatus: 'idle', manualRetry: false });
  };
  const checkDeadline = () => {
    if (Date.now() >= attempt.deadline) fail(new Error('Update attempt timed out'));
  };
  const timer = window.setTimeout(checkDeadline, APPLY_TIMEOUT_MS);
  // A background tab may have suspended its timers. Check the absolute
  // deadline on return, not only the original timeout callback.
  window.addEventListener('focus', checkDeadline);
  window.addEventListener('online', checkDeadline);
  document.addEventListener('visibilitychange', checkDeadline);
  attempt.cleanup = () => {
    window.clearTimeout(timer);
    window.removeEventListener('focus', checkDeadline);
    window.removeEventListener('online', checkDeadline);
    document.removeEventListener('visibilitychange', checkDeadline);
  };
  const proceed = () => {
    checkDeadline();
    return isCurrent() && allowed();
  };
  try {
    // Both actions unmount when a session starts. Never reload from a global
    // controllerchange, which can also be triggered by a different tab.
    if (update.worker) {
      await activateClientUpdate(update.worker, update.build);
      if (!proceed()) return cancel();
      // A lifecycle notification may replace the state object but must not
      // cancel the approval of the same verified build. The worker itself
      // still validates it is active and owns the complete cache.
      const worker = state.update?.worker ?? update.worker;
      if (worker.state !== 'activated') throw new Error('Update worker was replaced');
      await selectClientUpdate(worker, update.build, state.isStandalone);
    }
    if (!proceed()) return cancel();
    window.location.replace(updateUrl(window.location.href, update.build));
    // Keep the original watchdog alive until the new document actually loads.
  } catch (error) {
    fail(error);
  }
}

// Only a mounted, idle home may schedule an automatic upgrade. Keep the
// gate live through asynchronous activation/verification and ordinary input.
function safeToReload() {
  return autoApplyAllowed && !document.hidden && navigator.onLine &&
    !hasOpenModalDialog(document) && !isLocalEditableTarget(document.activeElement) &&
    ![...document.querySelectorAll<HTMLInputElement>('input[type="password"]')].some(input => input.value);
}

export function useIdlePwaUpdate(allowed: boolean) {
  const { update, updateStatus } = usePwaState();
  const blocked = updateStatus === 'failed' || updateStatus === 'updated';
  const eligibleBuild = update?.worker && !update.dismissed && update.readiness === 'ready' ? update.build : null;
  useLayoutEffect(() => {
    autoApplyAllowed = allowed;
    return () => { autoApplyAllowed = false; };
  }, [allowed]);
  useLayoutEffect(() => {
    if (!allowed || !eligibleBuild || blocked) return;
    let revision = 0;
    let lastInteraction = Date.now();
    const schedule = () => {
      revision++;
      lastInteraction = Date.now();
    };
    const events = ['pointerdown', 'keydown', 'input', 'focusin', 'focusout'];
    for (const type of events) document.addEventListener(type, schedule, true);
    document.addEventListener('visibilitychange', schedule);
    window.addEventListener('online', schedule);
    // Reconsider after a canceled asynchronous apply or a focused field.
    // No update work happens while the user is interacting.
    const timer = window.setInterval(() => {
      if (Date.now() - lastInteraction < 2_000 || !safeToReload()) return;
      const attempt = revision;
      void applyUpdate(() => revision === attempt && safeToReload());
    }, 500);
    return () => {
      revision++;
      window.clearInterval(timer);
      for (const type of events) document.removeEventListener(type, schedule, true);
      document.removeEventListener('visibilitychange', schedule);
      window.removeEventListener('online', schedule);
    };
  }, [allowed, eligibleBuild, blocked]);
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
