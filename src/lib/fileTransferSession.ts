import type { FileTransferCommand, FileTransferEvent } from '../../shared/fileTransfer';
import { FILE_APPROVAL_WAIT_MS } from '../../shared/fileApproval';
import { asAppError, readErrorPayload, type ErrorPayload } from '../../shared/errors';
import type { FileTransferView, QueuedUpload, TransferEntry, TransferProgress } from './fileTransferTypes';
import { recordIssue } from './errorLog';
import { formatConnectionError } from './errors';
import { FileTransferJob } from './fileTransferJob';
import { t, type I18nKey, type Locale } from './i18n';
import type { ClientMessage, PeerMessage, ServerMessage } from './protocol';
import { RemoteFileDirectory } from './remoteFileDirectory';
import type { RemoteSocket } from './remoteSocket';

interface Connection {
  socket: WebSocket | RemoteSocket;
  request: Extract<ClientMessage, { type: 'connect' }>;
  onAuthenticated?: (peer: PeerMessage) => void;
  onCredentialError?: (failure: ErrorPayload) => void;
}
export type OpenFileConnection = () => Connection;
const TRANSFER_IDLE_MS = 120_000;
const WRITE_CONFIRMATION_MS = 180_000;
const EMPTY_UPLOAD_QUEUE: readonly QueuedUpload[] = [];
export const initialFileView: FileTransferView = {
  phase: 'connecting', error: null, peerName: undefined, path: '', breadcrumbs: [], entries: [], loading: true, canUpload: false, canGoUp: false, transfer: null, uploadBusy: false, uploadQueue: EMPTY_UPLOAD_QUEUE,
};

export class FileTransferSession {
  private view: FileTransferView = initialFileView;
  private socket?: Connection['socket'];
  private localWriteTimer?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setTimeout>;
  private peer?: PeerMessage;
  private modernHost = false;
  private directory?: RemoteFileDirectory;
  private job?: FileTransferJob;
  private jobId = 0;
  private uploadListing?: { stage: 'before'; file: File; discardUrl?: string } | { stage: 'after'; transfer: TransferProgress };
  private url?: string;
  private savedJob?: FileTransferJob;
  private queue: Array<{ id: number; file: File }> = [];
  private queueSeq = 0;
  private pendingDiscardUrl?: string;
  private deferredUploads: File[] = [];

  constructor(private locale: Locale, private publish: (view: FileTransferView) => void) {}

  private queueSnapshot(): readonly QueuedUpload[] {
    if (!this.queue.length) return EMPTY_UPLOAD_QUEUE;
    return this.queue.map(({ id, file }) => ({ id, name: file.name, size: file.size }));
  }

  private clearQueueState() {
    this.queue = [];
    this.pendingDiscardUrl = undefined;
  }

  private set(changes: Partial<FileTransferView>) {
    const nextTransfer = changes.transfer !== undefined ? changes.transfer : this.view.transfer;
    const uploadBusy =
      Boolean(this.uploadListing) ||
      (Boolean(this.job) && nextTransfer?.direction === 'upload');
    this.view = {
      ...this.view,
      ...changes,
      uploadBusy,
      uploadQueue: this.queueSnapshot(),
    };
    this.publish(this.view);
  }

  private watch(timeout = 60_000, reason: I18nKey = 'fileTransferTimeout') {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(t(this.locale, reason), new Error('File session timed out')), timeout);
  }

  start(openConnection: OpenFileConnection, initialUploads?: readonly File[]) {
    const localDownload = this.url ? this.view.transfer : null;
    this.stopConnection();
    this.peer = undefined;
    this.directory = undefined;
    this.deferredUploads = initialUploads?.length ? [...initialUploads] : [];
    this.set({ ...initialFileView, transfer: localDownload });
    try {
      const login = openConnection();
      const { socket, request } = login;
      this.socket = socket;
      this.watch();
      socket.onopen = () => {
        try { socket.send(JSON.stringify(request)); }
        catch (error) { this.fail(t(this.locale, 'fileConnectionLost'), error); }
      };
      if ('onfileblock' in socket) {
        socket.onfileblock = block => {
          if (this.socket !== socket || !this.peer || this.view.phase !== 'ready' || !this.job || this.job.savingDownload || block.id !== this.jobId) return;
          this.watch(TRANSFER_IDLE_MS);
          this.job.handle(block);
          return this.job?.downloadBackpressure;
        };
      }
      socket.onmessage = ({data}) => {
        if (this.socket !== socket) return;
        try {
          if (typeof data !== 'string') throw new Error('Unexpected file frame');
          this.receive(JSON.parse(data) as ServerMessage, login);
        } catch (error) {
          this.fail(t(this.locale, 'fileInvalidResponse'), error);
        }
      };
      socket.onclose = socket.onerror = () => this.fail(t(this.locale, 'fileConnectionLost'));
    } catch (error) {
      this.fail(t(this.locale, 'fileConnectionLost'), error);
    }
  }

  private receive(message: ServerMessage, login: Connection) {
    const loggingIn = this.view.phase === 'connecting' || this.view.phase === 'awaitingApproval';
    if (message.type === 'fileWindow') {
      if (this.peer && login.request.fileFlowControl && Number.isSafeInteger(message.seq)) {
        void this.acknowledgeWindow(login.socket, message.seq);
      }
      return;
    }
    if (message.type === 'fileApprovalPending') {
      if (this.view.phase === 'connecting' && !this.peer) {
        this.set({ phase: 'awaitingApproval' });
        this.watch(FILE_APPROVAL_WAIT_MS, 'fileApprovalTimeout');
      }
    } else if (message.type === 'peer') {
      this.peer = message.fileTransferSession === true && message.fileTransferAllowed !== false ? message : undefined;
      const [major, minor, patch] = (message.version || '').split('.').map(Number);
      this.modernHost = major > 1 || major === 1 && (minor > 1 || minor === 1 && patch >= 10);
      if (!this.peer) this.fail(t(this.locale, 'fileTransferDenied'));
    } else if (message.type === 'permissions' && message.fileTransferAllowed === false) {
      this.fail(t(this.locale, 'fileTransferDenied'));
    } else if (message.type === 'status' && message.state === 'live') {
      if (!this.peer) { this.fail(t(this.locale, 'fileTransferDenied')); return; }
      if (!loggingIn) return;
      this.set({ phase: 'ready', peerName: this.peer.hostname?.trim() || undefined });
      login.onAuthenticated?.(this.peer);
      // RustDesk sends the home directory automatically after accepting the file login.
      this.watch();
    } else if (message.type === 'error' || message.type === 'status' && message.state === 'error') {
      const payload = readErrorPayload(message);
      const detail = payload?.detail || (message.type === 'error' ? message.message : message.detail);
      const failure = payload ?? asAppError(detail);
      const rejectedLogin = loggingIn &&
        ['PASSWORD_INVALID', 'PASSWORD_REQUIRED', 'GATEWAY_TOKEN_INVALID'].includes(failure.code);
      const approvalTimeout = this.view.phase === 'awaitingApproval' && failure.code === 'TIMEOUT';
      const reason = failure.code === 'UNKNOWN' ? detail || t(this.locale, 'fileTransferFailed') :
        formatConnectionError(this.locale, failure).message;
      this.fail(approvalTimeout ? t(this.locale, 'fileApprovalTimeout') : reason, failure);
      if (rejectedLogin && this.canReplaceDownload()) login.onCredentialError?.(failure);
    } else if (message.type === 'status' && message.state === 'closed') {
      this.fail(t(this.locale, 'fileConnectionLost'));
    } else if (message.type === 'fileEvent' && this.peer && this.view.phase === 'ready') {
      if (message.id === 0 && this.view.loading) this.directoryResponse(message);
      else if (this.job && !this.job.savingDownload && message.id === this.jobId) {
        this.watch(TRANSFER_IDLE_MS);
        this.job.handle(message);
      }
    }
  }

  private async acknowledgeWindow(socket: Connection['socket'], seq: number) {
    try {
      // A cancelled job still owes the gateway its last window acknowledgement.
      await this.job?.downloadBackpressure;
      if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ type: 'fileWindowAck', seq } satisfies ClientMessage));
    } catch (error) {
      if (socket === this.socket) this.fail(t(this.locale, 'fileConnectionLost'), error);
    }
  }

  private directoryResponse(event: FileTransferEvent) {
    if (event.action === 'error') {
      clearTimeout(this.timer);
      const check = this.uploadListing;
      this.uploadListing = undefined;
      if (check?.stage === 'after') {
        this.finishUploadCheck(check.transfer, false, event.message);
        return;
      }
      if (!this.directory) this.fail(event.message || t(this.locale, 'fileReadFailed'));
      else {
        this.clearQueueState();
        void recordIssue('fileReadFailed');
        this.set({ loading: false, error: event.message || t(this.locale, 'fileReadFailed') });
      }
    } else if (event.action === 'directory') {
      const directory = new RemoteFileDirectory(this.peer!.platform, event);
      const previousPath = this.view.path;
      const check = this.uploadListing;
      clearTimeout(this.timer);
      this.uploadListing = undefined;
      this.directory = directory;
      this.set({ path: directory.path, breadcrumbs: directory.breadcrumbs, entries: directory.entries, loading: false, error: null,
        canGoUp: directory.parent !== null,
        uploadUnavailableReason: this.modernHost ? 'location' : 'version',
        canUpload: directory.writableLocation && this.modernHost });
      if (check) {
        const sameFolder = directory.samePath(previousPath);
        if (check.stage === 'before') {
          if (!sameFolder) {
            this.clearQueueState();
            this.set({ error: t(this.locale, 'fileInvalidResponse') });
          } else if (directory.containsName(check.file.name)) {
            this.clearQueueState();
            this.set({ error: t(this.locale, 'fileExists') });
          } else this.beginJob(check.file.name, check.file.size, check.file, check.discardUrl);
        } else {
          const found = sameFolder && directory.confirmsFile(check.transfer.name, check.transfer.total);
          this.finishUploadCheck(check.transfer, found);
        }
      } else if (this.deferredUploads.length > 0) {
        const deferred = this.deferredUploads;
        this.deferredUploads = [];
        if (this.view.canUpload) {
          this.uploadMany(deferred);
        }
      }
    }
  }

  private finishUploadCheck(transfer: TransferProgress, found: boolean, detail?: string) {
    const error = found ? null : [t(this.locale, 'fileUploadUnconfirmed'), detail].filter(Boolean).join(' ');
    if (!found) this.clearQueueState();
    this.set({
      transfer: { ...transfer, status: found ? 'done' : 'unconfirmed', finalizing: false },
      loading: false,
      error,
    });
    if (!found) {
      void recordIssue('fileUploadUnconfirmed');
      return;
    }
    if (this.queue.length > 0 && this.view.phase === 'ready' && this.view.canUpload) {
      this.pumpUploadQueue();
    }
  }

  private send = (command: FileTransferCommand) => {
    try {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN || !this.peer) throw new Error('Closed');
      this.socket.send(JSON.stringify(command));
    } catch (error) { this.fail(t(this.locale, 'fileConnectionLost'), error); }
  };

  private list(path: string) {
    if (this.job || this.view.loading || this.view.phase !== 'ready') return;
    this.set({ loading: true, error: null });
    this.watch();
    this.send({ type: 'fileCommand', action: 'list', path, includeHidden: !!this.uploadListing });
  }

  openDirectory(entry: TransferEntry) {
    if (!this.view.entries.includes(entry) || entry.kind !== 'directory') return;
    const next = this.directory?.child(entry.name);
    if (next) {
      this.clearQueueState();
      this.list(next);
    }
  }
  goUp() {
    const parent = this.directory?.parent;
    if (parent) {
      this.clearQueueState();
      this.list(parent);
    }
  }
  navigateTo(path: string) {
    if (!this.directory?.hasAncestor(path)) return;
    this.clearQueueState();
    this.list(path);
  }
  refresh() { this.list(this.view.path); }

  saveToDevice(url: string): boolean {
    const transfer = this.view.transfer;
    if (!transfer || this.url !== url || transfer.copying) return true;
    const copy = this.savedJob?.saveToDevice();
    if (!copy) {
      this.markSaveRequested(url);
      return false;
    }
    this.set({ transfer: { ...transfer, copying: true }, error: null });
    void copy.then(() => {
      if (this.url === url) this.set({ transfer: { ...transfer, saveRequested: true, saved: true } });
    }, error => {
      if (this.url !== url) return;
      if (error instanceof DOMException && error.name === 'AbortError') {
        this.set({ transfer });
        return;
      }
      void recordIssue('fileWriteFailed', error);
      this.set({ transfer, error: t(this.locale, 'fileSaveRetry') });
    });
    return true;
  }

  markSaveRequested(url: string) {
    const transfer = this.view.transfer;
    if (transfer && this.url === url && !transfer.saveRequested) this.set({ transfer: { ...transfer, saveRequested: true } });
  }

  private canReplaceDownload(discardUrl?: string) {
    return !this.url || this.view.transfer?.saveRequested === true || discardUrl === this.url;
  }

  upload(file: File, discardUrl?: string) {
    if (!this.view.canUpload || this.view.loading || this.job || this.view.phase !== 'ready' || !this.canReplaceDownload(discardUrl)) return;
    if (!this.directory?.acceptsName(file.name)) {
      this.clearQueueState();
      this.set({ error: t(this.locale, 'fileInvalidName') });
      return;
    }
    if (this.directory.containsName(file.name)) {
      this.clearQueueState();
      this.set({ error: t(this.locale, 'fileExists') });
      return;
    }
    // Include hidden entries and links when checking whether the destination is occupied.
    this.uploadListing = { stage: 'before', file, discardUrl };
    this.refresh();
  }

  uploadMany(files: readonly File[], discardUrl?: string) {
    if (!files.length || !this.view.canUpload || this.view.phase !== 'ready' || !this.canReplaceDownload(discardUrl)) return;
    if (this.job && this.view.transfer?.direction === 'download') return;
    if (this.view.loading && !this.uploadListing) return;
    if (discardUrl) this.pendingDiscardUrl = discardUrl;
    for (const file of files) {
      this.queue.push({ id: ++this.queueSeq, file });
    }
    this.set({});
    if (!this.job && !this.view.loading && !this.uploadListing) {
      this.pumpUploadQueue();
    }
  }

  removeQueuedUpload(id: number) {
    const next = this.queue.filter(item => item.id !== id);
    if (next.length === this.queue.length) return;
    this.queue = next;
    this.set({});
  }

  clearUploadQueue() {
    if (!this.queue.length) return;
    this.clearQueueState();
    this.set({});
  }

  private pumpUploadQueue() {
    if (this.job || this.view.loading || this.uploadListing || this.view.phase !== 'ready' || !this.view.canUpload) return;
    const next = this.queue.shift();
    if (!next) return;
    const discardUrl = this.pendingDiscardUrl;
    this.pendingDiscardUrl = undefined;
    this.set({});
    this.upload(next.file, discardUrl);
  }

  download(entry: TransferEntry, discardUrl?: string) {
    if (!this.view.entries.includes(entry) || entry.kind !== 'file' || this.view.loading || this.job || this.view.phase !== 'ready') return;
    this.clearQueueState();
    this.beginJob(entry.name, entry.size, undefined, discardUrl);
  }

  private beginJob(name: string, size: number, file?: File, discardUrl?: string) {
    const path = this.directory?.child(name);
    if (!path || !this.canReplaceDownload(discardUrl)) return;
    this.releaseDownload();
    this.job = new FileTransferJob({ id: ++this.jobId, path, name, size, file, send: this.send,
      update: (progress, error, detail, cause) => this.updateJob(progress, error, detail, cause) });
    this.watch(TRANSFER_IDLE_MS);
    this.job.start();
  }

  private downloadDiagnostics() {
    const progress = this.job?.downloadDiagnostics;
    if (!progress) return;
    const peak = this.socket && 'receivePeak' in this.socket ? this.socket.receivePeak : undefined;
    const route = this.peer?.route;
    return {
      ...progress, peakFrames: peak?.frames, peakBytes: peak?.bytes,
      route: route && ['direct', 'relay', 'wss-relay', 'webrtc', 'webrtc-direct', 'webrtc-relay'].includes(route) ? route : undefined,
    };
  }

  private updateJob(transfer: TransferProgress, error?: I18nKey, detail?: string, cause?: unknown) {
    if (transfer.saving) {
      clearTimeout(this.timer);
      this.localWriteTimer = setTimeout(() => {
        this.job?.stop('error', 'fileLocalWriteTimeout', undefined, false);
      }, TRANSFER_IDLE_MS);
    }
    if (error) void recordIssue(error, cause, 'error', undefined, this.downloadDiagnostics());
    if (transfer.finalizing) this.watch(WRITE_CONFIRMATION_MS);
    if (transfer.downloadUrl) this.savedJob = this.job;
    if (transfer.status !== 'active') {
      clearTimeout(this.localWriteTimer);
      clearTimeout(this.timer);
      this.job = undefined;
    }
    if (transfer.direction === 'upload' && transfer.status === 'done') {
      // Some native hosts acknowledge completion even when the final rename failed.
      this.uploadListing = { stage: 'after', transfer };
      this.refresh();
      return;
    }
    this.url = transfer.downloadUrl;
    if (transfer.status === 'error' || transfer.status === 'cancelled') {
      this.clearQueueState();
    }
    this.set({
      transfer,
      error: error ? [t(this.locale, error), detail].filter(Boolean).join(' ') : null,
    });
  }

  cancel() {
    if (this.job?.awaitingWriteConfirmation || this.uploadListing?.stage === 'after') return;
    const cancelledPreCheck = this.uploadListing?.stage === 'before';
    if (cancelledPreCheck) this.uploadListing = undefined;
    const hadQueue = this.queue.length > 0;
    this.clearQueueState();
    if (this.job) {
      this.job.stop('cancelled');
    } else if (cancelledPreCheck || hadQueue) {
      this.set({});
    }
  }

  revokeAccess() { this.fail(t(this.locale, 'fileTransferDenied')); }

  private fail(message: string, cause?: unknown) {
    const download = this.downloadDiagnostics();
    const uncertain = this.job?.awaitingWriteConfirmation || this.uploadListing?.stage === 'after';
    const finishingLocalDownload = this.job?.savingDownload === true;
    this.disconnect();
    if (finishingLocalDownload || this.url) {
      this.set({ phase: 'disconnected', loading: false, canUpload: false, error: null });
      return;
    }
    this.job?.stop('error', undefined, undefined, false);
    const transfer = this.view.transfer;
    this.set({ phase: 'error', loading: false, canUpload: false,
      transfer: uncertain && transfer ? { ...transfer, status: 'unconfirmed', finalizing: false } : transfer,
      error: uncertain ? t(this.locale, 'fileUploadUnconfirmed') + ' ' + message : message });
    void recordIssue(uncertain ? 'fileUploadUnconfirmed' : 'fileTransferFailed', cause, 'error', undefined, download);
  }

  private disconnect() {
    clearTimeout(this.timer);
    this.uploadListing = undefined;
    this.deferredUploads = [];
    this.clearQueueState();
    if (!this.socket) return;
    if ('onfileblock' in this.socket) this.socket.onfileblock = undefined;
    this.socket.onmessage = this.socket.onerror = this.socket.onclose = this.socket.onopen = null;
    this.socket.close();
    this.socket = undefined;
  }

  private releaseDownload() {
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = undefined;
    this.savedJob?.releaseDownload();
    this.savedJob = undefined;
  }

  private stopConnection() {
    this.cancel();
    this.job = undefined;
    this.disconnect();
  }

  dispose() {
    this.stopConnection();
    this.releaseDownload();
  }
}
