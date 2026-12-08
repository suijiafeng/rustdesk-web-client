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
  status: 'active' | 'done' | 'cancelled' | 'error' | 'unconfirmed';
  finalizing?: boolean;
  downloadUrl?: string;
  saveRequested?: boolean;
}

export interface QueuedUpload {
  id: number;
  name: string;
  size: number;
}

export interface FileTransferView {
  phase: 'connecting' | 'awaitingApproval' | 'ready' | 'error';
  error: string | null;
  path: string;
  entries: readonly TransferEntry[];
  loading: boolean;
  canGoUp: boolean;
  canUpload?: boolean;
  uploadUnavailableReason?: 'location' | 'version';
  transfer: TransferProgress | null;
  uploadBusy?: boolean;
  uploadQueue: readonly QueuedUpload[];
}
