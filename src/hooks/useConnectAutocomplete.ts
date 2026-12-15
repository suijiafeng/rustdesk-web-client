import { useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import { formatPrimaryId, hasDuplicatePeerId, type SavedDevice } from '../lib/devices';
import type { ConnectionMode } from '../types';

export interface ConnectAutocompleteOptions {
  devices: SavedDevice[];
  activeMode: ConnectionMode;
  peerId: string;
  host: string;
  disabled: boolean;
  includeDirect: boolean;
  allowEmptyQuery: boolean;
  excludeExactId: boolean;
  sortRecent: boolean;
}

export function useConnectAutocomplete({
  devices,
  activeMode,
  peerId,
  host,
  disabled,
  includeDirect,
  allowEmptyQuery,
  excludeExactId,
  sortRecent,
}: ConnectAutocompleteOptions) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement>(null);

  const matches = useMemo(() => {
    const query = (activeMode === 'id' ? peerId : host).trim().toLowerCase();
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
      if (excludeExactId && id === idQuery && !hasDuplicatePeerId(device, devices)) return false;
      return id.includes(idQuery) || device.alias?.toLowerCase().includes(query) ||
        device.hostname?.toLowerCase().includes(query);
    });
    if (sortRecent) filtered.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt);
    return filtered.slice(0, 5);
  }, [devices, peerId, host, activeMode, disabled, includeDirect, allowEmptyQuery, excludeExactId, sortRecent]);

  const showAutocomplete = open && matches.length > 0;

  const close = () => {
    setOpen(false);
    setActiveIndex(-1);
  };

  const onFormFocus = (event: FocusEvent<HTMLFormElement>) => {
    // Preserve the highlighted suggestion until the submit button handles the click.
    if (!event.target.closest('[role="combobox"], #rd-peer-suggestions, button[type="submit"]')) close();
  };

  const onContainerBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) close();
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

  useEffect(() => {
    if (showAutocomplete && activeIndex >= 0) {
      document.getElementById(`rd-peer-suggestion-${activeIndex}`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [showAutocomplete, activeIndex]);

  useEffect(() => {
    if (!showAutocomplete) return;
    const onPointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        close();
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
    onFormFocus,
    onContainerBlur,
    showAutocomplete,
    containerRef,
    comboboxProps,
    close,
  };
}
