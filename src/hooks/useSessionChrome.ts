import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { DisplayPrefs } from '../lib/displayPrefs';
import { recordIssue } from '../lib/errorLog';
import type { SessionTip } from '../lib/i18n';
import type { ConnectionPhase, MobilePanel } from '../types';
import type { SoftKeyboardMode } from './useKeyboardViewport';

export interface SessionChromeBridge {
  isFilesOpen: () => boolean;
  watchSystemKeyboard: (input: HTMLInputElement, onBlocked: () => void) => void;
  switchKeyboardMode: (mode: SoftKeyboardMode) => void;
}

export interface UseSessionChromeOptions {
  phase: ConnectionPhase;
  screenLocked: boolean;
  touchKeyboard: boolean;
  displayPrefsRef: RefObject<DisplayPrefs>;
  stageRef: RefObject<HTMLElement | null>;
  captureRef: RefObject<HTMLInputElement | null>;
  bridgeRef: RefObject<SessionChromeBridge>;
}

/**
 * Owns active-session UI chrome state, soft keyboard visibility/mode transitions,
 * transient session tip notifications, and stage focus choreography.
 */
export function useSessionChrome({
  phase,
  screenLocked,
  touchKeyboard,
  displayPrefsRef,
  stageRef,
  captureRef,
  bridgeRef,
}: UseSessionChromeOptions) {
  const [sessionTip, setSessionTip] = useState<SessionTip | null>(null);
  const showSessionTip = useCallback((message: SessionTip['message'], error = false, cause?: unknown) => {
    if (error) void recordIssue(typeof message === 'string' ? message : 'logAction', cause, 'warning');
    setSessionTip({ message, error });
  }, []);
  const clearSessionTip = useCallback(() => setSessionTip(null), []);

  useEffect(() => {
    if (!sessionTip) return;
    const timer = window.setTimeout(clearSessionTip, sessionTip.error ? 4000 : 2000);
    return () => window.clearTimeout(timer);
  }, [sessionTip, clearSessionTip]);

  useEffect(() => {
    if (phase !== 'connecting' && phase !== 'live') clearSessionTip();
  }, [phase, clearSessionTip]);

  const [handleX, setHandleX] = useState(0.5);
  const [toolbarExpanded, setToolbarExpanded] = useState(false);
  const [toolbarPinned, setToolbarPinned] = useState(false);
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>('toolbar');
  const [menuOpen, setMenuOpen] = useState(false);
  const [connectDialogOpen, setConnectDialog] = useState(false);
  const connectDialog = screenLocked || connectDialogOpen;

  const [softKeys, setSoftKeys] = useState(false);
  const [touchKeyboardMode, setTouchKeyboardMode] = useState<SoftKeyboardMode>('system');
  const sessionKeyboardChoice = useRef<SoftKeyboardMode | null>(null);
  const resetSessionKeyboard = useCallback(() => {
    sessionKeyboardChoice.current = null;
  }, []);
  const softKeyboardInputRef = useRef<HTMLInputElement>(null);
  const softKeyboardMode: SoftKeyboardMode = touchKeyboard ? touchKeyboardMode : 'virtual';

  const chromeRef = useRef({ menu: false, submenu: false, dialog: true });

  const focusDesktopCapture = useCallback((force = false, anchor?: { x: number; y: number }) => {
    if (!force && touchKeyboard) return;
    const input = captureRef.current;
    if (!input) return;
    if (anchor) {
      const stage = stageRef.current;
      const maxX = Math.max(0, (stage?.clientWidth ?? window.innerWidth) - 2);
      const maxY = Math.max(0, (stage?.clientHeight ?? window.innerHeight) - 2);
      const x = Math.min(maxX, Math.max(0, Math.round(anchor.x)));
      const y = Math.min(maxY, Math.max(0, Math.round(anchor.y)));
      input.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    }
    input.focus({ preventScroll: true });
  }, [touchKeyboard, captureRef, stageRef]);

  const closeChrome = useCallback(() => {
    if (bridgeRef.current.isFilesOpen() || screenLocked) return;
    chromeRef.current = { menu: false, submenu: false, dialog: false };
    setMenuOpen(false);
    setConnectDialog(false);
    focusDesktopCapture();
  }, [bridgeRef, screenLocked, focusDesktopCapture]);

  const hideSoftKeyboard = useCallback(() => {
    setSoftKeys(false);
    focusDesktopCapture();
  }, [focusDesktopCapture]);

  const openSoftKeyboard = useCallback((source: 'auto' | 'manual') => {
    if (displayPrefsRef.current.viewOnly) return;
    const mode = touchKeyboard
      ? sessionKeyboardChoice.current ?? (displayPrefsRef.current.useRemoteIme ? 'virtual' : 'system')
      : 'virtual';
    // iOS requires focus during the original tap to open the system keyboard.
    flushSync(() => {
      closeChrome();
      if (touchKeyboard) setTouchKeyboardMode(mode);
      setSoftKeys(true);
    });
    const input = softKeyboardInputRef.current;
    if (mode === 'system' && input) {
      if (source === 'auto') {
        // Leave the user's keyboard choice intact for the next manual or automatic opening.
        bridgeRef.current.watchSystemKeyboard(input, () => setTouchKeyboardMode('virtual'));
      }
      input.focus({ preventScroll: true });
    }
  }, [bridgeRef, closeChrome, displayPrefsRef, touchKeyboard]);

  const switchSoftKeyboard = (mode: SoftKeyboardMode) => {
    sessionKeyboardChoice.current = mode;
    bridgeRef.current.switchKeyboardMode(mode);
    if (mode === 'virtual') softKeyboardInputRef.current?.blur();
    flushSync(() => setTouchKeyboardMode(mode));
    if (mode === 'system') softKeyboardInputRef.current?.focus({ preventScroll: true });
  };

  const toggleSoftKeyboard = () => {
    if (softKeys) {
      closeChrome();
      hideSoftKeyboard();
    } else {
      openSoftKeyboard('manual');
    }
  };

  const focusDesktopToolbar = useCallback(() => {
    const stage = stageRef.current;
    const button = stage?.querySelector<HTMLButtonElement>('.softbar [data-session-toolbar-entry]') ??
      stage?.querySelector<HTMLButtonElement>('[data-session-toolbar-entry]');
    if (!button) return false;
    button.focus({ preventScroll: true });
    showSessionTip('toolbarReturnHint');
    return true;
  }, [stageRef, showSessionTip]);

  const returnFromDesktopToolbar = useCallback(() => {
    closeChrome();
    if (!toolbarPinned) setToolbarExpanded(false);
  }, [closeChrome, toolbarPinned]);

  return {
    sessionTip,
    showSessionTip,
    clearSessionTip,
    handleX,
    setHandleX,
    toolbarExpanded,
    setToolbarExpanded,
    toolbarPinned,
    setToolbarPinned,
    mobilePanel,
    setMobilePanel,
    menuOpen,
    setMenuOpen,
    connectDialog,
    setConnectDialog,
    softKeys,
    setSoftKeys,
    touchKeyboardMode,
    softKeyboardMode,
    resetSessionKeyboard,
    softKeyboardInputRef,
    chromeRef,
    focusDesktopCapture,
    closeChrome,
    hideSoftKeyboard,
    openSoftKeyboard,
    switchSoftKeyboard,
    toggleSoftKeyboard,
    focusDesktopToolbar,
    returnFromDesktopToolbar,
  };
}
