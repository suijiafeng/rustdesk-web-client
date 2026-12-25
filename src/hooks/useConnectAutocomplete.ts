import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FocusEvent, type KeyboardEvent } from 'react';
import { formatPeerId, formatPrimaryId, hasDuplicatePeerId, type ConnectionTarget, type SavedDevice } from '../lib/devices';
import { serverIdentity } from '../lib/directWss/profiles';
import { safeViewportBounds } from '../lib/safeArea';
import type { ConnectionMode } from '../types';

export interface ConnectAutocompleteOptions {
  devices: SavedDevice[];
  currentServer: Pick<ConnectionTarget, 'idServer' | 'serverKey'>;
  activeMode: ConnectionMode;
  peerId: string;
  handleIdInputChange: (raw: string) => void;
  host: string;
  disabled: boolean;
  includeDirect: boolean;
  allowEmptyQuery: boolean;
  excludeExactId: boolean;
  sortRecent: boolean;
}

export function useConnectAutocomplete({
  devices,
  currentServer: { idServer, serverKey },
  activeMode,
  peerId,
  handleIdInputChange,
  host,
  disabled,
  includeDirect,
  allowEmptyQuery,
  excludeExactId,
  sortRecent,
}: ConnectAutocompleteOptions) {
  const [menu, setMenu] = useState<'closed' | 'open' | 'blurred'>('closed');
  const open = menu === 'open';
  const setOpen = (value: boolean) => setMenu(value ? 'open' : 'closed');
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement>(null);

  const query = (activeMode === 'id' ? peerId : host).trim().toLowerCase();
  const candidates = useMemo(() => {
    const idQuery = query.replace(/\s+/g, '');
    if (disabled) return [];
    if (!includeDirect && activeMode !== 'id') return [];
    if (!allowEmptyQuery && !query) return [];
    const filtered = devices.filter(device => {
      if (device.mode !== activeMode) return false;
      if (activeMode === 'direct') {
        return Boolean(device.host && (formatPrimaryId(device).toLowerCase().includes(query) ||
          device.alias?.toLowerCase().includes(query) || device.hostname?.toLowerCase().includes(query)));
      }
      if (!device.peerId) return false;
      const id = device.peerId.replace(/\s+/g, '').toLowerCase();
      if (excludeExactId && id === idQuery && !hasDuplicatePeerId(device, devices)) {
        const server = { idServer: device.idServer || idServer, serverKey: device.serverKey ?? serverKey };
        if (serverIdentity(server) === serverIdentity({ idServer, serverKey })) return false;
      }
      return id.includes(idQuery) || device.alias?.toLowerCase().includes(query) ||
        device.hostname?.toLowerCase().includes(query);
    });
    if (sortRecent) filtered.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt);
    return filtered;
  }, [devices, query, activeMode, disabled, includeDirect, allowEmptyQuery, excludeExactId, sortRecent, idServer, serverKey]);

  const matches = candidates.slice(0, 5);
  const showAutocomplete = open && matches.length > 0;
  // A literal target takes precedence over a name. Check uniqueness before truncating
  // the list, and let Escape dismiss suggestions for a manually entered custom ID.
  const exactNames = menu !== 'closed' && query && !/^\d+$/.test(query) &&
    !devices.some(d => d.mode === activeMode && (d.mode === 'id' ? d.peerId : d.host)?.toLowerCase() === query)
    ? candidates.filter(d => d.alias?.toLowerCase() === query || d.hostname?.toLowerCase() === query)
    : [];

  const close = (reason?: 'blur') => {
    // Moving to the password field hides the list without making its exact name a literal ID.
    setMenu(prev => reason === 'blur' && prev !== 'closed' ? 'blurred' : 'closed');
    setActiveIndex(-1);
  };

  const onPeerIdChange = (event: ChangeEvent<HTMLInputElement>) => {
    setOpen(true);
    setActiveIndex(-1);
    const input = event.currentTarget;
    const { value, selectionStart: caret } = input;
    const edit = event.nativeEvent as InputEvent;
    handleIdInputChange(value);
    if (edit.isComposing || caret === null || caret !== input.selectionEnd || /[^\d\s]/.test(value)) return;
    const formatted = formatPeerId(value.replace(/\s/g, ''));
    if (value === formatted) return;
    // Count digits, not the spaces React adds or moves. Delete crosses a separator
    // to the right and Backspace crosses it to the left.
    const before = value.slice(0, caret).replace(/\s/g, '');
    let next = formatPeerId(before).length;
    if (formatted[next] === ' ' && (value[caret - 1] === ' ' || edit.inputType === 'deleteContentForward')) next++;
    queueMicrotask(() => {
      if (input !== document.activeElement || input.value !== formatted) return;
      input.setSelectionRange(next, next);
      if (next === formatted.length) input.scrollLeft = input.scrollWidth;
    });
  };

  const onFormFocus = (event: FocusEvent<HTMLFormElement>) => {
    // Preserve the highlighted suggestion until the submit button handles the click.
    if (!event.target.closest('[role="combobox"], #rd-peer-suggestions, button[type="submit"]')) close('blur');
  };

  const onContainerBlur = (event: FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) close('blur');
  };

  const comboboxProps = {
    role: 'combobox',
    'aria-autocomplete': 'list' as const,
    'aria-expanded': showAutocomplete,
    'aria-controls': showAutocomplete ? 'rd-peer-suggestions' : undefined,
    'aria-activedescendant': showAutocomplete && matches[activeIndex] ? `rd-peer-suggestion-${activeIndex}` : undefined,
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;
      if (!showAutocomplete && e.key === 'ArrowDown' && matches.length > 0) {
        e.preventDefault();
        setOpen(true);
        setActiveIndex(0);
        return;
      }
      if (!showAutocomplete) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((prev) => (prev + 1) % matches.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((prev) => (prev <= 0 ? matches.length - 1 : prev - 1));
      } else if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    },
  };

  useLayoutEffect(() => {
    if (!showAutocomplete) return;
    const box = containerRef.current;
    const pane = box?.closest<HTMLElement>('.rd-mobile-home-body');
    const list = box?.querySelector<HTMLElement>('#rd-peer-suggestions');
    if (!box || !pane || !list) return;
    const desktop = Boolean(pane.closest('.rd-desktop-home'));
    if (!desktop && !window.matchMedia('(pointer: coarse)').matches) return;
    const viewport = desktop ? window.visualViewport : null;
    // The field anchors the popup. Only its visible row count depends on the keyboard.
    const fitList = () => {
      const row = list.firstElementChild?.getBoundingClientRect().height;
      if (!row) return;
      const bounds = pane.getBoundingClientRect();
      const bottom = desktop ? Math.min(bounds.bottom, safeViewportBounds(0).bottom) : bounds.bottom;
      let available = bottom - list.getBoundingClientRect().top - 4;
      const style = getComputedStyle(list);
      // Account for the picker insets so at least one whole row remains reachable.
      const insets = [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth]
        .reduce((sum, value) => sum + (parseFloat(value) || 0), 0);
      const minimum = row + insets;
      if (available < minimum) {
        const needed = minimum - available;
        const maxShift = Math.max(0, box.getBoundingClientRect().top - bounds.top - 4);
        const before = pane.scrollTop;
        pane.scrollTop += Math.min(needed, maxShift);
        available += pane.scrollTop - before;
      }
      const height = desktop ? Math.floor(Math.max(0, available - insets) / row) * row + insets : available;
      list.style.setProperty('--suggestion-space', `${Math.max(minimum, height)}px`);
    };
    const observer = new ResizeObserver(fitList);
    observer.observe(pane);
    observer.observe(box);
    viewport?.addEventListener('resize', fitList);
    viewport?.addEventListener('scroll', fitList);
    return () => {
      observer.disconnect();
      viewport?.removeEventListener('resize', fitList);
      viewport?.removeEventListener('scroll', fitList);
      list.style.removeProperty('--suggestion-space');
    };
  }, [showAutocomplete]);

  useEffect(() => {
    if (showAutocomplete && activeIndex >= 0) {
      document.getElementById(`rd-peer-suggestion-${activeIndex}`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [showAutocomplete, activeIndex]);

  useEffect(() => {
    if (!showAutocomplete) return;
    const onPointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        close('blur');
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [showAutocomplete]);

  return {
    open,
    setOpen,
    activeIndex,
    setActiveIndex,
    matches,
    activeSuggestion: showAutocomplete ? matches[activeIndex] : undefined,
    exactNameMatch: exactNames.length === 1 ? exactNames[0] : undefined,
    onFormKeyDown: (event: KeyboardEvent<HTMLFormElement>) => {
      if (event.key === 'Enter' && event.repeat && !event.nativeEvent.isComposing) event.preventDefault();
    },
    onFormFocus,
    onPeerIdChange,
    onContainerBlur,
    showAutocomplete,
    containerRef,
    comboboxProps,
    close,
  };
}
