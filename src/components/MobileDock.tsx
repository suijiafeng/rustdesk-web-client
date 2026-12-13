import { useEffect, useLayoutEffect, useRef, type MouseEvent, type TouchEvent } from 'react';
import { Activity, ChevronLeft, ChevronRight, Eye, Hand, Keyboard, Languages, Layers2, Monitor, Mouse, MousePointer2, Pointer } from 'lucide-react';
import { MousePanel, type MouseControls } from './MousePanel';
import { t, type Locale } from '../lib/i18n';
import { TAP_SLOP_PX } from '../lib/gestures';
import type { MobilePanel } from './MobileSessionPanel';

interface Props {
  locale: Locale;
  activePanel: MobilePanel | null;
  touchMode: boolean;
  panActive: boolean;
  onTogglePan: () => void;
  mousePanel: MouseControls;
  diagnosticsOpen: boolean;
  viewOnly: boolean;
  onResumeControl: () => void;
  onToggleDiagnostics: () => void;
  onToggleTouchMode?: () => void;
  onToggleKeyboard: () => void;
  useRemoteIme: boolean;
  onToggleRemoteIme?: () => void;
  onCollapse: () => void;
  onOpenMenu: (panel: MobilePanel) => void;
}

export function MobileDock({
  locale,
  activePanel,
  touchMode,
  panActive, onTogglePan,
  mousePanel,
  diagnosticsOpen, viewOnly, onResumeControl,
  onToggleDiagnostics,
  onToggleTouchMode,
  onToggleKeyboard,
  useRemoteIme,
  onToggleRemoteIme,
  onCollapse,
  onOpenMenu,
}: Props) {
  const firstButton = useRef<HTMLButtonElement>(null);
  const focusAfterExpand = useRef(false);
  const swipe = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);
  const suppressTouchClick = useRef(false);
  useEffect(() => {
    const cancelMultiTouch = (event: globalThis.TouchEvent) => {
      if (event.touches.length > 1) swipe.current = null;
    };
    document.addEventListener('touchstart', cancelMultiTouch, { capture: true, passive: true });
    return () => document.removeEventListener('touchstart', cancelMultiTouch, true);
  }, []);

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
        if (!start.moved && Math.hypot(dx, dy) <= TAP_SLOP_PX) return;
        if ((activePanel ? dx : -dx) >= 24 && Math.abs(dx) >= 1.5 * Math.abs(dy)) {
          if (activePanel) onCollapse();
          else onOpenMenu('toolbar');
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
  useLayoutEffect(() => {
    if (activePanel && focusAfterExpand.current) {
      focusAfterExpand.current = false;
      firstButton.current?.focus({ preventScroll: true });
    }
  }, [activePanel]);
  const buttons = [
    {
      id: viewOnly ? 'resume-control' : 'dock-keyboard',
      label: t(locale, viewOnly ? 'viewOnlyActive' : 'keyboard'),
      Icon: viewOnly ? Eye : Keyboard,
      action: viewOnly ? onResumeControl : onToggleKeyboard,
      active: false,
      ariaLabel: viewOnly ? t(locale, 'resumeControl') : undefined,
      pressed: undefined,
      expanded: undefined,
    },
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
    ...(!touchMode && !viewOnly ? [{
      id: 'dock-mouse-buttons',
      label: t(locale, 'buttonPanel'),
      Icon: Mouse,
      action: mousePanel.show,
      active: false,
      ariaLabel: t(locale, 'mouseButtons'),
      expanded: mousePanel.open,
    }] : []),
    {
      id: 'dock-pan',
      label: t(locale, 'pan'),
      Icon: Hand,
      action: onTogglePan,
      active: panActive,
      ariaLabel: t(locale, 'pan'),
      pressed: panActive,
    },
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

  if (mousePanel.open && !touchMode && !viewOnly) return <MousePanel locale={locale} controls={mousePanel} />;

  if (panActive) return (
    <div className="remote-capsule pan-active" data-session-toolbar onPointerDown={e => e.stopPropagation()}>
      <button type="button" data-session-toolbar-entry data-testid="exit-pan" onClick={onTogglePan}>
        <Hand size={18} aria-hidden="true" />{t(locale, 'exitPan')}
      </button>
    </div>
  );

  if (activePanel) return (
    <nav className="remote-tools" data-testid="mobile-dock" data-session-toolbar aria-label={t(locale, 'session')} onPointerDown={e => e.stopPropagation()} {...dockEvents}>
      {buttons.map(({ id, label, Icon, action, active, ariaLabel, pressed, expanded }, index) => (
        <button key={id} type="button" data-testid={id} className={active ? 'selected' : ''}
          ref={index === 0 ? firstButton : undefined}
          data-session-toolbar-entry={index === 0 || undefined}
          aria-label={ariaLabel}
          title={label ? undefined : ariaLabel}
          aria-pressed={pressed}
          aria-expanded={expanded}
          onClick={action}>
          <Icon size={24} aria-hidden="true" />{label && <span>{label}</span>}
        </button>
      ))}
      <button type="button" data-testid="dock-collapse" aria-label={t(locale, 'dockHideControls')} {...arrowTouch} onClick={onCollapse}>
        <ChevronRight size={24} />
      </button>
    </nav>
  );

  return (
    <div className={`remote-capsule${viewOnly ? " view-only" : ""}`} data-testid="mobile-capsule" data-session-toolbar {...dockEvents}
      onPointerDown={e => e.stopPropagation()}
      onContextMenu={e => e.preventDefault()}>
      <button type="button" data-testid="mobile-dock-expand" data-session-toolbar-entry {...arrowTouch}
        aria-label={t(locale, 'openSessionMenu')} onClick={event => {
          focusAfterExpand.current = event.detail === 0;
          onOpenMenu('toolbar');
        }}><ChevronLeft /></button>
      {viewOnly ? (
        <button type="button" className="capsule-resume" data-testid="resume-control" onClick={onResumeControl}>
          <Eye size={16} aria-hidden="true" />
          <span role="status">{t(locale, 'viewOnlyActive')}</span>
          <span>{t(locale, 'resumeControl')}</span>
        </button>
      ) : (
        <button type="button" data-testid="capsule-keyboard" aria-label={t(locale, 'keyboard')} onClick={onToggleKeyboard}><Keyboard /></button>
      )}
    </div>
  );
}
