import { useLayoutEffect, type RefObject } from 'react';
import { hasOpenModalOrListbox } from '../lib/inputScope';

const menuRegions = '.sheet-menu, .remote-tools, .remote-menu-panel, .mobile-link-badge:not([hidden]), .diag-overlay[data-mobile]';

function tabStops(root: Element) {
  return Array.from(root.querySelectorAll<HTMLElement>('button:enabled, input:enabled, [tabindex="0"]:not(:disabled)'))
    .filter(element => element.tabIndex >= 0 && element.getClientRects().length);
}

export function useSessionControlFocus(stageRef: RefObject<HTMLElement | null>, live: boolean, menuOpen: boolean) {
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage || !live) return;

    // A permission change can remove a focused control. A width breakpoint can
    // hide it without rendering React at all. Let normal focus transfers finish.
    const onFocusOut = ({ target, relatedTarget }: FocusEvent) => {
      if (relatedTarget || !(target instanceof HTMLElement)) return;
      const region = target.closest('.rd-desktop-toolbar, .remote-tools, .remote-capsule, .sheet-menu, .remote-menu-panel');
      if (!region) return;
      queueMicrotask(() => {
        if (!region.isConnected || document.activeElement !== document.body ||
            (target.getClientRects().length && !target.matches(':disabled'))) return;
        tabStops(region)[0]?.focus();
      });
    };

    // The mobile panel, dock and connection badge are siblings, but form one
    // keyboard sequence. Native Tab handles all steps except the two ends.
    const onTab = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
      const target = event.target;
      const lostFocus = target === document.body || target === stage || target === stage.querySelector('[data-remote-capture]');
      if (!lostFocus && (event.defaultPrevented || !(target instanceof Element) ||
          !stage.contains(target) || !target.closest(menuRegions))) return;
      if (hasOpenModalOrListbox(document)) return;
      const items = Array.from(stage.querySelectorAll(menuRegions)).flatMap(tabStops);
      if (!items.length || (!lostFocus && target !== (event.shiftKey ? items[0] : items.at(-1)))) return;
      event.preventDefault();
      (event.shiftKey ? items.at(-1) : items[0])?.focus();
    };
    stage.addEventListener('focusout', onFocusOut);
    if (menuOpen) document.addEventListener('keydown', onTab);
    return () => {
      stage.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('keydown', onTab);
    };
  }, [stageRef, live, menuOpen]);
}
