import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { recordIssue } from '../lib/errorLog';
import type { SessionTip } from '../lib/i18n';
import { isLocalInputTarget } from '../lib/inputScope';
import { KeyboardLockController } from '../lib/keyboardLock';
import type { ConnectionPhase } from '../types';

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
  const shouldLockKeyboard = (phase === 'live' || resuming) && isFullscreen;
  const shouldExitStage = phase !== 'live' && !resuming && isFullscreen;

  useEffect(() => {
    const restoreCaptureIfLive = () => {
      if (phaseRef.current !== 'live' || touchKeyboard || chromeRef.current.menu || chromeRef.current.dialog) return;
      if (isLocalInputTarget(document.activeElement)) return;
      focusDesktopCapture();
    };
    const syncFullscreen = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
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
  }, [phaseRef, chromeRef, focusDesktopCapture, touchKeyboard, onBecomeVisible]);

  useEffect(() => {
    const controller = (keyboardLockRef.current ??= new KeyboardLockController());
    const syncLock = () => {
      void controller.sync(shouldLockKeyboard && document.visibilityState === 'visible');
    };
    syncLock();
    document.addEventListener('visibilitychange', syncLock);
    return () => {
      document.removeEventListener('visibilitychange', syncLock);
      controller.dispose();
    };
  }, [shouldLockKeyboard]);

  useEffect(() => {
    // The stage remains mounted on the home page. Release only its fullscreen session.
    if (shouldExitStage && stageRef.current && document.fullscreenElement === stageRef.current) {
      void document.exitFullscreen().catch(error => recordIssue('logDisplay', error, 'warning'));
    }
  }, [shouldExitStage, stageRef]);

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
