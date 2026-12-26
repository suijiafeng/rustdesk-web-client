import { useContext, useEffect, useLayoutEffect, useRef, type MouseEvent, type PointerEvent, type TouchEvent } from 'react';
import { Activity, ChevronLeft, ChevronRight, Eye, Keyboard, Languages, Layers2, Monitor, MousePointer2, Pointer } from 'lucide-react';
import { MousePanel } from './MousePanel';
import { t } from '../lib/i18n';
import { TAP_SLOP_PX } from '../lib/gestures';
import type { MobilePanel } from '../types';
import { SessionContext, SessionUIContext } from './SessionContext';

interface Props {
  onOpenMenu: (panel: MobilePanel | 'monitor') => void;
}

export function MobileDock({ onOpenMenu }: Props) {
  const { locale, peer, touchMode, toggleTouchMode, displayPrefs, updateDisplayPrefs, changeViewOnly, toggleRemoteIme } = useContext(SessionContext)!;
  const {
    menuOpen, mobilePanel, setMobilePanel, closeChrome: onCollapse, toggleSoftKeyboard: onToggleKeyboard,
    mousePanel, touchKeyboard, showSessionTip, diagnosticsOpen,
  } = useContext(SessionUIContext)!;
  const { viewOnly, useRemoteIme } = displayPrefs;
  const hostDenied = peer?.keyboardAllowed === false;
  const activePanel = menuOpen ? mobilePanel : null;
  const onToggleRemoteIme = touchKeyboard ? undefined : toggleRemoteIme;
  const onResumeControl = () => changeViewOnly(false);
  const onToggleDiagnostics = () => onOpenMenu('monitor');
  const onToggleTouchMode = toggleTouchMode && (() => {
    toggleTouchMode();
    setMobilePanel('toolbar');
    showSessionTip(touchMode ? 'switchedToMouse' : 'switchedToTouch');
  });
  const firstButton = useRef<HTMLButtonElement>(null);
  const focusAfterExpand = useRef(false);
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
            focusAfterExpand.current = false;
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
    if (activePanel && focusAfterExpand.current) {
      focusAfterExpand.current = false;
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
      label: t(locale, viewOnly ? 'viewOnlyActive' : 'keyboard'),
      Icon: viewOnly ? Eye : Keyboard,
      action: viewOnly ? onResumeControl : onToggleKeyboard,
      active: false,
      ariaLabel: viewOnly ? `${t(locale, 'viewOnlyActive')} · ${t(locale, 'resumeControl')}` : undefined,
      pressed: undefined,
      expanded: undefined,
    }] : []),
    ...(onToggleRemoteIme ? [{
      id: 'dock-remote-ime',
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
    {
      id: 'dock-monitor',
      label: t(locale, 'dockMonitor'),
      Icon: Activity,
      action: onToggleDiagnostics,
      active: diagnosticsOpen,
      ariaLabel: undefined,
      pressed: diagnosticsOpen,
      expanded: diagnosticsOpen,
    },
    {
      id: 'dock-menu',
      label: t(locale, 'moreActions'),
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
      onPointerDown={startDockPan} onPointerMove={moveDockPan} onPointerUp={finishDockPan}
      onPointerCancel={finishDockPan} {...dockEvents}>
      {buttons.map(({ id, label, Icon, action, active, ariaLabel, pressed, expanded }, index) => (
        <button key={id} type="button" data-testid={id} className={id === 'resume-control' ? 'dock-resume' : active ? 'selected' : ''}
          ref={index === 0 ? firstButton : undefined}
          data-session-toolbar-entry={index === 0 || undefined}
          aria-label={ariaLabel}
          title={label ? undefined : ariaLabel}
          aria-pressed={pressed}
          aria-expanded={expanded}
          onClick={action}>
          {id === 'resume-control' ? (
            <><span>{label}</span><strong>{t(locale, 'resumeControlCompact')}</strong></>
          ) : (
            <><Icon size={24} aria-hidden="true" />{label && <span>{label}</span>}</>
          )}
        </button>
      ))}
      <button type="button" data-testid="dock-collapse" aria-label={t(locale, 'dockHideControls')} {...arrowTouch} onClick={onCollapse}>
        <ChevronRight size={28} />
      </button>
    </nav>
  );

  if (showMouse) return (
    <MousePanel
      locale={locale}
      controls={{
        ...mousePanel,
        prefs: displayPrefs.mousePanel,
        save: next => updateDisplayPrefs({ mousePanel: next }),
      }}
      onOpenToolbar={() => onOpenMenu('toolbar')}
    />
  );

  return (
    <div className={`remote-capsule${viewOnly ? " view-only" : ""}`} data-testid="mobile-capsule" data-session-toolbar data-input-scope="local" {...dockEvents}
      onPointerDown={e => e.stopPropagation()}
      onContextMenu={e => e.preventDefault()}>
      <button type="button" data-testid="mobile-dock-expand" data-session-toolbar-entry {...arrowTouch}
        aria-label={t(locale, 'openSessionMenu')} onClick={event => {
          focusAfterExpand.current = event.detail === 0;
          onOpenMenu('toolbar');
        }}><ChevronLeft size={28} /></button>
      {!hostDenied && (viewOnly ? (
        <button type="button" className="capsule-resume" data-testid="resume-control" onClick={onResumeControl}>
          <Eye size={16} aria-hidden="true" />
          <span role="status">{t(locale, 'viewOnlyActive')}</span>
          <span>{t(locale, 'resumeControl')}</span>
        </button>
      ) : (
        <button type="button" data-testid="capsule-keyboard" aria-label={t(locale, 'keyboard')} onClick={onToggleKeyboard}><Keyboard size={24} aria-hidden="true" /><span>{t(locale, 'keyboard')}</span></button>
      ))}
    </div>
  );
}
