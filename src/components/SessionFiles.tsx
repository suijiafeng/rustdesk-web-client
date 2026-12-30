import { useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { SessionUIContext } from './SessionContext';
import type { GatewayLoginOptions, GatewayLoginResult } from '../lib/gatewayAuth';
import { FileTransferSession, initialFileView, type OpenFileConnection } from '../lib/fileTransferSession';
import { t, type Locale } from '../lib/i18n';
import type { FileTransferView } from '../lib/fileTransferTypes';
import { FileResumeCredentials } from './FileResumeCredentials';
import { FileTransferPanel } from './FileTransferPanel';

function isBusy(view: FileTransferView) {
  const job = view.transfer;
  return view.phase === 'connecting' || view.phase === 'awaitingApproval' ||
    Boolean(job?.saving || job?.copying) ||
    (view.phase === 'ready' && (job?.status === 'active' || Boolean(view.uploadBusy)));
}

function activity(view: FileTransferView, locale: Locale) {
  const job = view.transfer;
  if (view.autoResuming) return t(locale, 'fileAutoResuming');
  if (view.error || view.deferredUploadCount) return t(locale, 'fileNeedsAttention');
  if (!job) return '';
  if (job.copying || job.saving) return t(locale, 'fileSavingLocally');
  if (job.status === 'paused') return t(locale, 'filePaused');
  if (job.status === 'active') {
    if (job.finalizing) return t(locale, 'fileUploadAwaitingConfirmation');
    return job.total ? Math.floor(job.done / job.total * 100) + '%' : '0%';
  }
  if (job.status !== 'done') return '';
  if (job.direction === 'upload') return t(locale, 'fileUploaded');
  return job.saveRequested ? '' : t(locale, 'fileDownloaded');
}

export default function SessionFiles({
  locale, open, onClose, desktopDisconnected = false, accessBlocked = false,
  initialUploads, skippedDirectories, minimized, onMinimize, onActivity, switchRequested, enqueueFilesRef,
  onAuthenticateGateway, persistentSessionDays, locked, onBusyChange,
}: {
  locale: Locale;
  open: OpenFileConnection;
  onClose: () => void;
  desktopDisconnected?: boolean;
  accessBlocked?: boolean;
  initialUploads?: readonly File[];
  skippedDirectories?: number;
  minimized?: boolean;
  switchRequested?: boolean;
  enqueueFilesRef?: RefObject<((files: readonly File[], skippedDirectories: number) => boolean) | null>;
  onMinimize?: () => void;
  onActivity?: (status: string) => void;
  locked?: boolean;
  onBusyChange?: (active: boolean) => void;
  onAuthenticateGateway: (token: string, options?: GatewayLoginOptions) => Promise<GatewayLoginResult>;
  persistentSessionDays?: number;
}) {
  const [view, setView] = useState(initialFileView);
  const [promptAction, setPromptAction] = useState<'retry' | 'restart' | null>(null);
  const controller = useRef<FileTransferSession | null>(null);
  // The file connection outlives the panel. Changing language or showing it again
  // must not restart an upload, or send the original drop twice.
  const mobileSession = !!useContext(SessionUIContext)?.isTouchLayout && !!onMinimize;
  const latest = useRef({ locale, onActivity, onBusyChange, accessBlocked, initialUploads, mobileSession });
  latest.current = { locale, onActivity, onBusyChange, accessBlocked, initialUploads, mobileSession };
  useEffect(() => {
    const session = new FileTransferSession(() => latest.current.locale, next => {
      if (controller.current !== session) return;
      setView(next);
      latest.current.onBusyChange?.(isBusy(next));
      latest.current.onActivity?.(activity(next, latest.current.locale));
    }, () => latest.current.mobileSession);
    controller.current = session;
    session.start(open, latest.current.initialUploads, latest.current.accessBlocked);
    return () => {
      controller.current = null;
      session.dispose();
      latest.current.onBusyChange?.(false);
    };
  }, [open]);
  useEffect(() => {
    if (!accessBlocked) return;
    const session = controller.current;
    session?.setAccessBlocked(true);
    return () => session?.setAccessBlocked(false);
  }, [accessBlocked, open]);

  // Native dialogs sit above the lock screen. Remove their entire UI while the transfer continues.
  if (locked) return null;

  const paused = view.transfer?.status === 'paused';
  const retry = () => {
    if (view.credentialRequired) setPromptAction('retry');
    else if (paused) controller.current?.resumeDownload();
    else controller.current?.retry();
  };
  const restartDownload = () => {
    if (view.credentialRequired) setPromptAction('restart');
    else controller.current?.restartDownload();
  };

  return <>
    <FileTransferPanel {...view} locale={locale} onClose={onClose} desktopDisconnected={desktopDisconnected}
      minimized={minimized} onMinimize={onMinimize} switchRequested={switchRequested} enqueueFilesRef={enqueueFilesRef}
      onOpenDirectory={entry => controller.current?.openDirectory(entry)}
      skippedDirectories={skippedDirectories}
      onSkipUploadConflict={() => controller.current?.skipUploadConflict()}
      onConfirmDeferredUploads={() => controller.current?.confirmDeferredUploads()}
      onCancelDeferredUploads={() => controller.current?.cancelDeferredUploads()}
      onGoUp={() => controller.current?.goUp()}
      onNavigateTo={path => controller.current?.navigateTo(path)}
      onRefresh={() => controller.current?.refresh()}
      onUpload={(file, url) => controller.current?.upload(file, url)}
      onUploadFiles={(files, url) => controller.current?.uploadMany(files, url)}
      onRemoveQueuedUpload={id => controller.current?.removeQueuedUpload(id)}
      onClearUploadQueue={() => controller.current?.clearUploadQueue()}
      onDownload={(entry, url) => controller.current?.download(entry, url)}
      onPauseDownload={() => controller.current?.pauseDownload()}
      onResumeDownload={retry}
      onRestartDownload={restartDownload}
      onDismissResult={(transfer, url) => controller.current?.dismissResult(transfer, url)}
      onSaveRequested={url => controller.current?.saveToDevice(url)}
      onCancel={() => controller.current?.cancel()} onRetry={accessBlocked ? undefined : retry} />
    {promptAction && !minimized && !accessBlocked && view.credentialRequired &&
      <FileResumeCredentials locale={locale} paused={paused} credential={view.credentialRequired} onClose={() => setPromptAction(null)}
        onAuthenticateGateway={onAuthenticateGateway}
        persistentSessionDays={persistentSessionDays}
        onSubmit={password => {
          const action = promptAction;
          setPromptAction(null);
          if (action === 'restart') {
            if (view.credentialRequired === 'token') controller.current?.restartDownloadAfterGatewayAuth();
            else controller.current?.restartDownload(password);
          } else if (!paused) controller.current?.retry(password);
          else if (view.credentialRequired === 'token') controller.current?.resumeDownloadAfterGatewayAuth();
          else controller.current?.resumeDownload(password);
        }} />}
  </>;
}
