import type { RemoteBreadcrumb } from './remoteFilePaths';

export interface TransferEntry {
  name: string;
  kind: 'directory' | 'file';
  size: number;
}

export interface TransferProgress {
  direction: 'upload' | 'download';
  name: string;
  done: number;
  total: number;
  status: 'active' | 'paused' | 'done' | 'cancelled' | 'error' | 'unconfirmed';
  canPause?: boolean;
  checking?: boolean;
  verifying?: boolean;
  bytesPerSecond?: number;
  finalizing?: boolean;
  saving?: boolean;
  copying?: boolean;
  saved?: boolean;
  downloadUrl?: string;
  retryFile?: File;
  saveRequested?: boolean;
}

export interface QueuedUpload {
  id: number;
  name: string;
  size: number;
}

export interface FileTransferView {
  phase: 'connecting' | 'awaitingApproval' | 'ready' | 'disconnected' | 'error';
  error: string | null;
  peerName?: string;
  peerTarget?: string;
  path: string;
  breadcrumbs: readonly RemoteBreadcrumb[];
  entries: readonly TransferEntry[];
  loading: boolean;
  canGoUp: boolean;
  canUpload?: boolean;
  uploadUnavailableReason?: 'location' | 'version';
  transfer: TransferProgress | null;
  autoResuming?: boolean;
  retryIn?: number | 'offline';
  credentialRequired?: 'password' | 'token';
  canRestartDownload?: boolean;
  uploadBusy?: boolean;
  uploadQueue: readonly QueuedUpload[];
  uploadConflict?: string;
  deferredUploadCount?: number;
}
