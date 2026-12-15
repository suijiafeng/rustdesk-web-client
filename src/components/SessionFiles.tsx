import { useEffect, useRef, useState } from 'react';
import { FileTransferSession, initialFileView, type OpenFileConnection } from '../lib/fileTransferSession';
import type { Locale } from '../lib/i18n';
import { FileResumeCredentials } from './FileResumeCredentials';
import { FileTransferPanel } from './FileTransferPanel';

export default function SessionFiles({
  locale, open, onClose, desktopDisconnected = false, accessBlocked = false,
  initialUploads, skippedDirectories,
}: {
  locale: Locale;
  open: OpenFileConnection;
  onClose: () => void;
  desktopDisconnected?: boolean;
  accessBlocked?: boolean;
  initialUploads?: readonly File[];
  skippedDirectories?: number;
}) {
  const [view, setView] = useState(initialFileView);
  const [promptOpen, setPromptOpen] = useState(false);
  const controller = useRef<FileTransferSession | null>(null);
  // The file connection outlives the panel. Changing language or showing it again
  // must not restart an upload, or send the original drop twice.
  const latest = useRef({ locale, accessBlocked, initialUploads });
  latest.current = { locale, accessBlocked, initialUploads };
  useEffect(() => {
    const session = new FileTransferSession(() => latest.current.locale, next => {
      if (controller.current !== session) return;
      setView(next);
    });
    controller.current = session;
    if (!latest.current.accessBlocked) session.start(open, latest.current.initialUploads);
    return () => { controller.current = null; session.dispose(); };
  }, [open]);
  useEffect(() => {
    if (accessBlocked) controller.current?.revokeAccess();
  }, [accessBlocked, open]);

  return <>
    <FileTransferPanel {...view} locale={locale} onClose={onClose} desktopDisconnected={desktopDisconnected}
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
    {promptOpen && !accessBlocked && view.credentialRequired && view.transfer?.status === 'paused' &&
      <FileResumeCredentials locale={locale} credential={view.credentialRequired} onClose={() => setPromptOpen(false)}
        onSubmit={value => {
          setPromptOpen(false);
          controller.current?.resumeDownload(value);
        }} />}
  </>;
}
