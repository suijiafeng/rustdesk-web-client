import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDownToLine, ArrowUpFromLine, ChevronRight, CornerLeftUp, File as FileIcon, Folder, MonitorCheck, RefreshCw, Save, X } from 'lucide-react';
import { t, type I18nKey, type Locale } from '../lib/i18n';
import { ConfirmDialog } from './RestartAction';
import '../styles/fileTransfer.css';

import { extractDroppedFiles, hasDraggedFiles } from '../lib/fileTransferDrop';
import type { FileTransferView, TransferEntry, TransferProgress } from '../lib/fileTransferTypes';

export interface FileTransferPanelProps extends FileTransferView {
  locale: Locale;
  onOpenDirectory: (entry: TransferEntry) => void;
  onGoUp: () => void;
  onRefresh: () => void;
  onUpload: (file: File, discardUrl?: string) => void;
  onUploadFiles?: (files: readonly File[], discardUrl?: string) => void;
  onRemoveQueuedUpload?: (id: number) => void;
  onClearUploadQueue?: () => void;
  onDownload: (entry: TransferEntry, discardUrl?: string) => void;
  onSaveRequested: (url: string) => void;
  onCancel: () => void;
  onRetry?: () => void;
  desktopDisconnected?: boolean;
  onClose: () => void;
}

const sizeUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];

function formatSize(bytes: number, locale: Locale) {
  const unit = bytes > 0 ? Math.min(Math.floor(Math.log2(bytes) / 10), sizeUnits.length - 1) : 0;
  return `${(bytes / 1024 ** unit).toLocaleString(locale, { maximumFractionDigits: unit === 0 ? 0 : 1 })} ${sizeUnits[unit]}`;
}

function transferLabel({ status, direction, finalizing, saveRequested }: TransferProgress): I18nKey {
  if (status === 'cancelled') return 'fileCancelled';
  if (status === 'unconfirmed') return 'fileUploadStatusUnconfirmed';
  if (status === 'error') return 'fileTransferFailed';
  if (status === 'done') return direction === 'upload' ? 'fileUploaded' : saveRequested ? 'fileSaveRequested' : 'fileDownloaded';
  if (finalizing) return 'fileUploadAwaitingConfirmation';
  return direction === 'upload' ? 'fileUploading' : 'fileDownloading';
}

export function FileTransferPanel(p: FileTransferPanelProps) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const uploadButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const transferTrigger = useRef<HTMLElement | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [dropNotice, setDropNotice] = useState<string | null>(null);
  const dragDepth = useRef(0);
  const [discard, setDiscard] = useState<{
    url: string; closing: boolean; proceed: (discardUrl?: string) => void;
  } | null>(null);
  const label = (key: I18nKey) => t(p.locale, key);
  const { transfer, uploadQueue } = p;
  const active = transfer?.status === 'active';
  const readyToSave = transfer?.status === 'done' && transfer.direction === 'download' && !!transfer.downloadUrl;
  const needsSave = readyToSave && !transfer.saveRequested;
  const waitingForWrite = active && transfer.finalizing;
  const hasActiveTransfer = active || Boolean(p.uploadBusy) || uploadQueue.length > 0;
  const busy = p.phase !== 'ready' || p.loading || hasActiveTransfer;
  const canQueueUpload =
    p.phase === 'ready' &&
    p.canUpload === true &&
    (!p.loading || Boolean(p.uploadBusy)) &&
    !(active && transfer?.direction === 'download');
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

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useLayoutEffect(() => { if (list.current) list.current.scrollTop = 0; }, [p.path]);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    const panel = dialog.current;
    if (!panel || (focused !== document.body && focused !== panel && !focused?.matches(':disabled'))) return;
    // The download/upload button is disabled while working; the cancel button disappears on completion.
    const trigger = transferTrigger.current;
    const next = result.current?.querySelector<HTMLElement>('a[href], button:enabled')
      ?? (trigger?.isConnected && !trigger.matches(':disabled') ? trigger : null)
      ?? panel.querySelector<HTMLElement>('button:enabled');
    next?.focus({ preventScroll: true });
  });
  useLayoutEffect(() => { if (!hasActiveTransfer) setConfirmClose(false); }, [hasActiveTransfer]);
  useLayoutEffect(() => {
    if (!canQueueUpload) {
      dragDepth.current = 0;
      setDropActive(false);
    }
  }, [canQueueUpload]);
  useEffect(() => {
    if (!dropActive) return;
    const clearDrop = () => {
      dragDepth.current = 0;
      setDropActive(false);
    };
    window.addEventListener('dragend', clearDrop);
    window.addEventListener('blur', clearDrop);
    return () => {
      window.removeEventListener('dragend', clearDrop);
      window.removeEventListener('blur', clearDrop);
    };
  }, [dropActive]);
  useLayoutEffect(() => { setDropNotice(null); }, [p.path]);

  const guardDownload = (proceed: (discardUrl?: string) => void, closing = false) => {
    if (transfer?.downloadUrl && !transfer.saveRequested) setDiscard({ url: transfer.downloadUrl, closing, proceed });
    else proceed();
  };
  const requestClose = () => { if (hasActiveTransfer) setConfirmClose(true); else guardDownload(p.onClose, true); };
  const error = p.error || (p.phase === 'error'
    ? label(transfer?.status === 'unconfirmed' ? 'fileUploadUnconfirmed' : 'fileTransferFailed')
    : null);
  const explainUpload = p.phase === 'ready' && !p.loading && p.canUpload === false;
  return createPortal(
    <>
      <dialog ref={dialog} className={`file-transfer${dropActive ? ' file-transfer-drop-active' : ''}`} data-session-confirm data-testid="file-transfer-panel"
        aria-labelledby={titleId}
        onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
        onDragEnter={e => {
          if (!hasDraggedFiles(e.dataTransfer)) return;
          e.preventDefault();
          e.stopPropagation();
          if (!canQueueUpload) return;
          dragDepth.current += 1;
          setDropActive(true);
        }}
        onDragOver={e => {
          if (!hasDraggedFiles(e.dataTransfer)) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = canQueueUpload ? 'copy' : 'none';
          if (canQueueUpload && !dropActive) setDropActive(true);
        }}
        onDragLeave={e => {
          if (!dropActive) return;
          e.preventDefault();
          e.stopPropagation();
          const related = e.relatedTarget as Node | null;
          if (!related || !e.currentTarget.contains(related)) {
            dragDepth.current = 0;
            setDropActive(false);
            return;
          }
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDropActive(false);
        }}
        onDrop={e => {
          dragDepth.current = 0;
          setDropActive(false);
          if (!hasDraggedFiles(e.dataTransfer)) return;
          e.preventDefault();
          e.stopPropagation();
          if (!canQueueUpload) return;
          const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer);
          if (!files.length) {
            if (skippedDirectories > 0) setDropNotice(label('fileDropFoldersUnsupported'));
            return;
          }
          setDropNotice(skippedDirectories > 0 ? label('fileDropFoldersUnsupported') : null);
          guardDownload(url => queueUpload(files, url));
        }}
        onKeyDown={e => {
          if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey) return;
          // WebKit can skip native buttons when keyboard navigation is disabled in system settings.
          const controls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:enabled, a[href]'));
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
          <h2 id={titleId}>{label('fileTransfer')}</h2>
          <div className="file-transfer-controls">
            <button type="button" ref={uploadButton} className={`rd-btn file-upload${needsSave ? '' : ' primary'}`} disabled={!canQueueUpload}
              aria-describedby={explainUpload ? `${titleId}-upload` : undefined}
              data-testid="file-transfer-upload" onClick={e => {
                transferTrigger.current = e.currentTarget;
                picker.current?.click();
              }}>
              <ArrowUpFromLine aria-hidden="true" />{label(p.uploadBusy || uploadQueue.length ? 'fileAddUploads' : 'fileUpload')}
            </button>
            <input hidden ref={picker} type="file" multiple aria-label={label('fileUpload')} data-testid="file-transfer-picker"
              disabled={!canQueueUpload} onChange={e => {
                const files = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = '';
                if (files.length) {
                  setDropNotice(null);
                  guardDownload(url => queueUpload(files, url));
                }
              }} />
            <button type="button" className="file-action file-icon-action" aria-label={label('close')} title={label('close')}
              data-testid="file-transfer-close" onClick={requestClose}><X aria-hidden="true" /></button>
          </div>
        </header>
        <div className="file-transfer-tools">
          <button type="button" className="file-action file-parent" aria-label={label('fileGoUp')} title={label('fileGoUp')}
            disabled={busy || !p.canGoUp} data-testid="file-transfer-up" onClick={p.onGoUp}>
            <CornerLeftUp aria-hidden="true" />{label('fileGoUp')}
          </button>
          <div className="file-transfer-location">
            <span>{label('fileRemoteFolder')}</span>
            <strong title={p.path} dir="auto" data-testid="file-transfer-path">{p.path || label('fileLocations')}</strong>
          </div>
          <button type="button" className="file-action file-icon-action" aria-label={label('fileRefreshFolder')} title={label('fileRefreshFolder')}
            disabled={busy} data-testid="file-transfer-refresh" onClick={p.onRefresh}><RefreshCw aria-hidden="true" /></button>
        </div>
        {explainUpload && <p className="file-transfer-help" id={`${titleId}-upload`}>
          {label(p.uploadUnavailableReason === 'version' ? 'fileUploadVersion' : 'fileUploadLocation')}
        </p>}
        {error && <div className="file-transfer-error" role="alert">
          <span>{error}</span>
          {p.phase === 'error' && p.onRetry && <button type="button" className="rd-btn" onClick={p.onRetry}>{label('reconnect')}</button>}
        </div>}
        {dropNotice && <p className="file-transfer-help" role="status" data-testid="file-drop-notice">{dropNotice}</p>}
        {p.desktopDisconnected && p.phase === 'ready' && <p className="file-transfer-help" role="status"
          data-testid="file-desktop-disconnected">{label('fileDesktopDisconnected')}</p>}
        <div className="file-transfer-list" ref={list} aria-busy={p.phase === 'connecting' || (p.phase === 'ready' && p.loading)}>
          {p.phase === 'awaitingApproval' ? <div className="file-approval-pending" role="status">
            <MonitorCheck aria-hidden="true" size={32} strokeWidth={1.55} />
            <strong>{label('fileApprovalPending')}</strong>
            <span>{label('fileApprovalInstruction')}</span>
          </div> : p.phase === 'connecting' || p.loading
            ? <p className="file-list-state" role="status">{label(p.phase === 'connecting' ? 'fileConnecting' : 'fileLoading')}</p>
            : p.phase === 'ready' && (sorted.length ? <ul aria-label={label('fileRemoteFolder')}>
              {sorted.map(entry => <li key={entry.name}>
                {entry.kind === 'directory'
                  ? <button type="button" className="file-entry file-entry-folder" disabled={busy}
                      onClick={() => p.onOpenDirectory(entry)}>
                      <Folder aria-hidden="true" className="file-entry-icon" />
                      <bdi className="file-entry-name">{entry.name}</bdi>
                      <ChevronRight aria-hidden="true" className="file-entry-hint" />
                    </button>
                  : <div className="file-entry">
                      <FileIcon aria-hidden="true" className="file-entry-icon" />
                      <bdi className="file-entry-name">{entry.name}</bdi>
                      <small>{formatSize(entry.size, p.locale)}</small>
                      <button type="button" className="file-action file-entry-download"
                        aria-label={`${label('fileDownload')} ${entry.name}`} title={label('fileDownload')}
                        disabled={busy} onClick={e => {
                          transferTrigger.current = e.currentTarget;
                          guardDownload(url => p.onDownload(entry, url));
                        }}>
                        <ArrowDownToLine aria-hidden="true" />{label('fileDownload')}
                      </button>
                    </div>}
              </li>)}
            </ul> : !error && <p className="file-list-state">{label('fileEmptyFolder')}</p>)}
        </div>
        {(transfer || uploadQueue.length > 0) && <footer className="file-transfer-progress">
          {transfer && <>
            <div className="file-transfer-result" ref={result}>
              <div className={readyToSave ? 'file-ready-details' : undefined}>
                <span role="status">{readyToSave && `${formatSize(transfer.total, p.locale)} · `}{label(transferLabel(transfer))}</span>
                <bdi className="file-entry-name" title={transfer.name}>{transfer.name}</bdi>
              </div>
              {active && !waitingForWrite && <button type="button" className="rd-btn" data-testid="file-transfer-cancel"
                onClick={p.onCancel}>{label(uploadQueue.length ? 'fileCancelUploads' : 'fileCancel')}</button>}
              {readyToSave &&
                <a className={`rd-btn${needsSave ? ' primary' : ''}`} href={transfer.downloadUrl} download={transfer.name}
                  onClick={e => { if (!e.defaultPrevented) p.onSaveRequested(e.currentTarget.href); }}
                  data-testid="file-transfer-save"><Save aria-hidden="true" />{label(needsSave ? 'fileSave' : 'fileSaveAgain')}</a>}
            </div>
            {active && <div className="file-transfer-meter">
              <progress max={transfer.total || 1} value={transfer.done} aria-label={label(transferLabel(transfer))} />
              <small>{formatSize(transfer.done, p.locale)} / {formatSize(transfer.total, p.locale)}</small>
            </div>}
          </>}
          {uploadQueue.length > 0 && <div className="file-upload-queue" data-testid="file-upload-queue">
            <div className="file-upload-queue-header">
              <span>{label('fileUploadQueue').replace('{count}', String(uploadQueue.length))}</span>
              {p.onClearUploadQueue && <button type="button" className="file-action file-queue-clear" data-testid="file-queue-clear"
                onClick={e => {
                  if (document.activeElement === e.currentTarget) uploadButton.current?.focus({ preventScroll: true });
                  p.onClearUploadQueue?.();
                }}>{label('fileClearQueue')}</button>}
            </div>
            <ul className="file-upload-queue-list">
              {uploadQueue.map(item => <li key={item.id} className="file-upload-queue-item">
                <bdi className="file-entry-name" title={item.name}>{item.name}</bdi>
                <small>{formatSize(item.size, p.locale)}</small>
                {p.onRemoveQueuedUpload && <button type="button" className="file-action file-icon-action file-queue-remove"
                  aria-label={`${label('fileRemoveQueued')} ${item.name}`} title={label('fileRemoveQueued')}
                  onClick={e => {
                    if (document.activeElement === e.currentTarget) {
                      const row = e.currentTarget.closest('li');
                      const next = row?.nextElementSibling ?? row?.previousElementSibling;
                      (next?.querySelector('button') ?? uploadButton.current)?.focus();
                    }
                    p.onRemoveQueuedUpload?.(item.id);
                  }}><X aria-hidden="true" /></button>}
              </li>)}
            </ul>
          </div>}
        </footer>}
        {dropActive && <div className="file-drop-overlay" data-testid="file-drop-overlay" aria-hidden="true">
          <ArrowUpFromLine size={28} />
          <span>{label('fileDropPrompt')}</span>
        </div>}
      </dialog>
      <ConfirmDialog open={confirmClose && hasActiveTransfer} locale={p.locale}
        title={label(waitingForWrite ? 'fileCloseBeforeConfirmation' : 'fileCloseActive')}
        description={label(waitingForWrite ? 'fileUploadUnconfirmed' : 'fileCloseActiveDetail')}
        confirmLabel={label(waitingForWrite ? 'close' : 'fileCloseActiveConfirm')}
        onClose={() => setConfirmClose(false)} onConfirm={p.onClose} />
      {discard && transfer?.downloadUrl === discard.url && <ConfirmDialog open locale={p.locale}
        title={label('fileNotSaved')} returnLabel={label('fileReturnToSave')}
        description={label(discard.closing ? 'fileDiscardCloseDetail' : 'fileDiscardNextDetail')
          .replace('{file}', () => transfer.name)}
        confirmLabel={label(discard.closing ? 'fileDiscardAndClose' : 'fileDiscardAndContinue')}
        onConfirm={() => discard.proceed(discard.url)}
        onClose={() => {
          setDiscard(null);
          requestAnimationFrame(() => dialog.current?.querySelector<HTMLAnchorElement>('a[download]')?.focus({ preventScroll: true }));
        }} />}
    </>,
    document.fullscreenElement ?? document.body,
  );
}
