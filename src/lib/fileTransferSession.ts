import type { FileTransferCommand, FileTransferEvent } from '../../shared/fileTransfer';
import { FILE_APPROVAL_WAIT_MS } from '../../shared/fileApproval';
import { asAppError, readErrorPayload, type ErrorPayload } from '../../shared/errors';
import type { FileTransferView, TransferEntry, TransferProgress } from './fileTransferTypes';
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
export const initialFileView: FileTransferView = {
  phase: 'connecting', error: null, path: '', entries: [], loading: true, canUpload: false, canGoUp: false, transfer: null,
};

export class FileTransferSession {
  private view: FileTransferView = initialFileView;
  private socket?: Connection['socket'];
  private timer?: ReturnType<typeof setTimeout>;
  private peer?: PeerMessage;
  private modernHost = false;
  private directory?: RemoteFileDirectory;
  private job?: FileTransferJob;
  private jobId = 0;
  private uploadListing?: { stage: 'before'; file: File; discardUrl?: string } | { stage: 'after'; transfer: TransferProgress };
  private url?: string;

  constructor(private locale: Locale, private publish: (view: FileTransferView) => void) {}

  private set(changes: Partial<FileTransferView>) {
    this.view = { ...this.view, ...changes };
    this.publish(this.view);
  }

  private watch(timeout = 60_000, reason: I18nKey = 'fileTransferTimeout') {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(t(this.locale, reason)), timeout);
  }

  start(openConnection: OpenFileConnection) {
    const localDownload = this.url ? this.view.transfer : null;
    this.stopConnection();
    this.peer = undefined;
    this.directory = undefined;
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
      this.set({ phase: 'ready' });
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
      else if (this.job && message.id === this.jobId) {
        this.watch();
        this.job.handle(message);
      }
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
      this.set({ path: directory.path, entries: directory.entries, loading: false, error: null,
        canGoUp: directory.parent !== null,
        uploadUnavailableReason: this.modernHost ? 'location' : 'version',
        canUpload: directory.writableLocation && this.modernHost });
      if (check) {
        const sameFolder = directory.samePath(previousPath);
        if (check.stage === 'before') {
          if (!sameFolder) this.set({ error: t(this.locale, 'fileInvalidResponse') });
          else if (directory.containsName(check.file.name)) {
            this.set({ error: t(this.locale, 'fileExists') });
          } else this.beginJob(check.file.name, check.file.size, check.file, check.discardUrl);
        } else {
          const found = sameFolder && directory.confirmsFile(check.transfer.name, check.transfer.total);
          this.finishUploadCheck(check.transfer, found);
        }
      }
    }
  }

  private finishUploadCheck(transfer: TransferProgress, found: boolean, detail?: string) {
    const error = found ? null : [t(this.locale, 'fileUploadUnconfirmed'), detail].filter(Boolean).join(' ');
    this.set({ transfer: { ...transfer, status: found ? 'done' : 'unconfirmed', finalizing: false }, loading: false, error });
    if (!found) void recordIssue('fileUploadUnconfirmed');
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
    if (next) this.list(next);
  }
  goUp() { const parent = this.directory?.parent; if (parent) this.list(parent); }
  refresh() { this.list(this.view.path); }

  markSaveRequested(url: string) {
    const transfer = this.view.transfer;
    if (transfer && this.url === url && !transfer.saveRequested) this.set({ transfer: { ...transfer, saveRequested: true } });
  }

  private canReplaceDownload(discardUrl?: string) {
    return !this.url || this.view.transfer?.saveRequested === true || discardUrl === this.url;
  }

  upload(file: File, discardUrl?: string) {
    if (!this.view.canUpload || this.view.loading || this.job || this.view.phase !== 'ready' || !this.canReplaceDownload(discardUrl)) return;
    if (!this.directory?.acceptsName(file.name)) { this.set({ error: t(this.locale, 'fileInvalidName') }); return; }
    if (this.directory.containsName(file.name)) {
      this.set({ error: t(this.locale, 'fileExists') });
      return;
    }
    // Include hidden entries and links when checking whether the destination is occupied.
    this.uploadListing = { stage: 'before', file, discardUrl };
    this.refresh();
  }

  download(entry: TransferEntry, discardUrl?: string) {
    if (!this.view.entries.includes(entry) || entry.kind !== 'file' || this.view.loading || this.job || this.view.phase !== 'ready') return;
    this.beginJob(entry.name, entry.size, undefined, discardUrl);
  }

  private beginJob(name: string, size: number, file?: File, discardUrl?: string) {
    const path = this.directory?.child(name);
    if (!path || !this.canReplaceDownload(discardUrl)) return;
    this.releaseDownload();
    this.job = new FileTransferJob({ id: ++this.jobId, path, name, size, file, send: this.send,
      update: (progress, error, detail) => this.updateJob(progress, error, detail) });
    this.watch();
    this.job.start();
  }

  private updateJob(transfer: TransferProgress, error?: I18nKey, detail?: string) {
    if (error) void recordIssue(error);
    if (transfer.status !== 'active') {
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
    this.set({ transfer, error: error ? [t(this.locale, error), detail].filter(Boolean).join(' ') : null });
  }

  cancel() { if (!this.job?.awaitingWriteConfirmation) this.job?.stop('cancelled'); }

  revokeAccess() { this.fail(t(this.locale, 'fileTransferDenied')); }

  private fail(message: string, cause?: unknown) {
    const uncertain = this.job?.awaitingWriteConfirmation || this.uploadListing?.stage === 'after';
    this.disconnect();
    this.job?.stop('error', undefined, undefined, false);
    const transfer = this.view.transfer;
    this.set({ phase: 'error', loading: false, canUpload: false,
      transfer: uncertain && transfer ? { ...transfer, status: 'unconfirmed', finalizing: false } : transfer,
      error: uncertain ? t(this.locale, 'fileUploadUnconfirmed') + ' ' + message : message });
    void recordIssue(uncertain ? 'fileUploadUnconfirmed' : 'fileTransferFailed', cause);
  }

  private disconnect() {
    clearTimeout(this.timer);
    this.uploadListing = undefined;
    if (!this.socket) return;
    this.socket.onmessage = this.socket.onerror = this.socket.onclose = this.socket.onopen = null;
    this.socket.close();
    this.socket = undefined;
  }

  private releaseDownload() {
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = undefined;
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
