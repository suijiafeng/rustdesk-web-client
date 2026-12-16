import { useEffect, useRef, useState, type RefObject } from 'react';
import type { GatewayLoginResult } from '../lib/gatewayAuth';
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
  onAuthenticateGateway, locked, onBusyChange,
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
  onAuthenticateGateway?: (token: string) => Promise<GatewayLoginResult>;
}) {
  const [view, setView] = useState(initialFileView);
  const [promptOpen, setPromptOpen] = useState(false);
  const controller = useRef<FileTransferSession | null>(null);
  // The file connection outlives the panel. Changing language or showing it again
  // must not restart an upload, or send the original drop twice.
  const latest = useRef({ locale, onActivity, onBusyChange, accessBlocked, initialUploads });
  latest.current = { locale, onActivity, onBusyChange, accessBlocked, initialUploads };
  useEffect(() => {
    const session = new FileTransferSession(() => latest.current.locale, next => {
      if (controller.current !== session) return;
      setView(next);
      latest.current.onBusyChange?.(isBusy(next));
      latest.current.onActivity?.(activity(next, latest.current.locale));
    });
    controller.current = session;
    if (!latest.current.accessBlocked) session.start(open, latest.current.initialUploads);
    return () => {
      controller.current = null;
      session.dispose();
      latest.current.onBusyChange?.(false);
    };
  }, [open]);
  useEffect(() => {
    if (accessBlocked) controller.current?.revokeAccess();
  }, [accessBlocked, open]);

  // Native dialogs sit above the lock screen. Remove their entire UI while the transfer continues.
  if (locked) return null;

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
      onResumeDownload={() => view.credentialRequired ? setPromptOpen(true) : controller.current?.resumeDownload()}
      onRestartDownload={() => controller.current?.restartDownload()}
      onSaveRequested={url => controller.current?.saveToDevice(url)}
      onCancel={() => controller.current?.cancel()} onRetry={accessBlocked ? undefined : () => controller.current?.retry()} />
    {promptOpen && !minimized && !accessBlocked && view.credentialRequired && view.transfer?.status === 'paused' &&
      <FileResumeCredentials locale={locale} credential={view.credentialRequired} onClose={() => setPromptOpen(false)}
        onSubmit={value => {
          setPromptOpen(false);
          if (view.credentialRequired === 'token' && onAuthenticateGateway) {
            const session = controller.current;
            void onAuthenticateGateway(value).then(auth => {
              if (controller.current !== session) return;
              if (auth.ok) session?.resumeDownloadAfterGatewayAuth();
              else setPromptOpen(true);
            }, () => {
              if (controller.current === session) setPromptOpen(true);
            });
            return;
          }
          controller.current?.resumeDownload(value);
        }} />}
  </>;
}
