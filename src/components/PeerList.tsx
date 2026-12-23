import { recordIssue } from '../lib/errorLog';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  FolderOpen,
  KeyRound,
  Laptop,
  Monitor,
  MoreHorizontal,
  Pencil,
  Server,
  Smartphone,
  Star,
  Trash2,
} from 'lucide-react';
import { formatPrimaryId, type SavedDevice } from '../lib/devices';
import { dropdownPosition } from '../lib/dropdownPosition';
import { safeViewportBounds } from '../lib/safeArea';
import { t, type Locale } from '../lib/i18n';
import { hasSavedPassword, type SavedPasswordKeys, type SavedPasswordMap } from '../lib/passwords';
import { ClearSavedPasswordDialog, ManualCopyDialog, RemoveDeviceDialog, RenameDeviceDialog } from './PeerDialogs';
import { DeviceIdentifier } from './DeviceIdentifier';

interface PeerListProps {
  locale: Locale;
  devices: SavedDevice[];
  savedPasswords?: SavedPasswordKeys | SavedPasswordMap;
  devicePasswordKey?: (device: SavedDevice) => string;
  listTab: 'recent' | 'favorites';
  searchQuery: string;
  layout: 'grid' | 'list';
  onSelect: (device: SavedDevice) => void;
  onFileTransfer?: (device: SavedDevice) => void;
  onToggleFavorite: (key: string) => void;
  onRename?: (key: string, alias: string) => void;
  onClearSavedPassword?: (key: string) => void;
  onRemove: (key: string) => void;
}

function formatCopyTarget(device: SavedDevice): string {
  if (device.mode === 'id') return (device.peerId ?? '').replace(/\s+/g, '');
  const port = device.port?.trim();
  return port && port !== '21118' ? formatPrimaryId(device) : (device.host ?? '').trim();
}

function positionMenu(trigger: HTMLButtonElement, menu: HTMLDivElement) {
  const anchor = trigger.getBoundingClientRect();
  const scrollArea = trigger.closest('.rd-mobile-scroll')?.getBoundingClientRect();
  const bounds = safeViewportBounds(8);
  if (scrollArea) {
    bounds.top = Math.max(bounds.top, scrollArea.top + 8);
    bounds.bottom = Math.min(bounds.bottom, scrollArea.bottom - 8);
  }
  if (anchor.bottom <= bounds.top || anchor.top >= bounds.bottom ||
      anchor.right <= bounds.left || anchor.left >= bounds.right) return false;
  menu.style.setProperty('--menu-width', `${bounds.right - bounds.left}px`);
  const position = dropdownPosition(anchor, bounds, menu.offsetWidth, menu.scrollHeight + 2);
  menu.style.left = `${position.left}px`;
  menu.style.top = `${position.top}px`;
  menu.style.maxHeight = `${position.maxHeight}px`;
  return true;
}

export function PlatformIcon({ platform, size = 19 }: { platform: string; size?: number }) {
  if (/android|ios|iphone|ipad/i.test(platform)) return <Smartphone size={size} />;
  if (/mac/i.test(platform)) return <Laptop size={size} />;
  if (/linux|ubuntu|debian|centos|arch|fedora/i.test(platform)) return <Server size={size} />;
  return <Monitor size={size} />;
}

export function PeerList({
  locale,
  devices,
  savedPasswords = {},
  devicePasswordKey = device => device.key,
  listTab,
  searchQuery,
  layout,
  onSelect,
  onFileTransfer,
  onToggleFavorite,
  onRename,
  onClearSavedPassword,
  onRemove,
}: PeerListProps) {
  const [menuKey, setMenuKey] = useState<string | null>(null);
  const [copyResult, setCopyResult] = useState<
    { failed: false; mode: SavedDevice['mode'] } | { failed: true; text: string; label: string } | null
  >(null);
  const [renameTarget, setRenameTarget] = useState<SavedDevice | null>(null);
  const [removeTarget, setRemoveTarget] = useState<SavedDevice | null>(null);
  const [clearTarget, setClearTarget] = useState<SavedDevice | null>(null);

  const listRef = useRef<HTMLUListElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const openFromEnd = useRef(false);
  const menuSequence = useRef(0);

  useLayoutEffect(() => {
    const trigger = menuTriggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const update = () => {
      if (!positionMenu(trigger, menu)) {
        if (menu.contains(document.activeElement)) trigger.focus({ preventScroll: true });
        setMenuKey(null);
      }
    };
    const onScroll = (event: Event) => {
      if (event.target !== menu) update();
    };
    const onOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !menu.contains(target) && !trigger.contains(target)) setMenuKey(null);
    };
    trigger.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    update();
    const items = menu.querySelectorAll('button');
    items[openFromEnd.current ? items.length - 1 : 0]?.focus();
    const observer = new ResizeObserver(update);
    observer.observe(trigger);
    observer.observe(menu);
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('focusin', onOutside);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', onScroll, true);
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('pointerdown', onOutside, true);
      document.removeEventListener('focusin', onOutside);
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', onScroll, true);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
    };
  }, [menuKey, layout]);

  useEffect(() => {
    if (!copyResult || copyResult.failed) return;
    const timer = window.setTimeout(() => setCopyResult(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copyResult]);

  const openMenu = (key: string, fromEnd = false) => {
    menuSequence.current++;
    openFromEnd.current = fromEnd;
    setMenuKey(key);
    setCopyResult(null);
  };

  const closeMenu = () => {
    menuTriggerRef.current?.focus({ preventScroll: true });
    setMenuKey(null);
  };

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab' || event.key === 'Escape') {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
      }
      closeMenu();
      return;
    }
    const items = [...event.currentTarget.querySelectorAll('button')];
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    switch (event.key) {
      case 'ArrowDown': next = (current + 1) % items.length; break;
      case 'ArrowUp': next = (current + items.length - 1) % items.length; break;
      case 'Home': next = 0; break;
      case 'End': next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    items[next]?.focus();
  };

  const handleCopy = async (device: SavedDevice, label: string) => {
    const trigger = menuTriggerRef.current;
    const sequence = menuSequence.current;
    closeMenu();
    const text = formatCopyTarget(device);
    try {
      await navigator.clipboard.writeText(text);
      if (sequence === menuSequence.current) setCopyResult({ failed: false, mode: device.mode });
    } catch (error) {
      void recordIssue('clipDenied', error, 'warning');
      // A delayed permissions prompt must not interrupt a later device action.
      if (sequence === menuSequence.current && document.activeElement === trigger) {
        setCopyResult({ text, label, failed: true });
      }
    }
  };

  const focusAfterRemoval = (key: string, favorite = false) => {
    const list = listRef.current;
    const index = devices.findIndex(device => device.key === key);
    const nextRow = list?.children[index + 1] ?? list?.children[index - 1];
    const target = nextRow?.querySelector<HTMLButtonElement>(favorite ? '[aria-pressed]' : '[aria-haspopup="menu"]') ??
      list?.closest('.rd-home-content')?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    requestAnimationFrame(() => target?.focus());
  };

  const renderActions = (device: SavedDevice, title: string, hasSavedPassword: boolean) => {
    const open = menuKey === device.key;
    const grid = layout === 'grid';
    const label = `${t(locale, 'deviceActionsAria')} ${title}`;
    const copyLabel = t(locale, device.mode === 'id' ? 'copyIdAction' : 'copyAddressAction');
    return (
      <div className={`flex items-center shrink-0 ${grid ? '-mr-1 -mt-1' : 'gap-0.5'}`} data-device-menu-root>
        <button
          type="button"
          className="rd-device-action-trigger favorite"
          aria-label={`${t(locale, device.favorite ? 'unfavoriteDevice' : 'favoriteDevice')} ${title}`}
          aria-pressed={device.favorite}
          onClick={() => {
            if (listTab === 'favorites') focusAfterRemoval(device.key, true);
            onToggleFavorite(device.key);
          }}
        >
          <Star size={grid ? 15 : 16} className={device.favorite ? 'text-[#f59e0b] fill-[#f59e0b]' : ''} />
        </button>
        <button
          type="button"
          className="rd-device-action-trigger"
          data-testid="device-menu-btn"
          ref={open ? menuTriggerRef : undefined}
          aria-label={label}
          aria-expanded={open}
          aria-haspopup="menu"
          aria-controls={open ? menuId : undefined}
          onKeyDown={event => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            openMenu(device.key, event.key === 'ArrowUp');
          }}
          onClick={() => open ? closeMenu() : openMenu(device.key)}
        >
          <MoreHorizontal size={grid ? 16 : 17} />
        </button>
        {open && (
          <div
            ref={menuRef}
            id={menuId}
            className="rd-device-menu"
            role="menu"
            aria-label={label}
            data-testid="device-action-menu"
            data-device-menu-root
            onKeyDown={onMenuKeyDown}
            onMouseDown={event => {
              if (!(event.target as Element).closest('button')) event.preventDefault();
            }}
            onContextMenu={event => event.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            {onFileTransfer && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="rd-device-menu-item"
                data-testid="device-menu-files"
                onClick={() => {
                  closeMenu();
                  onFileTransfer(device);
                }}
              >
                <FolderOpen size={14} />
                <span>{t(locale, 'fileTransfer')}</span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="rd-device-menu-item"
              data-testid="device-menu-copy"
              onClick={() => void handleCopy(device, copyLabel)}
            >
              <Copy size={14} />
              <span>{copyLabel}</span>
            </button>

            {onRename && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="rd-device-menu-item"
                data-testid="device-menu-rename"
                onClick={() => { closeMenu(); setRenameTarget(device); }}
              >
                <Pencil size={14} />
                <span>{t(locale, 'editAliasAction')}</span>
              </button>
            )}

            {hasSavedPassword && onClearSavedPassword && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="rd-device-menu-item"
                data-testid="device-menu-clear-password"
                onClick={() => {
                  closeMenu();
                  setClearTarget(device);
                }}
              >
                <KeyRound size={14} />
                <span>{t(locale, 'clearSavedPassword')}</span>
              </button>
            )}

            <div className="rd-device-menu-sep" role="separator" />

            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="rd-device-menu-item danger"
              data-testid="device-menu-remove"
              onClick={() => { closeMenu(); setRemoveTarget(device); }}
            >
              <Trash2 size={14} />
              <span>{t(locale, 'removeDevice')}</span>
            </button>
          </div>
        )}
      </div>
    );
  };

  if (devices.length === 0) {
    return (
      <div
        className="flex-1 flex flex-col items-center justify-center text-center py-16 px-6"
        data-testid="device-list"
        data-empty="true"
      >
        <div className="rd-empty-icon">
          {listTab === 'favorites' ? <Star size={22} /> : <Monitor size={22} />}
        </div>
        <p
          className="m-0 text-sm text-[var(--ink-soft)] max-w-[300px] leading-relaxed"
          data-testid="device-list-empty"
        >
          {searchQuery.trim()
            ? t(locale, 'noMatchingDevices')
            : listTab === 'favorites'
              ? t(locale, 'noFavorites')
              : t(locale, 'noRecentSessions')}
        </p>
      </div>
    );
  }

  return (
    <>
      <ul
        ref={listRef}
        className={layout === 'grid'
          ? 'list-none m-0 p-0 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5'
          : 'list-none m-0 p-0 rd-peer-list-panel'}
        data-testid="device-list"
      >
        {devices.map(device => {
          const title = device.alias || device.hostname || formatPrimaryId(device);
          const grid = layout === 'grid';
          const hasSaved = hasSavedPassword(savedPasswords, devicePasswordKey(device));
          const meta = [
            device.alias && device.hostname ? device.hostname : device.platform || null,
            device.mode === 'id' ? t(locale, 'modeId') : t(locale, 'modeDirect'),
          ].filter(Boolean).join(' · ');
          const saved = hasSaved && (
            <span className="inline-flex text-[var(--ok)] shrink-0" title={t(locale, 'savedPasswordIndicator')}>
              <KeyRound size={12} aria-label={t(locale, 'savedPasswordIndicator')} />
            </span>
          );
          return (
            <li
              key={device.key}
              className={grid ? 'rd-device-card relative' : 'rd-peer-list-row relative'}
              onContextMenu={event => {
                event.preventDefault();
                openMenu(device.key);
              }}
            >
              <div className={grid ? 'flex items-start gap-2.5' : 'contents'}>
                <button
                  type="button"
                  className="flex-1 min-w-0 flex items-center gap-3 text-left bg-transparent border-0 p-0"
                  onClick={() => onSelect(device)}
                >
                  <div className={`${grid ? 'w-10 h-10' : 'w-9 h-9'} rounded-xl bg-[var(--rd-icon-tile-bg)] text-[var(--accent)] flex items-center justify-center shrink-0`}>
                    <PlatformIcon platform={device.platform} size={grid ? 19 : 18} />
                  </div>
                  <div className={`min-w-0 flex-1 ${grid ? '' : 'sm:grid sm:grid-cols-[minmax(0,1fr)_168px_136px] sm:items-center sm:gap-4'}`}>
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-[14px] font-semibold text-[var(--ink)] truncate">{title}</span>
                      {!grid && saved}
                    </div>
                    <DeviceIdentifier device={device}
                      className={`text-xs font-mono-tabular font-medium text-[var(--rd-id-ink)] mt-0.5 ${grid ? '' : 'sm:mt-0'}`} />
                    {!grid && <div className="hidden sm:block text-xs text-[var(--ink-soft)] truncate text-right">{meta}</div>}
                  </div>
                </button>
                {renderActions(device, title, hasSaved)}
              </div>
              {grid && (
                <button
                  type="button"
                  className="w-full flex items-center justify-between gap-2 text-left bg-transparent border-0 p-0 pt-2.5 mt-2.5 border-t border-[var(--rd-divider)] text-xs text-[var(--ink-soft)]"
                  onClick={() => onSelect(device)}
                >
                  <span className="truncate">{meta}</span>
                  {saved}
                </button>
              )}
            </li>
          );
        })}
      </ul>

      <div role="status" aria-atomic="true">
        {copyResult && !copyResult.failed && (
          <div className="rd-device-copy-notice" data-testid="device-copy-notice">
            <Check size={15} className="text-[var(--ok)]" />
            {t(locale, copyResult.mode === 'id' ? 'copiedNotice' : 'copiedAddressNotice')}
          </div>
        )}
      </div>
      {copyResult?.failed && (
        <ManualCopyDialog
          locale={locale}
          label={copyResult.label}
          text={copyResult.text}
          onClose={() => setCopyResult(null)}
        />
      )}
      {renameTarget && (
        <RenameDeviceDialog
          locale={locale}
          device={renameTarget}
          onSave={(key, alias) => onRename?.(key, alias)}
          onClose={() => setRenameTarget(null)}
        />
      )}

      {clearTarget && (
        <ClearSavedPasswordDialog
          locale={locale}
          device={[clearTarget.alias || clearTarget.hostname, formatPrimaryId(clearTarget)].filter(Boolean).join(' · ')}
          onConfirm={() => onClearSavedPassword?.(devicePasswordKey(clearTarget))}
          onClose={() => setClearTarget(null)}
        />
      )}
      {removeTarget && (
        <RemoveDeviceDialog
          locale={locale}
          device={removeTarget}
          onConfirm={key => { focusAfterRemoval(key); onRemove(key); }}
          onClose={() => setRemoveTarget(null)}
        />
      )}
    </>
  );
}
