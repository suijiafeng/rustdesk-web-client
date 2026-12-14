import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { SessionTip } from '../components/SessionNotices';
import { recordIssue } from '../lib/errorLog';
import { KeyboardLockController } from '../lib/keyboardLock';
import type { ConnectionPhase } from '../types';

const CHROME_FOCUS_SELECTOR =
  '[data-testid="connection-panel"], [data-adaptive-select], [data-session-confirm], ' +
  '[data-session-notice], [data-session-toolbar], [data-testid="id-server-modal"], ' +
  '[data-testid="password-modal"], [role="dialog"], [data-testid="session-menu"], [data-testid="softbar"]';

export interface SessionFullscreenOptions {
  phase: ConnectionPhase;
  resuming: boolean;
  phaseRef: RefObject<ConnectionPhase>;
  chromeRef: RefObject<{ menu: boolean; dialog: boolean }>;
  stageRef: RefObject<HTMLElement | null>;
  connectGeneration: RefObject<number>;
  touchKeyboard: boolean;
  focusDesktopCapture: () => void;
  showSessionTip: (message: SessionTip['message'], error?: boolean, cause?: unknown) => void;
  onBecomeVisible?: () => void;
}

/** Manages stage fullscreen, Keyboard Lock API sync, and desktop capture focus recovery. */
export function useSessionFullscreen({
  phase,
  resuming,
  phaseRef,
  chromeRef,
  stageRef,
  connectGeneration,
  touchKeyboard,
  focusDesktopCapture,
  showSessionTip,
  onBecomeVisible,
}: SessionFullscreenOptions) {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const keyboardLockRef = useRef<KeyboardLockController | null>(null);
  const shouldLockKeyboard = phase === 'live' && isFullscreen;
  const shouldExitStage = phase !== 'live' && !resuming && isFullscreen;

  useEffect(() => {
    const isChromeFocus = (el: Element | null) => Boolean(el?.closest(CHROME_FOCUS_SELECTOR));
    const restoreCaptureIfLive = () => {
      if (phaseRef.current !== 'live' || touchKeyboard || chromeRef.current.menu || chromeRef.current.dialog) return;
      if (isChromeFocus(document.activeElement)) return;
      focusDesktopCapture();
    };
    let previousFullscreen = Boolean(document.fullscreenElement);
    const syncFullscreen = () => {
      const fullscreen = Boolean(document.fullscreenElement);
      setIsFullscreen(fullscreen);
      if (phaseRef.current === 'live' && fullscreen !== previousFullscreen) {
        showSessionTip(fullscreen ? 'fullscreenEntered' : 'fullscreenExited');
      }
      previousFullscreen = fullscreen;
      restoreCaptureIfLive();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        restoreCaptureIfLive();
        if (phaseRef.current === 'live') onBecomeVisible?.();
      }
    };
    restoreCaptureIfLive();
    document.addEventListener('fullscreenchange', syncFullscreen);
    window.addEventListener('focus', restoreCaptureIfLive);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen);
      window.removeEventListener('focus', restoreCaptureIfLive);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [phaseRef, chromeRef, focusDesktopCapture, touchKeyboard, showSessionTip, onBecomeVisible]);

  useEffect(() => {
    const controller = (keyboardLockRef.current ??= new KeyboardLockController());
    const syncLock = () => {
      void controller.sync(
        shouldLockKeyboard && document.visibilityState === 'visible' && document.hasFocus(),
      );
    };
    const releaseLock = () => {
      void controller.sync(false);
    };
    syncLock();
    // The stage remains mounted on the home page. Release only its fullscreen session.
    if (shouldExitStage && stageRef.current && document.fullscreenElement === stageRef.current) {
      void document.exitFullscreen().catch(error => recordIssue('logDisplay', error, 'warning'));
    }
    document.addEventListener('visibilitychange', syncLock);
    window.addEventListener('focus', syncLock);
    window.addEventListener('blur', releaseLock);
    return () => {
      document.removeEventListener('visibilitychange', syncLock);
      window.removeEventListener('focus', syncLock);
      window.removeEventListener('blur', releaseLock);
      controller.dispose();
    };
  }, [shouldLockKeyboard, shouldExitStage, stageRef]);

  const toggleFullscreen = useCallback(async () => {
    const el = stageRef.current;
    if (!el || phaseRef.current !== 'live') return;
    const generation = connectGeneration.current;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await el.requestFullscreen();
    } catch (error) {
      if (phaseRef.current === 'live' && generation === connectGeneration.current) {
        showSessionTip('fullscreenFailed', true, error);
      } else {
        void recordIssue('logDisplay', error, 'warning');
      }
    }
  }, [stageRef, phaseRef, connectGeneration, showSessionTip]);

  return { isFullscreen, toggleFullscreen };
}
