import { useEffect, useRef, useState } from 'react';
import { FileTransferSession, initialFileView, type OpenFileConnection } from '../lib/fileTransferSession';
import type { Locale } from '../lib/i18n';
import { FileTransferPanel } from './FileTransferPanel';

export default function SessionFiles({ locale, open, onClose, desktopDisconnected = false, accessBlocked = false, initialUploads }: {
  locale: Locale;
  open: OpenFileConnection;
  onClose: () => void;
  desktopDisconnected?: boolean;
  accessBlocked?: boolean;
  initialUploads?: readonly File[];
}) {
  const [view, setView] = useState(initialFileView);
  const controller = useRef<FileTransferSession | null>(null);
  const blocked = useRef(accessBlocked);
  blocked.current = accessBlocked;
  const initialUploadsRef = useRef(initialUploads);
  initialUploadsRef.current = initialUploads;
  useEffect(() => {
    const session = new FileTransferSession(locale, setView);
    controller.current = session;
    if (!blocked.current) session.start(open, initialUploadsRef.current);
    return () => { controller.current = null; session.dispose(); };
  }, [locale, open]);
  useEffect(() => {
    if (accessBlocked) controller.current?.revokeAccess();
  }, [accessBlocked, locale, open]);

  return <FileTransferPanel {...view} locale={locale} onClose={onClose} desktopDisconnected={desktopDisconnected}
    onOpenDirectory={entry => controller.current?.openDirectory(entry)}
    onGoUp={() => controller.current?.goUp()}
    onNavigateTo={path => controller.current?.navigateTo(path)}
    onRefresh={() => controller.current?.refresh()}
    onUpload={(file, url) => controller.current?.upload(file, url)}
    onUploadFiles={(files, url) => controller.current?.uploadMany(files, url)}
    onRemoveQueuedUpload={id => controller.current?.removeQueuedUpload(id)}
    onClearUploadQueue={() => controller.current?.clearUploadQueue()}
    onDownload={(entry, url) => controller.current?.download(entry, url)}
    onPauseDownload={() => controller.current?.pauseDownload()}
    onResumeDownload={() => controller.current?.resumeDownload()}
    onRestartDownload={() => controller.current?.restartDownload()}
    onSaveRequested={url => controller.current?.saveToDevice(url)}
    onCancel={() => controller.current?.cancel()} onRetry={accessBlocked ? undefined : () => controller.current?.start(open)} />;
}
