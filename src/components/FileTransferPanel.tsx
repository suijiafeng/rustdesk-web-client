import { Fragment, type RefObject, useContext, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CornerLeftUp,
  File as FileIcon,
  FileArchive,
  FileCode,
  FileImage,
  FileText,
  Folder,
  Minus,
  MonitorCheck,
  RefreshCw,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { t, type I18nKey, type Locale } from '../lib/i18n';
import { ConfirmDialog } from './RestartAction';
import { MobileToolbar } from './MobileDock';
import { SessionUIContext } from './SessionContext';
import '../styles/fileTransfer.css';

import { useFileDrop } from '../hooks/useFileDrop';
import type { FileTransferView, TransferEntry, TransferProgress } from '../lib/fileTransferTypes';

export interface FileTransferPanelProps extends FileTransferView {
  locale: Locale;
  onOpenDirectory: (entry: TransferEntry) => void;
  onGoUp: () => void;
  onNavigateTo?: (path: string) => void;
  onRefresh: () => void;
  onUpload: (file: File, discardUrl?: string) => void;
  onUploadFiles?: (files: readonly File[], discardUrl?: string) => void;
  skippedDirectories?: number;
  onSkipUploadConflict?: () => void;
  onConfirmDeferredUploads?: () => void;
  onCancelDeferredUploads?: () => void;
  onRemoveQueuedUpload?: (id: number) => void;
  onClearUploadQueue?: () => void;
  onDownload: (entry: TransferEntry, discardUrl?: string) => void;
  onPauseDownload: () => void;
  onResumeDownload: () => void;
  onRestartDownload: () => void;
  onDismissResult?: (transfer: TransferProgress, discardUrl?: string) => void;
  onSaveRequested: (url: string) => boolean | void;
  onCancel: () => void;
  onRetry?: () => void;
  desktopDisconnected?: boolean;
  minimized?: boolean;
  switchRequested?: boolean;
  enqueueFilesRef?: RefObject<((files: readonly File[], skippedDirectories: number) => boolean) | null>;
  onMinimize?: () => void;
  onClose: () => void;
}

const sizeUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];

function formatSize(bytes: number, locale: Locale) {
  const unit = bytes > 0 ? Math.min(Math.floor(Math.log2(bytes) / 10), sizeUnits.length - 1) : 0;
  return `${(bytes / 1024 ** unit).toLocaleString(locale, { maximumFractionDigits: unit === 0 ? 0 : 1 })} ${sizeUnits[unit]}`;
}

function transferLabel({ status, direction, finalizing, saving, copying, saved, saveRequested, verifying, checking }: TransferProgress): I18nKey {
  if (checking) return 'fileCheckingUpload';
  if (status === 'cancelled') return 'fileCancelled';
  if (status === 'unconfirmed') return 'fileUploadStatusUnconfirmed';
  if (status === 'error') return 'fileTransferFailed';
  if (status === 'paused') return saving ? 'fileSavingLocally' : 'filePaused';
  if (copying) return 'fileSavingLocally';
  if (saved) return 'fileSaved';
  if (status === 'done') return direction === 'upload' ? 'fileUploaded' : saveRequested ? 'fileSaveRequested' : 'fileDownloaded';
  if (saving) return 'fileSavingLocally';
  if (verifying) return 'fileVerifyingCheckpoint';
  if (finalizing) return 'fileUploadAwaitingConfirmation';
  return direction === 'upload' ? 'fileUploading' : 'fileDownloading';
}

function transferTone({ status, finalizing }: TransferProgress): 'accent' | 'good' | 'warn' | 'bad' | 'neutral' {
  if (status === 'error') return 'bad';
  if (status === 'paused' || status === 'unconfirmed' || (status === 'active' && finalizing)) return 'warn';
  if (status === 'done') return 'good';
  if (status === 'active') return 'accent';
  return 'neutral';
}

const ARCHIVE_EXT = /\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar|dmg|iso)$/i;
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|heic|avif)$/i;
const CODE_EXT = /\.(?:json|jsx?|tsx?|mjs|cjs|py|rs|go|java|c|cpp|h|hpp|css|scss|html?|xml|ya?ml|toml|sh|zsh|bash|sql|ini|conf)$/i;
const DOC_EXT = /\.(?:pdf|md|txt|docx?|xlsx?|pptx?|csv|log|rtf)$/i;

function fileIconMeta(name: string): { Icon: typeof FileIcon; tone: 'archive' | 'image' | 'code' | 'doc' | 'default' } {
  if (ARCHIVE_EXT.test(name)) return { Icon: FileArchive, tone: 'archive' };
  if (IMAGE_EXT.test(name)) return { Icon: FileImage, tone: 'image' };
  if (CODE_EXT.test(name)) return { Icon: FileCode, tone: 'code' };
  if (DOC_EXT.test(name)) return { Icon: FileText, tone: 'doc' };
  return { Icon: FileIcon, tone: 'default' };
}

const PAGE_SIZE = 64;
const MAX_DIRECTORY_POSITIONS = 32;
type DirectoryPosition = { page: number; scrollTop?: number; folder?: { name: string; keyboard: boolean } };

function rememberDirectory(positions: Map<string, DirectoryPosition>, path: string, position: DirectoryPosition) {
  positions.delete(path);
  positions.set(path, position);
  if (positions.size > MAX_DIRECTORY_POSITIONS) positions.delete(positions.keys().next().value!);
}

function DirectoryEntries({ locale, path, entries, busy, loading, positions, unfiltered, blockDownloads, onOpenDirectory, onDownload }: {
  locale: Locale;
  path: string;
  entries: readonly TransferEntry[];
  busy: boolean;
  blockDownloads: boolean;
  loading: boolean;
  positions: RefObject<Map<string, DirectoryPosition>>;
  unfiltered?: readonly TransferEntry[];
  onOpenDirectory: (entry: TransferEntry) => void;
  onDownload: (entry: TransferEntry, button: HTMLButtonElement) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const openedFolder = useRef<DirectoryPosition['folder']>(undefined);
  const filtered = !!unfiltered;
  const [requestedPage, setPage] = useState(() => filtered ? 0 : positions.current.get(path)?.page ?? 0);
  const lastPage = Math.ceil(entries.length / PAGE_SIZE) - 1;
  const page = Math.min(requestedPage, lastPage);
  const start = page * PAGE_SIZE;
  const label = (key: I18nKey) => t(locale, key);
  // Filtered results use their own scroll area. Restore the original directory on clear.
  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    if (filtered) {
      element.scrollTop = 0;
      return;
    }
    const history = positions.current;
    const prior = history.get(path);
    element.scrollTop = prior?.page === page ? prior.scrollTop ?? 0 : 0;
    if (prior?.page === page && prior.folder) {
      const folder = prior.folder;
      const target = Array.from(element.querySelectorAll<HTMLButtonElement>('.file-entry-folder'))
        .find(button => button.value === folder.name);
      if (prior.scrollTop === undefined) target?.scrollIntoView({ block: 'nearest' });
      if (folder.keyboard) target?.focus({ preventScroll: true });
    }
    return () => {
      rememberDirectory(history, path, { page, scrollTop: element.scrollTop, folder: openedFolder.current });
      openedFolder.current = undefined;
    };
  }, [path, page, positions, filtered]);

  return <div className="file-transfer-list" ref={list} aria-busy={loading}>
    {lastPage > 0 && <nav className="file-pagination" aria-label={label('fileRemoteFolder')}>
      <button type="button" aria-label={label('filePreviousPage')} title={label('filePreviousPage')}
        aria-disabled={page === 0} onClick={() => setPage(Math.max(0, page - 1))}>
        <ChevronLeft aria-hidden="true" size={18} />
      </button>
      <span role="status">{label('filePageRange')
        .replace('{start}', String(start + 1))
        .replace('{end}', String(Math.min(start + PAGE_SIZE, entries.length)))
        .replace('{total}', String(entries.length))}</span>
      <button type="button" aria-label={label('fileNextPage')} title={label('fileNextPage')}
        aria-disabled={page === lastPage} onClick={() => setPage(Math.min(lastPage, page + 1))}>
        <ChevronRight aria-hidden="true" size={18} />
      </button>
    </nav>}
    <ul aria-label={label('fileRemoteFolder')}>
      {entries.slice(start, start + PAGE_SIZE).map(entry => {
        if (entry.kind === 'directory') {
          return <li key={entry.name}>
            <button type="button" className="file-entry file-entry-folder" disabled={busy} value={entry.name}
              onClick={event => {
                const folder = { name: entry.name, keyboard: event.detail === 0 };
                if (unfiltered) {
                  // A filtered row's scroll offset is unrelated to its position in the full directory.
                  rememberDirectory(positions.current, path, { page: Math.floor(unfiltered.indexOf(entry) / PAGE_SIZE), folder });
                } else openedFolder.current = folder;
                onOpenDirectory(entry);
              }}>
              <Folder aria-hidden="true" className="file-entry-icon" />
              <bdi className="file-entry-name">{entry.name}</bdi>
              <ChevronRight aria-hidden="true" className="file-entry-hint" />
              <span className="file-mobile-action">{label('fileOpenFolder')}</span>
            </button>
          </li>;
        }
        const { Icon, tone } = fileIconMeta(entry.name);
        return <li key={entry.name}>
          <div className="file-entry">
            <Icon aria-hidden="true" className={`file-entry-icon file-icon-${tone}`} />
            <bdi className="file-entry-name">{entry.name}</bdi>
            <small>{formatSize(entry.size, locale)}</small>
            <button type="button" className="file-entry-download"
              aria-label={`${label('fileDownload')} ${entry.name}`} title={label('fileDownload')}
              disabled={busy || blockDownloads} onClick={e => onDownload(entry, e.currentTarget)}>
              <ArrowDownToLine aria-hidden="true" />
              <span className="file-mobile-action">{label('fileDownload')}</span>
            </button>
          </div>
        </li>;
      })}
    </ul>
  </div>;
}

function TransferName({ name }: { name: string }) {
  const id = useId();
  const chars = Array.from(name);
  if (chars.length <= 12 || !('showPopover' in HTMLElement.prototype)) {
    return <bdi className="file-entry-name" title={name}>{name}</bdi>;
  }
  // Keep the version and extension visible even when two file names start identically.
  return <>
    <button type="button" className="file-entry-name file-compact-name" title={name}
      aria-label={name} popoverTarget={id}>
      <bdi>{chars.slice(0, -10).join('')}</bdi><bdi>{chars.slice(-10).join('')}</bdi>
    </button>
    <div id={id} className="file-peer-details file-name-details" popover="auto"><bdi>{name}</bdi></div>
  </>;
}

function QueueAction({ locale, action, count, compact, onConfirm }: {
  compact?: boolean;
  locale: Locale;
  action: 'clear' | 'cancel';
  count: number;
  onConfirm: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const clear = action === 'clear';
  const label = t(locale, clear ? 'fileClearQueue' : 'fileCancelUploads');
  return <>
    <button type="button" className={clear ? 'file-queue-clear' : 'rd-btn'}
      data-testid={clear ? 'file-queue-clear' : 'file-transfer-cancel'}
      aria-label={label} onClick={() => count > 1 ? setAsking(true) : onConfirm()}>
      {compact && clear ? <Trash2 size={16} aria-hidden="true" /> : label}
    </button>
    <ConfirmDialog open={asking} locale={locale} title={label}
      description={t(locale, clear ? 'fileClearQueueDetail' : 'fileCancelUploadsDetail').replace('{count}', String(count))}
      confirmLabel={label} onClose={() => setAsking(false)} onConfirm={onConfirm} />
  </>;
}

function subscribeFullscreen(onStoreChange: () => void): () => void {
  document.addEventListener('fullscreenchange', onStoreChange);
  return () => document.removeEventListener('fullscreenchange', onStoreChange);
}

function getPortalTarget(): Element {
  return document.fullscreenElement ?? document.body;
}

export function FileTransferPanel(p: FileTransferPanelProps) {
  const ui = useContext(SessionUIContext);
  const portalTarget = useSyncExternalStore(subscribeFullscreen, getPortalTarget);
  const mobileSession = !!ui?.isTouchLayout && !!p.onMinimize;
  const titleId = useId();
  const directoryPositions = useRef(new Map<string, DirectoryPosition>());
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const uploadButton = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const breadcrumbsNav = useRef<HTMLElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const transferTrigger = useRef<HTMLElement | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [skippedFolders, setSkippedFolders] = useState(p.skippedDirectories ?? 0);
  const [filter, setFilter] = useState<{ path: string; query: string } | null>(null);
  if (filter && filter.path !== p.path) setFilter(null);
  const searchQuery = mobileSession ? '' : filter?.query ?? '';
  const setSearchQuery = (query: string) => setFilter(query ? { path: p.path, query } : null);
  const [queueOpen, setQueueOpen] = useState(true);
  const [discard, setDiscard] = useState<{
    url: string; closing: boolean; proceed: (discardUrl?: string) => void;
  } | null>(null);
  const label = (key: I18nKey) => t(p.locale, key);
  const { transfer, uploadQueue } = p;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const mobileFailure = mobileSession && transfer?.status === 'error' && !p.uploadConflict && p.phase === 'ready';
  if (detailsOpen && !mobileFailure) setDetailsOpen(false);
  const uploadLabel = label(p.uploadBusy || uploadQueue.length ? 'fileAddUploads' : mobileSession ? 'fileUploadShort' : 'fileUpload');
  const active = transfer?.status === 'active';
  const paused = transfer?.status === 'paused';
  const canContinue = !p.loading && (p.phase === 'ready' || p.phase === 'error' && !!p.onRetry);
  const offerResume = paused && !p.autoResuming;
  const readyToSave = transfer?.status === 'done' && transfer.direction === 'download' && !!transfer.downloadUrl;
  const needsSave = readyToSave && !transfer.saveRequested;
  const waitingForWrite = active && transfer.finalizing;
  const pendingDrop = Boolean(p.deferredUploadCount);
  const hasActiveTransfer = active || paused || Boolean(p.uploadBusy) || uploadQueue.length > 0;
  const busy = p.phase !== 'ready' || p.loading || hasActiveTransfer || !!transfer?.copying;
  const canQueueUpload =
    p.phase === 'ready' &&
    p.canUpload === true && !transfer?.copying && !pendingDrop && !p.uploadConflict &&
    (!p.loading || Boolean(p.uploadBusy)) &&
    !((active || paused) && transfer?.direction === 'download');
  const queueUpload = (files: readonly File[], discardUrl?: string) => {
    if (!files.length) return;
    if (p.onUploadFiles) p.onUploadFiles(files, discardUrl);
    else p.onUpload(files[0], discardUrl);
  };
  const sorted = useMemo(() => {
    const collator = new Intl.Collator(p.locale, { numeric: true, sensitivity: 'base' });
    return [...p.entries].sort((a, b) => a.kind === b.kind
      ? collator.compare(a.name, b.name)
      : a.kind === 'directory' ? -1 : 1);
  }, [p.entries, p.locale]);
  const normalizedQuery = searchQuery.trim().normalize('NFC').toLowerCase();
  const visibleEntries = useMemo(
    () => normalizedQuery ? sorted.filter(entry => entry.name.normalize('NFC').toLowerCase().includes(normalizedQuery)) : sorted,
    [sorted, normalizedQuery],
  );
  const keepListing = !!p.path && (hasActiveTransfer || (readyToSave && p.loading));
  const showEntries = p.phase !== 'awaitingApproval' && (keepListing || (p.phase === 'ready' && !p.loading));
  const showSearch = !mobileSession && (p.phase === 'ready' || keepListing) && (p.entries.length > 0 || searchQuery.length > 0);
  const canInspectPeer = p.peerTarget && 'showPopover' in HTMLElement.prototype;
  const progressPercent = !transfer ? 0
    : transfer.status === 'done' ? 100
    : transfer.total > 0
      ? Math.min(transfer.done < transfer.total ? 99 : 100, Math.floor((transfer.done / transfer.total) * 100))
      : 0;

  useLayoutEffect(() => {
    const element = dialog.current;
    if (p.minimized || !element) return;
    if (!element.open) element.showModal();
    return () => element?.close();
  }, [p.minimized, portalTarget]);
  useLayoutEffect(() => {
    const nav = breadcrumbsNav.current;
    if (!nav || p.minimized) return;
    const revealFolder = () => { nav.scrollLeft = nav.scrollWidth; };
    revealFolder();
    const observer = new ResizeObserver(revealFolder);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [p.path, p.minimized, portalTarget]);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    const panel = dialog.current;
    const leavingStatus = !active && !paused && focused?.matches('.file-status-pill');
    if (!panel?.open || (!leavingStatus && focused !== document.body && focused !== panel && !focused?.matches(':disabled'))) return;
    // Focus the status, never a destructive action when the initiating button becomes disabled.
    const trigger = transferTrigger.current;
    const next = result.current?.querySelector<HTMLElement>(active || paused ? '[role="status"]' : 'a[href], button.rd-btn:enabled:not(.file-dismiss)')
      ?? (trigger?.isConnected && !trigger.matches(':disabled') ? trigger : null)
      ?? panel.querySelector<HTMLElement>('button:enabled');
    next?.focus({ preventScroll: true });
  });
  if (confirmClose && !hasActiveTransfer && !pendingDrop) setConfirmClose(false);
  const guardDownload = (proceed: (discardUrl?: string) => void, closing = false) => {
    if (transfer?.downloadUrl && !transfer.saveRequested && !transfer.copying) setDiscard({ url: transfer.downloadUrl, closing, proceed });
    else proceed();
  };
  const enqueueFiles = (files: readonly File[], skippedDirectories: number): boolean => {
    if (!canQueueUpload) return false;
    setSkippedFolders(skippedDirectories);
    if (!files.length) return skippedDirectories > 0;
    guardDownload(url => queueUpload(files, url));
    return true;
  };
  const { active: dropActive, handlers: dropHandlers } = useFileDrop({
    enabled: canQueueUpload,
    stopPropagation: true,
    onFiles: enqueueFiles,
  });
  useImperativeHandle(p.enqueueFilesRef, () => enqueueFiles);
  const requestClose = () => {
    if (transfer?.copying) return;
    if (hasActiveTransfer || pendingDrop) setConfirmClose(true);
    else guardDownload(p.onClose, true);
  };
  const error = p.autoResuming ? null : p.error || (p.phase === 'error'
    ? label(transfer?.status === 'unconfirmed' ? 'fileUploadUnconfirmed' : 'fileTransferFailed')
    : null);
  const retrying = p.autoResuming && !transfer?.saving && p.phase !== 'awaitingApproval';
  const retryMessage = p.retryIn === 'offline' ? label('fileWaitingForNetwork')
    : typeof p.retryIn === 'number' ? label('fileRetryIn').replace('{seconds}', String(p.retryIn))
    : label('fileAutoResuming');
  const statusText = retrying ? retryMessage : transfer && label(transferLabel(transfer));
  const compactStatus = mobileFailure ? label(transfer.direction === 'upload' ? 'fileUploadFailed' : 'fileDownloadFailed')
    : paused && !retrying && !transfer.saving ? label('filePausedShort') : statusText;
  const showDismiss = mobileSession && p.onDismissResult && !active && !paused && !p.uploadConflict && !uploadQueue.length;
  const explainUpload = p.phase === 'ready' && !p.loading && p.canUpload === false;
  const isWindowsRootCrumb = p.breadcrumbs.length > 1 && /^(?:[A-Za-z]:|\\\\)/.test(p.breadcrumbs[1].label);

  return createPortal(
    <>
      <dialog ref={dialog} className={`file-transfer${dropActive ? ' file-transfer-drop-active' : ''}`} data-session-confirm data-input-scope="local" data-testid="file-transfer-panel"
        data-mobile-session={mobileSession || undefined} aria-labelledby={titleId}
        onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
        {...dropHandlers}
        onKeyDown={e => {
          if (e.key === 'Escape' && !e.nativeEvent.isComposing &&
              (!('showPopover' in HTMLElement.prototype) || !e.currentTarget.querySelector(':popover-open'))) {
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) {
              if (detailsOpen) setDetailsOpen(false);
              else requestClose();
            }
            return;
          }
          if (e.key === 'Enter' && e.repeat && !e.nativeEvent.isComposing) {
            e.preventDefault();
            return;
          }
          if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey) return;
          // WebKit can skip native buttons when keyboard navigation is disabled in system settings.
          const controls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:enabled, a[href], input:not([hidden]):enabled, .file-status-pill:focus'))
            .filter(control => !detailsOpen || control.getClientRects().length);
          const index = controls.indexOf(document.activeElement as HTMLElement);
          const next = e.shiftKey ? (index > 0 ? index - 1 : controls.length - 1) : (index + 1) % controls.length;
          e.preventDefault();
          controls[next]?.focus();
        }}
        onCancel={e => {
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          requestClose();
        }}>
        <header className="file-transfer-header">
          <h2 className="file-transfer-title">
            {canInspectPeer ? (
              <button type="button" className="file-peer-toggle" popoverTarget={`${titleId}-peer`}
                aria-label={`${label('fileTransfer')} · ${label('remoteDevice')}`}>
                <span id={titleId}>{label('fileTransfer')}</span>
                <ChevronDown aria-hidden="true" size={16} />
              </button>
            ) : <span id={titleId} title={p.peerTarget}>{label('fileTransfer')}</span>}
          </h2>
          {canInspectPeer && <div id={`${titleId}-peer`} className="file-peer-details" popover="auto">
            {label('remoteDevice')} <bdi>{p.peerTarget}</bdi>
          </div>}
          <div className="file-header-actions">
            {showSearch && <div className={`file-search-box${searchQuery ? ' has-query' : ''}`}>
              <Search aria-hidden="true" className="file-search-icon" />
              <input
                ref={search}
                type="search"
                autoComplete="off"
                maxLength={512}
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Escape' && searchQuery && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    e.stopPropagation();
                    setSearchQuery('');
                  }
                }}
                placeholder={label('fileSearchPlaceholder')}
                aria-label={label('fileSearchPlaceholder')}
                data-testid="file-transfer-search"
              />
              {searchQuery && <button type="button" className="file-search-clear"
                aria-label={label('fileClearSearch')} onClick={() => {
                  setSearchQuery('');
                  search.current?.focus();
                }}>
                <X aria-hidden="true" size={14} />
              </button>}
            </div>}
            {!mobileSession && p.onMinimize && <button type="button" className="dialog-close" aria-label={label('fileMinimize')}
              title={label('fileMinimize')} data-testid="file-transfer-minimize" onClick={p.onMinimize}>
              <Minus aria-hidden="true" size={18} />
            </button>}
            <button type="button" className="dialog-close" aria-label={label('close')} data-testid="file-transfer-close"
              disabled={transfer?.copying} title={transfer?.copying ? label('fileSavingLocally') : undefined}
              onClick={requestClose}><X aria-hidden="true" size={20} /></button>
          </div>
        </header>
        <div className="file-transfer-tools">
          <div className="file-transfer-location">
            <span className="sr-only" data-testid="file-transfer-path">{p.path || label('fileLocations')}</span>
            <nav className="file-breadcrumbs" ref={breadcrumbsNav} aria-label={label('fileRemoteFolder')}
              title={p.path || label('fileLocations')} data-testid="file-transfer-breadcrumbs">
              {p.breadcrumbs.length === 0
                ? <span className="file-crumb-current">{label('fileLocations')}</span>
                : p.breadcrumbs.map((crumb, index) => {
                  const isLast = index === p.breadcrumbs.length - 1;
                  const text = crumb.isRoot && (p.breadcrumbs.length === 1 || isWindowsRootCrumb)
                    ? label('fileLocations')
                    : crumb.label;
                  return <Fragment key={crumb.path}>
                    {index > 0 && <ChevronRight aria-hidden="true" className="file-crumb-sep" />}
                    {isLast
                      ? <span className="file-crumb-current" aria-current="page" dir="auto">{text}</span>
                      : <button type="button" className="file-crumb" dir="auto"
                          disabled={busy || !p.onNavigateTo}
                          onClick={() => p.onNavigateTo?.(crumb.path)}>{text}</button>}
                  </Fragment>;
                })}
            </nav>
          </div>
          <div className="file-transfer-controls">
            <button type="button" className="rd-btn file-icon-action" aria-label={label('fileGoUp')} title={label('fileGoUp')}
              disabled={busy || !p.canGoUp} data-testid="file-transfer-up" onClick={p.onGoUp}><CornerLeftUp aria-hidden="true" /></button>
            <button type="button" className="rd-btn file-icon-action" aria-label={label('fileRefreshFolder')} title={label('fileRefreshFolder')}
              disabled={busy} data-testid="file-transfer-refresh" onClick={p.onRefresh}><RefreshCw aria-hidden="true" /></button>
            <button type="button" ref={uploadButton} className={`rd-btn file-upload${needsSave ? '' : ' primary'}`} disabled={!canQueueUpload}
              aria-label={mobileSession ? uploadLabel : undefined}
              aria-describedby={explainUpload ? `${titleId}-upload` : undefined}
              data-testid="file-transfer-upload" onClick={e => {
                transferTrigger.current = e.currentTarget;
                picker.current?.click();
              }}>
              <ArrowUpFromLine aria-hidden="true" />{!mobileSession && uploadLabel}
            </button>
            <input hidden ref={picker} type="file" multiple aria-label={label('fileUpload')} data-testid="file-transfer-picker"
              disabled={!canQueueUpload} onChange={e => {
                const files = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = '';
                if (files.length) {
                  setSkippedFolders(0);
                  guardDownload(url => queueUpload(files, url));
                }
              }} />
          </div>
        </div>
        {p.switchRequested && <p className="file-transfer-help" role="status">{label('fileBeforeSwitch')}</p>}
        {explainUpload && !pendingDrop && <p className="file-transfer-help" id={`${titleId}-upload`}>
          {label(p.uploadUnavailableReason === 'version' ? 'fileUploadVersion' : 'fileUploadLocation')}
        </p>}
        {p.phase === 'disconnected' && <div className="file-transfer-help" role="status">
          {label('fileRemoteDisconnected')}
          {!active && p.onRetry && <button type="button" className="rd-text-action" onClick={p.onRetry}>{label('reconnect')}</button>}
        </div>}
        {error && !mobileFailure && <div className="file-transfer-error" role="alert">
          <span>{error}</span>
          {p.uploadConflict && uploadQueue.length > 0 && <button type="button" className="rd-text-action"
            data-testid="file-skip-conflict" onClick={p.onSkipUploadConflict}>{label('fileSkipUploadConflict')}</button>}
          {p.phase === 'error' && p.onRetry && !paused && <button type="button" className="rd-text-action" onClick={p.onRetry}>{label('reconnect')}</button>}
        </div>}
        {pendingDrop && p.phase === 'ready' && p.path && <div className="file-transfer-help file-pending-drop" id={`${titleId}-upload`} role="status">
          <span>{label('fileDeferredUploads').replace('{count}', String(p.deferredUploadCount))}</span>
          <button type="button" className="rd-text-action secondary" data-testid="file-drop-cancel"
            onClick={p.onCancelDeferredUploads}>{label('fileCancelDeferredUploads')}</button>
          <button type="button" className="rd-text-action" data-testid="file-drop-confirm"
            disabled={!p.canUpload || busy} onClick={p.onConfirmDeferredUploads}>{label('fileConfirmDeferredUploads')}</button>
        </div>}
        {skippedFolders > 0 && <p className="file-transfer-help" role="status" data-testid="file-drop-notice">
          {label('fileSkippedFolders').replace('{count}', String(skippedFolders))}
        </p>}
        {p.desktopDisconnected && p.phase === 'ready' && <p className="file-transfer-help" role="status"
          data-testid="file-desktop-disconnected">{label('fileDesktopDisconnected')}</p>}
        {showEntries && visibleEntries.length ? <DirectoryEntries key={JSON.stringify([p.path, normalizedQuery])}
          path={p.path} positions={directoryPositions} unfiltered={normalizedQuery ? sorted : undefined}
          entries={visibleEntries} locale={p.locale} busy={busy} blockDownloads={pendingDrop} loading={p.loading}
          onOpenDirectory={p.onOpenDirectory} onDownload={(entry, trigger) => {
            transferTrigger.current = trigger;
            guardDownload(url => p.onDownload(entry, url));
          }} /> : <div className="file-transfer-list" aria-busy={p.phase === 'connecting' || (p.phase === 'ready' && p.loading)}>
          {p.phase === 'awaitingApproval' ? <div className="file-approval-pending" role="status">
            <MonitorCheck aria-hidden="true" size={32} strokeWidth={1.55} />
            <strong>{label('fileApprovalPending')}</strong>
            <span>{label('fileApprovalInstruction')}</span>
          </div> : !keepListing && (p.phase === 'connecting' || p.loading)
            ? <p className="file-list-state" role="status">{label(p.phase === 'connecting' ? 'fileConnecting' : 'fileLoading')}</p>
            : showEntries && (!error || mobileFailure) && <p className="file-list-state" role="status">{label(normalizedQuery ? 'fileNoMatches' : 'fileEmptyFolder')}</p>}
        </div>}
        {detailsOpen && mobileFailure && <div className="file-mobile-details">
          <button type="button" className="rd-text-action" onClick={() => setDetailsOpen(false)}>
            <ChevronLeft size={16} aria-hidden="true" />{label('back')}
          </button>
          <div>{error || statusText}</div>
          <bdi>{transfer.name}</bdi>
        </div>}
        {(transfer || uploadQueue.length > 0) && <footer className="file-transfer-progress"
          data-mobile-progress={mobileSession && !!transfer || undefined}>
          {transfer && <>
            <div className="file-transfer-result" ref={result}>
              {mobileSession ? <div className="file-mobile-summary">
                <div className="file-mobile-name">
                  {transfer.direction === 'upload' ? <ArrowUpFromLine size={16} /> : <ArrowDownToLine size={16} />}
                  <TransferName name={transfer.name} />
                </div>
                <span className={`file-status-pill file-tone-${transferTone(transfer)}`} role="status" tabIndex={-1}
                  data-testid={retrying ? 'file-transfer-retry' : undefined} title={statusText ?? undefined}>
                  {mobileFailure ? <button type="button" aria-expanded={detailsOpen}
                    onClick={() => setDetailsOpen(!detailsOpen)}>
                    {compactStatus}<ChevronRight size={14} aria-hidden="true" />
                  </button> : <span>{compactStatus}</span>}
                </span>
                <div className="file-mobile-metrics">
                  <span>{formatSize(transfer.done, p.locale)} / {formatSize(transfer.total, p.locale)}</span>
                  {transfer.bytesPerSecond !== undefined && <span className="file-download-speed" data-testid="file-download-speed">
                    {formatSize(transfer.bytesPerSecond, p.locale)}/s
                  </span>}
                  <strong>{progressPercent}%</strong>
                </div>
              </div> : <div className={readyToSave ? 'file-ready-details' : 'file-status-details'}>
                <div className="file-status-line">
                  <span className={`file-status-pill file-tone-${transferTone(transfer)}`} role="status" tabIndex={-1}
                    data-testid={retrying ? 'file-transfer-retry' : undefined}>
                    {retrying ? retryMessage : label(transferLabel(transfer))}
                  </span>
                  {readyToSave && <small>{formatSize(transfer.total, p.locale)}</small>}
                  {(active || paused) && !waitingForWrite && transfer.total > 0 && <small className="file-status-pct">{progressPercent}%</small>}
                  {transfer.bytesPerSecond !== undefined && <small className="file-download-speed" data-testid="file-download-speed">
                    {formatSize(transfer.bytesPerSecond, p.locale)}/s
                  </small>}
                </div>
                <TransferName name={transfer.name} />
              </div>}
              {(active || paused) && <span className="file-transfer-actions">
                {transfer.direction === 'download' && <button type="button"
                  className={`rd-btn file-toggle-download${offerResume ? ' primary' : ''}`}
                  disabled={offerResume ? !canContinue || transfer.saving : !transfer.canPause && !p.autoResuming}
                  data-testid={offerResume ? 'file-transfer-resume' : 'file-transfer-pause'}
                  onClick={offerResume ? p.onResumeDownload : p.onPauseDownload}>
                  {mobileSession ? label(offerResume ? 'fileResumeShort' : 'filePauseShort') : label(offerResume ? 'fileResume' : 'filePause')}
                </button>}
                {uploadQueue.length && !waitingForWrite
                  ? <QueueAction locale={p.locale} action="cancel" count={uploadQueue.length + 1} onConfirm={p.onCancel} />
                  : <button type="button" className="rd-btn" disabled={waitingForWrite} data-testid="file-transfer-cancel"
                      onClick={p.onCancel}>{label(uploadQueue.length ? 'fileCancelUploads' : mobileSession ? 'cancel' : 'fileCancel')}</button>}
              </span>}
              {mobileFailure && transfer.retryFile && <button type="button" className="rd-btn primary"
                disabled={!canQueueUpload} data-testid="file-transfer-retry-upload"
                onClick={() => transfer.retryFile && p.onUpload(transfer.retryFile)}>{label('retryPanel')}</button>}
              {p.canRestartDownload && canContinue && <button type="button" className="rd-btn primary"
                data-testid="file-transfer-restart" onClick={p.onRestartDownload}>{label(mobileSession ? 'retryPanel' : 'fileRestart')}</button>}
              {readyToSave &&
                <a className={`rd-btn${needsSave ? ' primary' : ''}`} href={transfer.copying ? undefined : transfer.downloadUrl}
                  download={transfer.name} aria-disabled={transfer.copying || undefined}
                  onClick={e => {
                    if (transfer.copying || (!e.defaultPrevented && p.onSaveRequested(e.currentTarget.href))) e.preventDefault();
                  }}
                  data-testid="file-transfer-save"><Save aria-hidden="true" size={16} />{label(needsSave ? 'fileSave' : 'fileSaveAgain')}</a>}
              {showDismiss && <button type="button" className="rd-btn file-dismiss" data-testid="file-transfer-dismiss"
                disabled={transfer.copying} onClick={() => guardDownload(url => p.onDismissResult?.(transfer, url))}>
                {label(mobileFailure ? 'cancel' : 'close')}
              </button>}
            </div>
            {(mobileSession || active || paused || readyToSave) && <div className={`file-transfer-meter${readyToSave ? ' file-complete-meter' : ''}`}>
              <progress max={transfer.total || 1} value={!transfer.total && transfer.status === 'done' ? 1 : transfer.done} aria-label={retrying ? retryMessage : label(transferLabel(transfer))} />
              {!mobileSession && <small>{formatSize(transfer.done, p.locale)} / {formatSize(transfer.total, p.locale)}</small>}
            </div>}
          </>}
          {uploadQueue.length > 0 && <div className="file-upload-queue" data-testid="file-upload-queue">
            <div className="file-upload-queue-header">
              <button type="button" className="file-queue-toggle" aria-expanded={queueOpen}
                aria-label={label(queueOpen ? 'fileQueueCollapse' : 'fileQueueExpand')}
                data-testid="file-queue-toggle" onClick={() => setQueueOpen(open => !open)}>
                <span>{label(mobileSession && transfer ? 'fileQueueShort' : 'fileUploadQueue').replace('{count}', String(uploadQueue.length))}</span>
                {queueOpen ? <ChevronDown aria-hidden="true" size={14} /> : <ChevronUp aria-hidden="true" size={14} />}
                <span className="file-mobile-action">{label(queueOpen ? 'fileQueueCollapse' : 'fileQueueExpand')}</span>
              </button>
              {p.onClearUploadQueue && <QueueAction locale={p.locale} action="clear" compact={mobileSession && !!transfer} count={uploadQueue.length}
                onConfirm={() => {
                  uploadButton.current?.focus({ preventScroll: true });
                  p.onClearUploadQueue?.();
                }} />}
            </div>
            {queueOpen && <ul className="file-upload-queue-list">
              {uploadQueue.map(item => <li key={item.id} className="file-upload-queue-item">
                <TransferName name={item.name} />
                <small>{formatSize(item.size, p.locale)}</small>
                {p.onRemoveQueuedUpload && <button type="button" className="file-queue-remove"
                  aria-label={`${label('fileRemoveQueued')} ${item.name}`} title={label('fileRemoveQueued')}
                  onClick={e => {
                    if (document.activeElement === e.currentTarget) {
                      const row = e.currentTarget.closest('li');
                      const next = row?.nextElementSibling ?? row?.previousElementSibling;
                      (next?.querySelector<HTMLButtonElement>('.file-queue-remove') ?? uploadButton.current)?.focus();
                    }
                    p.onRemoveQueuedUpload?.(item.id);
                  }}><X aria-hidden="true" size={14} /></button>}
              </li>)}
            </ul>}
          </div>}
        </footer>}
        {dropActive && <div className="file-drop-overlay" data-testid="file-drop-overlay" aria-hidden="true">
          <div className="file-drop-icon"><ArrowUpFromLine size={24} /></div>
          <span className="file-drop-title">{label('fileDropPrompt')}</span>
          {p.path && <span className="file-drop-path" dir="auto">{label('fileDropTarget').replace('{path}', () => p.path)}</span>}
          <small className="file-drop-hint">{label('fileDropHint')}</small>
        </div>}
        {/* Modal dialogs make the underlying stage inert. Keep the real dock inside this dialog. */}
        {mobileSession && !p.minimized && <MobileToolbar onOpenMenu={ui.openMobileMenu} minimize={p.onMinimize} />}
      </dialog>
      <ConfirmDialog open={confirmClose && (hasActiveTransfer || pendingDrop)} locale={p.locale}
        title={label(waitingForWrite ? 'fileCloseBeforeConfirmation' : 'fileCloseActive')}
        description={label(waitingForWrite ? 'fileUploadUnconfirmed'
          : (active || paused) && transfer?.direction === 'download' ? 'fileCloseDownloadDetail' : 'fileCloseUploadDetail')}
        confirmLabel={label(waitingForWrite ? 'close' : 'fileCloseActiveConfirm')}
        onClose={() => setConfirmClose(false)} onConfirm={p.onClose} />
      {discard && transfer?.downloadUrl === discard.url && <ConfirmDialog open locale={p.locale}
        title={label('fileNotSaved')} returnLabel={label('back')}
        description={label(discard.closing ? 'fileDiscardCloseDetail' : 'fileDiscardNextDetail')
          .replace('{file}', () => transfer.name)}
        confirmLabel={label(discard.closing ? 'fileDiscardAndClose' : 'fileDiscardAndContinue')}
        onConfirm={() => discard.proceed(discard.url)}
        onClose={() => {
          setDiscard(null);
          requestAnimationFrame(() => dialog.current?.querySelector<HTMLAnchorElement>('a[download]')?.focus({ preventScroll: true }));
        }} />}
    </>,
    portalTarget,
  );
}
