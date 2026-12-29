import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { webCodecsError } from '../lib/decoder';
import { sessionWarningMessage, type SessionWarning } from '../lib/errors';
import type { DisplayPrefs } from '../lib/displayPrefs';
import { recordIssue } from '../lib/errorLog';
import { isMobileModeTip, switchedToPage, type SessionTip } from '../lib/i18n';
import type { ConnectionPhase, MobilePanel } from '../types';
import type { SoftKeyboardMode } from './useKeyboardViewport';

interface SessionChromeBridge {
  isTouchLayout: boolean;
  isFilesOpen: () => boolean;
  watchSystemKeyboard: (input: HTMLInputElement, onBlocked: () => void) => void;
  switchKeyboardMode: (mode: SoftKeyboardMode) => void;
}

export interface UseSessionChromeOptions {
  phaseRef: RefObject<ConnectionPhase>;
  screenLocked: boolean;
  touchKeyboard: boolean;
  displayPrefsRef: RefObject<DisplayPrefs>;
  hostKeyboardAllowedRef?: RefObject<boolean>;
  stageRef: RefObject<HTMLElement | null>;
  captureRef: RefObject<HTMLInputElement | null>;
}

export function useSessionChrome({
  phaseRef,
  screenLocked,
  touchKeyboard,
  displayPrefsRef,
  hostKeyboardAllowedRef,
  stageRef,
  captureRef,
}: UseSessionChromeOptions) {
  const bridgeRef = useRef<SessionChromeBridge | null>(null);
  const [sessionTip, setSessionTip] = useState<SessionTip | null>(null);
  const showSessionTip = useCallback((message: SessionTip['message'], error = false, cause?: unknown) => {
    if (error) void recordIssue(typeof message === 'string' ? message : 'logAction', cause, 'warning');
    setSessionTip(previous => previous?.error && isMobileModeTip(message) ? previous : { message, error });
  }, []);
  function clearSessionTip() {
    setSessionTip(null);
  }

  useEffect(() => {
    if (!sessionTip) return;
    const duration = sessionTip.error ? 4000 : isMobileModeTip(sessionTip.message) ? 1050 : 2000;
    const timer = window.setTimeout(clearSessionTip, duration);
    return () => window.clearTimeout(timer);
  }, [sessionTip]);

  const [sessionWarning, setWarning] = useState<SessionWarning | null>(webCodecsError);
  const setSessionWarning = useCallback((warning: SessionWarning | null) => {
    setWarning(warning);
    if (warning && bridgeRef.current?.isTouchLayout && phaseRef.current === 'live') {
      showSessionTip(locale => sessionWarningMessage(locale, warning), true);
    }
  }, [phaseRef, showSessionTip]);

  const [toolbarExpanded, setToolbarExpanded] = useState(false);
  const [toolbarPinned, setToolbarPinned] = useState(false);
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>('toolbar');
  const [menuOpen, setMenuOpen] = useState(false);
  const [connectDialogOpen, setConnectDialog] = useState(false);
  const connectDialog = screenLocked || connectDialogOpen;

  const openConnection = () => {
    setMenuOpen(false);
    setConnectDialog(true);
  };

  const openMenu = () => {
    setMenuOpen(true);
    showSessionTip(switchedToPage('menuTabControl'));
  };

  const openMobileMenu = (page: MobilePanel) => {
    setMobilePanel(page);
    setMenuOpen(true);
  };

  const toggleToolbarPin = () => {
    setToolbarPinned(!toolbarPinned);
    showSessionTip(toolbarPinned ? 'toolbarUnpinned' : 'toolbarPinned');
  };

  const [softKeys, setSoftKeys] = useState(false);
  const [touchKeyboardMode, setTouchKeyboardMode] = useState<SoftKeyboardMode>('system');
  const sessionKeyboardChoice = useRef<SoftKeyboardMode | null>(null);
  function resetSessionKeyboard() {
    sessionKeyboardChoice.current = null;
  }
  const softKeyboardInputRef = useRef<HTMLInputElement>(null);
  const softKeyboardMode: SoftKeyboardMode = touchKeyboard ? touchKeyboardMode : 'virtual';

  const chromeRef = useRef({ menu: false, submenu: false, dialog: true });

  const focusDesktopCapture = useCallback((force = false, anchor?: { x: number; y: number }) => {
    if (hostKeyboardAllowedRef?.current === false || (!force && touchKeyboard)) return;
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
  }, [touchKeyboard, captureRef, stageRef, hostKeyboardAllowedRef]);

  const closeChrome = useCallback(() => {
    if (bridgeRef.current?.isFilesOpen() || screenLocked) return;
    chromeRef.current = { menu: false, submenu: false, dialog: false };
    setMenuOpen(false);
    setConnectDialog(false);
    focusDesktopCapture();
  }, [screenLocked, focusDesktopCapture]);

  function hideSoftKeyboard() {
    setSoftKeys(false);
    focusDesktopCapture();
  }

  function openSoftKeyboard(source: 'auto' | 'manual') {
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
        bridgeRef.current?.watchSystemKeyboard(input, () => setTouchKeyboardMode('virtual'));
      }
      input.focus({ preventScroll: true });
    }
  }

  const switchSoftKeyboard = (mode: SoftKeyboardMode) => {
    if (displayPrefsRef.current.viewOnly) return;
    sessionKeyboardChoice.current = mode;
    bridgeRef.current?.switchKeyboardMode(mode);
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
    bridgeRef,
    sessionTip,
    clearSessionTip,
    sessionWarning,
    setSessionWarning,
    ui: {
      touchKeyboard, menuOpen, mobilePanel, openConnection, openMenu, openMobileMenu, setMobilePanel, closeChrome,
      toolbarExpanded, setToolbarExpanded, toolbarPinned, toggleToolbarPin, softKeys, toggleSoftKeyboard, showSessionTip,
    },
    setMenuOpen,
    connectDialog,
    setConnectDialog,
    setSoftKeys,
    touchKeyboardMode,
    softKeyboardMode,
    resetSessionKeyboard,
    softKeyboardInputRef,
    chromeRef,
    focusDesktopCapture,
    hideSoftKeyboard,
    openSoftKeyboard,
    switchSoftKeyboard,
    focusDesktopToolbar,
    returnFromDesktopToolbar,
  };
}
