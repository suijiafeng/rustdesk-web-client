import { useLayoutEffect, useRef } from 'react';
import { Activity, ChevronLeft, ChevronRight, Eye, Keyboard, Languages, Layers2, Monitor, MousePointer2, Pointer } from 'lucide-react';
import { t, type Locale } from '../lib/i18n';
import type { MobilePanel } from './MobileSessionPanel';

interface Props {
  locale: Locale;
  activePanel: MobilePanel | null;
  touchMode: boolean;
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
    <nav className="remote-tools" data-testid="mobile-dock" data-session-toolbar aria-label={t(locale, 'session')} onPointerDown={e => e.stopPropagation()}>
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
      <button type="button" data-testid="dock-collapse" aria-label={t(locale, 'dockHideControls')} onClick={onCollapse}>
        <ChevronRight size={24} />
      </button>
    </nav>
  );

  return (
    <div className={`remote-capsule${viewOnly ? " view-only" : ""}`} data-testid="mobile-capsule" data-session-toolbar
      onPointerDown={e => e.stopPropagation()}
      onContextMenu={e => e.preventDefault()}>
      <button type="button" data-testid="mobile-dock-expand" data-session-toolbar-entry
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
