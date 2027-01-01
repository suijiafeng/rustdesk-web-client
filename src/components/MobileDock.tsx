import { useContext, useEffect, useLayoutEffect, useRef, type MouseEvent, type PointerEvent, type TouchEvent } from 'react';
import { ChevronLeft, ChevronRight, Eye, Keyboard, Languages, Layers2, Monitor, MousePointer2, Pointer } from 'lucide-react';
import { MousePanel } from './MousePanel';
import { MobileConnectionBadge } from './MobileConnectionBadge';
import { t } from '../lib/i18n';
import { TAP_SLOP_PX } from '../lib/gestures';
import { setPwaOrientation, usePwaState } from '../lib/pwa';
import type { MobilePanel } from '../types';
import { SessionContext, SessionUIContext } from './SessionContext';

interface Props {
  onOpenMenu: (panel: MobilePanel) => void;
}

function TransferIcon({ size, strokeWidth }: { size: number; strokeWidth: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2.4 3H20a2 2 0 0 1 2 2v2" />
      <path d="M9 13h12l-3-3m4 8H10l3 3" />
    </svg>
  );
}

function OrientationButton() {
  const { locale } = useContext(SessionContext)!;
  const { showSessionTip } = useContext(SessionUIContext)!;
  const { orientation } = usePwaState();
  if (!orientation) return null;
  const { mode, status } = orientation;
  const pending = status === 'pending';
  const next = mode === 'portrait' ? 'landscape' : 'portrait';
  const target = next === 'landscape' ? 'pwaLandscape' : 'pwaPortrait';

  async function rotate() {
    if (status === 'unsupported') return showSessionTip('pwaOrientationUnsupported');
    const result = await setPwaOrientation(next);
    if (result === 'unsupported') showSessionTip('pwaOrientationUnsupported');
    else if (result === 'failed' || result === 'fullscreen-required') showSessionTip('pwaOrientationFailed');
  }

  return (
    <button type="button" className="dock-orientation" data-testid="capsule-orientation"
      aria-label={status !== 'unsupported'
        ? t(locale, 'dockRotateTo').replace('{mode}', t(locale, target)) : t(locale, 'pwaOrientation')}
      aria-busy={pending} disabled={pending} onClick={rotate}>
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-mode={mode}>
        <g transform="rotate(-42 12 12)">
          <rect x="6.9" y="3" width="10.2" height="18" rx="1.8" />
          <path d="M11 18.2h2" />
        </g>
        <path d="M13.8 1.9a9.8 9.8 0 0 1 8.3 8.3m0-3.8v3.8h-3.8M10.2 22.1a9.8 9.8 0 0 1-8.3-8.3m0 3.8v-3.8h3.8" />
      </svg>
    </button>
  );
}

export function MobileDock({ onOpenMenu }: Props) {
  const { files } = useContext(SessionContext)!;
  const { softKeys } = useContext(SessionUIContext)!;
  return (
    <>
      {!softKeys && !(files.panelOpen && files.open) && <MobileToolbar onOpenMenu={onOpenMenu} />}
      <MobileConnectionBadge onMore={() => onOpenMenu('actions')} />
    </>
  );
}

export function MobileToolbar({ onOpenMenu, minimize }: Props & { minimize?: () => void }) {
  const { locale, peer, files, touchMode, toggleTouchMode, displayPrefs, updateDisplayPrefs, changeViewOnly, toggleRemoteIme } = useContext(SessionContext)!;
  const {
    menuOpen, mobilePanel, setMobilePanel, closeChrome, toggleSoftKeyboard: onToggleKeyboard,
    mousePanel, touchKeyboard,
  } = useContext(SessionUIContext)!;
  const { viewOnly, useRemoteIme } = displayPrefs;
  const hostDenied = peer?.keyboardAllowed === false;
  const activePanel = minimize ? 'toolbar' : menuOpen ? mobilePanel : null;
  const onCollapse = minimize ?? closeChrome;
  const canControl = !hostDenied && !viewOnly;
  const onToggleRemoteIme = !touchKeyboard && canControl ? toggleRemoteIme : undefined;
  const onResumeControl = () => changeViewOnly(false);
  const resumeLabel = `${t(locale, 'viewOnlyActive')} · ${t(locale, 'resumeControl')}`;
  const onToggleTouchMode = canControl && toggleTouchMode && (() => {
    toggleTouchMode();
    if (minimize) onOpenMenu('toolbar');
    else setMobilePanel('toolbar');
  });
  const firstButton = useRef<HTMLButtonElement>(null);
  const focusAfterToggle = useRef(false);
  const swipe = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);
  const suppressTouchClick = useRef(false);
  const dockPan = useRef<{ id: number; x: number; y: number; scrollLeft: number; moved: boolean } | null>(null);
  useEffect(() => {
    const cancelMultiTouch = (event: globalThis.TouchEvent) => {
      if (event.touches.length > 1) {
        swipe.current = null;
        dockPan.current = null;
      }
    };
    document.addEventListener('touchstart', cancelMultiTouch, { capture: true, passive: true });
    return () => document.removeEventListener('touchstart', cancelMultiTouch, true);
  }, []);

  const { open, releaseInput } = mousePanel;
  const showMouse = open && !touchMode && !viewOnly && !hostDenied;
  const arrowTouch = {
    className: 'dock-arrow',
    onTouchStart(event: TouchEvent<HTMLButtonElement>) {
      const finger = event.changedTouches[0];
      swipe.current = event.touches.length === 1
        ? { id: finger.identifier, x: finger.clientX, y: finger.clientY, moved: false } : null;
    },
    onTouchMove(event: TouchEvent<HTMLButtonElement>) {
      const start = swipe.current;
      const finger = event.changedTouches[0];
      if (!start || finger.identifier !== start.id) return;
      if (Math.hypot(finger.clientX - start.x, finger.clientY - start.y) > TAP_SLOP_PX) start.moved = true;
    },
    onTouchEnd(event: TouchEvent<HTMLButtonElement>) {
      const start = swipe.current;
      swipe.current = null;
      const finger = event.changedTouches[0];
      if (start && finger.identifier === start.id && event.touches.length === 0) {
        const dx = finger.clientX - start.x;
        const dy = finger.clientY - start.y;
        const tap = !start.moved && Math.hypot(dx, dy) <= TAP_SLOP_PX;
        const directionalSwipe = (activePanel ? dx : -dx) >= 24 && Math.abs(dx) >= 1.5 * Math.abs(dy);
        if (tap || directionalSwipe) {
          // A completed touch is the gesture itself. Do not depend on a
          // compatibility click, which browsers may omit after touch scrolling.
          event.preventDefault();
          suppressTouchClick.current = true;
          if (activePanel) onCollapse();
          else {
            focusAfterToggle.current = false;
            onOpenMenu('toolbar');
          }
          return;
        }
      }
      event.preventDefault();
      suppressTouchClick.current = true;
    },
    onTouchCancel() {
      swipe.current = null;
      suppressTouchClick.current = true;
    },
  };
  // A compatibility click after a swipe may land on a newly mounted toolbar button.
  const dockEvents = {
    onPointerDownCapture: () => { suppressTouchClick.current = false; },
    onTouchStartCapture: () => { suppressTouchClick.current = false; },
    onClickCapture(event: MouseEvent<HTMLElement>) {
      if (suppressTouchClick.current && event.detail > 0) {
        suppressTouchClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
  // The active remote stage deliberately disables native gestures. When the
  // dock overflows, own horizontal touch drags here without forwarding input
  // or converting a scroll into a remote action. The collapse arrow retains
  // its original directional swipe gesture.
  const startDockPan = (event: PointerEvent<HTMLElement>) => {
    event.stopPropagation();
    const dock = event.currentTarget;
    if (event.pointerType !== 'touch' || !event.isPrimary ||
        (event.target instanceof Element && event.target.closest('.dock-arrow')) ||
        dock.scrollWidth <= dock.clientWidth) return;
    dockPan.current = { id: event.pointerId, x: event.clientX, y: event.clientY, scrollLeft: dock.scrollLeft, moved: false };
  };
  const moveDockPan = (event: PointerEvent<HTMLElement>) => {
    const pan = dockPan.current;
    if (!pan || pan.id !== event.pointerId) return;
    const dx = event.clientX - pan.x;
    const dy = event.clientY - pan.y;
    if (!pan.moved) {
      if (Math.abs(dy) > TAP_SLOP_PX && Math.abs(dy) > Math.abs(dx)) {
        dockPan.current = null;
        return;
      }
      if (Math.abs(dx) <= TAP_SLOP_PX || Math.abs(dx) < Math.abs(dy)) return;
      pan.moved = true;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic or already cancelled pointer.
      }
    }
    event.stopPropagation();
    event.preventDefault();
    suppressTouchClick.current = true;
    event.currentTarget.scrollLeft = pan.scrollLeft - dx;
  };
  const finishDockPan = (event: PointerEvent<HTMLElement>) => {
    const pan = dockPan.current;
    if (!pan || pan.id !== event.pointerId) return;
    dockPan.current = null;
    if (pan.moved) {
      event.stopPropagation();
      event.preventDefault();
      suppressTouchClick.current = true;
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };
  useLayoutEffect(() => {
    if (focusAfterToggle.current) {
      focusAfterToggle.current = false;
      firstButton.current?.focus({ preventScroll: true });
    }
  }, [activePanel]);
  useLayoutEffect(() => {
    // The toolbar temporarily replaces the mouse. Never leave a hidden button held.
    if (activePanel && open) releaseInput();
  }, [activePanel, open, releaseInput]);
  const buttons = [
    ...(!hostDenied ? [{
      id: viewOnly ? 'resume-control' : 'dock-keyboard',
      label: t(locale, viewOnly ? 'resumeControlCompact' : 'keyboard'),
      Icon: viewOnly ? Eye : Keyboard,
      action: viewOnly ? onResumeControl : onToggleKeyboard,
      active: false,
      ariaLabel: viewOnly ? resumeLabel : undefined,
      pressed: undefined,
      expanded: undefined,
    }] : []),
    ...(onToggleRemoteIme ? [{
      id: 'dock-remote-ime',
      label: t(locale, 'mobileRemoteIme'),
      Icon: Languages,
      action: onToggleRemoteIme,
      active: useRemoteIme,
      ariaLabel: t(locale, 'optUseRemoteIme'),
      pressed: useRemoteIme,
    }] : []),
    ...(onToggleTouchMode ? [{
      id: 'dock-input-mode',
      label: t(locale, touchMode ? 'touch' : 'mouse'),
      Icon: touchMode ? Pointer : MousePointer2,
      action: onToggleTouchMode,
      active: !touchMode,
      ariaLabel: t(locale, 'toggleInputMode'),
      pressed: touchMode,
      expanded: undefined,
    }] : []),
    {
      id: 'dock-display',
      label: t(locale, 'screens'),
      Icon: Monitor,
      action: () => onOpenMenu('display'),
      active: activePanel === 'display',
      ariaLabel: undefined,
      pressed: undefined,
      expanded: activePanel === 'display',
    },
    ...(files.open ? [{
      id: 'dock-files',
      label: files.activity?.endsWith('%') ? files.activity : t(locale, 'dockTransfer'),
      Icon: TransferIcon,
      action: minimize ? () => onOpenMenu('toolbar') : files.open,
      active: !!minimize,
      ariaLabel: files.label,
      pressed: undefined,
      expanded: !!minimize,
    }] : []),
    {
      id: 'dock-menu',
      label: t(locale, 'menuTabSession'),
      Icon: Layers2,
      action: () => onOpenMenu('actions'),
      active: activePanel === 'actions',
      ariaLabel: undefined,
      pressed: undefined,
      expanded: activePanel === 'actions',
    },
  ];

  if (activePanel) return (
    <nav className="remote-tools" data-testid="mobile-dock" data-session-toolbar data-input-scope="local" aria-label={t(locale, 'session')}
      data-transfer-open={minimize ? true : undefined}
      onPointerDown={startDockPan} onPointerMove={moveDockPan} onPointerUp={finishDockPan}
      onPointerCancel={finishDockPan} {...dockEvents}>
      {buttons.map(({ id, label, Icon, action, active, ariaLabel, pressed, expanded }, index) => (
        <button key={id} type="button" data-testid={id} className={id === 'resume-control' ? 'dock-resume' : active ? 'selected' : ''}
          ref={index === 0 ? firstButton : undefined}
          data-session-toolbar-entry={index === 0 || undefined}
          aria-label={ariaLabel}
          aria-pressed={pressed}
          aria-expanded={expanded}
          onClick={() => {
            minimize?.();
            action();
          }}>
          <Icon size={24} strokeWidth={1.65} aria-hidden="true" />
          <span>{label}</span>
        </button>
      ))}
      <button type="button" data-testid="dock-collapse" aria-label={t(locale, 'dockHideControls')} {...arrowTouch}
        onClick={event => {
          focusAfterToggle.current = event.detail === 0 && !minimize;
          onCollapse();
        }}>
        <ChevronRight size={25} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </nav>
  );

  return <>
    {showMouse && (
      <MousePanel
        locale={locale}
        controls={{
          ...mousePanel,
          prefs: displayPrefs.mousePanel,
          save: next => updateDisplayPrefs({ mousePanel: next }),
        }}
      />
    )}
    <div className="remote-capsule" data-testid="mobile-capsule" data-session-toolbar data-input-scope="local" {...dockEvents}
      onPointerDown={e => e.stopPropagation()}
      onContextMenu={e => e.preventDefault()}>
      <button type="button" ref={firstButton} data-testid="mobile-dock-expand" data-session-toolbar-entry {...arrowTouch}
        aria-label={t(locale, 'openSessionMenu')} onClick={event => {
          focusAfterToggle.current = event.detail === 0;
          onOpenMenu('toolbar');
        }}><ChevronLeft size={25} strokeWidth={1.8} aria-hidden="true" /></button>
      <OrientationButton />
      {!hostDenied && (viewOnly ? (
        <button type="button" className="dock-resume" data-testid="resume-control" aria-label={resumeLabel} onClick={onResumeControl}>
          <Eye size={24} strokeWidth={1.65} aria-hidden="true" />
        </button>
      ) : (
        <button type="button" data-testid="capsule-keyboard" aria-label={t(locale, 'keyboard')} onClick={onToggleKeyboard}>
          <Keyboard size={24} strokeWidth={1.65} aria-hidden="true" />
        </button>
      ))}
    </div>
  </>;
}
