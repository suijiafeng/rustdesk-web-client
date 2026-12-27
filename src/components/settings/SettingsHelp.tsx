import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { HelpCircle } from 'lucide-react';
import { dropdownPosition } from '../../lib/dropdownPosition';
import { safeViewportBounds } from '../../lib/safeArea';
import { t, type Locale } from '../../lib/i18n';
import { useHomeStyle } from '../HomeStyleContext';

export function SettingsHelp({
  locale,
  label,
  description,
  descriptionId,
  testId,
  tipTestId,
  ariaLabel,
}: {
  locale: Locale;
  label: string;
  description: string;
  descriptionId?: string;
  testId?: string;
  tipTestId?: string;
  ariaLabel?: string;
}) {
  const homeStyle = useHomeStyle();
  const generatedId = useId();
  const id = descriptionId ?? generatedId;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [mode, setMode] = useState<'closed' | 'hover' | 'pinned'>('closed');
  const visible = mode !== 'closed';

  useEffect(() => () => clearTimeout(hideTimer.current), []);

  useLayoutEffect(() => {
    if (!visible) return;
    const trigger = triggerRef.current;
    const tip = tipRef.current;
    if (!trigger || !tip) return;

    const viewport = window.visualViewport;
    const narrowLayout = window.matchMedia('(max-width: 768px)');
    const settingsPane = trigger.closest('.rd-settings-main');
    const positionTip = () => {
      const bounds = safeViewportBounds(12);
      if (!narrowLayout.matches && settingsPane) {
        bounds.left = Math.max(bounds.left, settingsPane.getBoundingClientRect().left + 12);
      }
      // A tip portaled into a panel or dialog stays inside it, so the panel's overflow cannot clip it.
      const host = tip.parentElement;
      if (host && host !== document.body && host !== document.fullscreenElement) {
        const box = host.getBoundingClientRect();
        bounds.left = Math.max(bounds.left, box.left + 8);
        bounds.right = Math.min(bounds.right, box.right - 8);
        bounds.top = Math.max(bounds.top, box.top + 8);
        bounds.bottom = Math.min(bounds.bottom, box.bottom - 8);
      }
      const tipWidth = Math.min(300, Math.max(0, bounds.right - bounds.left));
      tip.style.width = `${tipWidth}px`;
      const position = dropdownPosition(
        trigger.getBoundingClientRect(), bounds, tipWidth, tip.scrollHeight + 2,
        narrowLayout.matches ? 'end' : 'start',
      );
      tip.style.maxHeight = `${position.maxHeight}px`;
      // A host with a transform or backdrop-filter becomes the containing block of fixed descendants.
      tip.style.left = '0px';
      tip.style.top = '0px';
      const origin = tip.getBoundingClientRect();
      tip.style.left = `${position.left - origin.left}px`;
      tip.style.top = `${position.top - origin.top}px`;
    };
    const dismiss = () => {
      clearTimeout(hideTimer.current);
      setMode('closed');
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !trigger.contains(event.target) && !tip.contains(event.target)) dismiss();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === 'Tab') {
        dismiss();
        return;
      }
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    const onScroll = (event: Event) => {
      if (event.target !== tip) dismiss();
    };

    positionTip();
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', positionTip);
    viewport?.addEventListener('resize', positionTip);
    viewport?.addEventListener('scroll', positionTip);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', positionTip);
      viewport?.removeEventListener('resize', positionTip);
      viewport?.removeEventListener('scroll', positionTip);
    };
  }, [visible, description]);

  const scheduleHoverClose = () => {
    if (mode !== 'hover') return;
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      setMode(current => current === 'hover' ? 'closed' : current);
    }, 150);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="rd-settings-help-button"
        data-testid={testId}
        aria-label={ariaLabel ?? t(locale, 'settingsHelpAria').replace('{setting}', label)}
        aria-describedby={id}
        aria-expanded={visible}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'mouse') return;
          clearTimeout(hideTimer.current);
          setMode(current => current === 'closed' ? 'hover' : current);
        }}
        onPointerLeave={scheduleHoverClose}
        onClick={() => {
          clearTimeout(hideTimer.current);
          setMode(current => current === 'pinned' ? 'closed' : 'pinned');
        }}
      >
        <HelpCircle size={16} aria-hidden="true" />
      </button>
      {visible ? createPortal(
        <span
          ref={tipRef}
          id={id}
          role="tooltip"
          data-testid={tipTestId}
          data-home-overlay={homeStyle}
          data-input-scope="local"
          className="rd-settings-help-tip"
          onPointerEnter={() => clearTimeout(hideTimer.current)}
          onPointerLeave={scheduleHoverClose}
        >
          {description}
        </span>,
        triggerRef.current?.closest('[role="dialog"]') ?? document.fullscreenElement ?? document.body,
      ) : <span id={id} hidden>{description}</span>}
    </>
  );
}
