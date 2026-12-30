import { Buffer } from 'buffer';
import { decodeFileBlockFrame, encodeFileBlockFrame } from '../../shared/fileBlockFrame';
import type { FileTransferCommand, FileTransferEvent, NativeFileBlock } from '../../shared/fileTransfer';
import { FILE_APPROVAL_WAIT_MS } from '../../shared/fileApproval';
import { asAppError, readErrorPayload, type ErrorPayload } from '../../shared/errors';
import type { FileTransferView, QueuedUpload, TransferEntry, TransferProgress } from './fileTransferTypes';
import { AUTO_RECONNECT_DELAYS_SEC, recoverAttemptAfterOffline } from './autoReconnect';
import { formatPrimaryId } from './devices';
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
  desktopPeer?: Pick<PeerMessage, 'hostname' | 'platform' | 'username'>;
  trackLogin?: (message: ServerMessage) => void;
  onAuthenticated?: (peer: PeerMessage) => void;
  onGatewayTokenRejected?: () => void;
  onCredentialError?: (failure: ErrorPayload) => void;
}
export type OpenFileConnection = (retry?: boolean) => Connection;
type DownloadTarget = { path: string; folder: string; peer: string };
const TRANSFER_IDLE_MS = 120_000;
const WRITE_CONFIRMATION_MS = 180_000;
const RETRYABLE_ERRORS = new Set(['CONNECTION_CLOSED', 'SESSION_INTERRUPTED', 'UNREACHABLE', 'TIMEOUT',
  'PEER_OFFLINE', 'DNS_FAILED', 'WEBRTC_FAILED', 'WEBRTC_UNAVAILABLE', 'GATEWAY_UNAVAILABLE']);
const EMPTY_UPLOAD_QUEUE: readonly QueuedUpload[] = [];
export const initialFileView: FileTransferView = {
  credentialRequired: undefined,
  phase: 'connecting', error: null, peerName: undefined, path: '', breadcrumbs: [], entries: [], loading: true, canUpload: false, canGoUp: false, transfer: null, uploadBusy: false, uploadQueue: EMPTY_UPLOAD_QUEUE,
};

export class FileTransferSession {
  private view: FileTransferView = initialFileView;
  private socket?: Connection['socket'];
  private localWriteTimer?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setTimeout>;
  private peer?: PeerMessage;
  private modernHost = false;
  private supportsResume = false;
  private peerIdentity = '';
  private downloadTarget?: DownloadTarget;
  private openConnection?: OpenFileConnection;
  private resumeCredentials?: Pick<Connection['request'], 'password' | 'token'>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private retryIndex = 0;
  private restartOnReady = false;
  private directory?: RemoteFileDirectory;
  private resumeFolder?: RemoteFileDirectory;
  private browseTarget?: { path: string; peer: string };
  private job?: FileTransferJob;
  private jobId = 0;
  private uploadListing?: { stage: 'before'; file: File; discardUrl?: string } | { stage: 'after'; transfer: TransferProgress };
  private url?: string;
  private savedJob?: FileTransferJob;
  private queue: Array<{ id: number; file: File }> = [];
  private queueSeq = 0;
  private pendingDiscardUrl?: string;
  private uploadConflict?: string;
  private deferredUploads: File[] = [];
  private uploadOnFirstListing = false;
  private accessBlocked = false;

  constructor(private language: Locale | (() => Locale), private publish: (view: FileTransferView) => void,
    private readonly allowUploadRetry = () => false) {}

  private get locale() {
    return typeof this.language === 'function' ? this.language() : this.language;
  }

  private queueSnapshot(): readonly QueuedUpload[] {
    if (!this.queue.length) return EMPTY_UPLOAD_QUEUE;
    return this.queue.map(({ id, file }) => ({ id, name: file.name, size: file.size }));
  }

  private clearQueueState() {
    this.queue = [];
    this.pendingDiscardUrl = undefined;
    this.uploadConflict = undefined;
  }

  private set(changes: Partial<FileTransferView>) {
    const nextTransfer = changes.transfer !== undefined ? changes.transfer : this.view.transfer;
    // Never offer the previous file for upload to a different folder or connection.
    if (nextTransfer?.retryFile && ((changes.path !== undefined && changes.path !== this.view.path) ||
        (changes.phase !== undefined && changes.phase !== 'ready'))) {
      changes = { ...changes, transfer: { ...nextTransfer, retryFile: undefined } };
    }
    const uploadBusy =
      Boolean(this.uploadListing) ||
      (Boolean(this.job) && nextTransfer?.direction === 'upload');
    const conflict = this.uploadConflict;
    this.view = {
      ...this.view,
      ...changes,
      uploadBusy,
      uploadConflict: conflict,
      deferredUploadCount: this.deferredUploads.length,
      uploadQueue: this.queueSnapshot(),
    };
    if (conflict) {
      this.view.error = t(this.locale, 'fileUploadConflict')
        .replace('{count}', String(this.queue.length))
        .replace('{file}', () => conflict);
    }
    // Keep the original listing visible, but read-only, while the file
    // socket reconnects and the host sends its default directory.
    if ((!this.job && !this.view.loading) || (this.downloadTarget && this.peerIdentity !== this.downloadTarget.peer)) {
      this.resumeFolder = undefined;
    }
    const folder = this.resumeFolder;
    // A directory check can take a full network round trip between uploads.
    // Reserve the same progress and cancel controls while it is pending.
    if (this.uploadListing?.stage === 'before') {
      const { name, size } = this.uploadListing.file;
      this.publish({ ...this.view, transfer: { name, total: size, done: 0, direction: 'upload', status: 'active', checking: true } });
      return;
    }
    this.publish(folder ? { ...this.view, path: folder.path, entries: folder.entries,
      breadcrumbs: folder.breadcrumbs, canGoUp: folder.parent !== null } : this.view);
  }

  private watch(timeout = 60_000, reason: I18nKey = 'fileTransferTimeout') {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(t(this.locale, reason), new Error('File session timed out'),
      reason === 'fileTransferTimeout'), timeout);
  }

  start(openConnection: OpenFileConnection, initialUploads?: readonly File[], blocked = false) {
    if (openConnection !== this.openConnection) this.resumeCredentials = undefined;
    this.openConnection = openConnection;
    this.retryIndex = 0;
    this.restartOnReady = false;
    this.browseTarget = undefined;
    this.accessBlocked = blocked;
    if (blocked) {
      this.deferredUploads = [...(initialUploads ?? [])];
      this.revokeAccess();
      return;
    }
    this.connect('start', initialUploads ?? []);
  }

  setAccessBlocked(blocked: boolean) {
    if (blocked) {
      if (!this.accessBlocked) {
        this.accessBlocked = true;
        this.revokeAccess();
      }
      return;
    }
    this.accessBlocked = false;
  }

  retry(password?: string) {
    if (this.job || !this.openConnection || (this.view.phase !== 'error' && this.view.phase !== 'disconnected')) return;
    if (this.view.credentialRequired === 'password') {
      if (!password) return;
      this.resumeCredentials = { ...this.resumeCredentials, password };
    } else if (this.view.credentialRequired === 'token') {
      this.resumeCredentials = { ...this.resumeCredentials, token: undefined };
    }
    this.reconnectBrowser();
  }

  private reconnectBrowser() {
    if (this.directory?.path) this.browseTarget ??= { path: this.directory.path, peer: this.peerIdentity };
    this.connect('retry');
  }

  private connect(attempt: 'start' | 'retry' | 'resume', initialUploads?: readonly File[]) {
    const autoResuming = attempt === 'resume';
    this.clearReconnect();
    const localDownload = this.url || this.job?.pausedDownload || this.view.canRestartDownload ? this.view.transfer : null;
    if (!this.job?.pausedDownload) {
      this.resumeFolder = undefined;
      this.stopConnection();
    } else {
      this.resumeFolder ??= this.directory;
      this.disconnect();
    }
    this.peer = undefined;
    this.directory = undefined;
    if (initialUploads) this.deferredUploads = [...initialUploads];
    this.uploadOnFirstListing = Boolean(initialUploads?.length);
    this.set({ ...initialFileView, transfer: localDownload, autoResuming, retryIn: undefined });
    try {
      // A slow desktop can keep recommending an unreachable alternative.
      // Retry using the original transport policy, with all authentication checks.
      const login = this.openConnection!(attempt !== 'start');
      const { socket, request } = login;
      const { mode, host, port, peerId } = request;
      this.set({ peerTarget: formatPrimaryId({ mode, host, port: port?.toString(), peerId }) });
      this.socket = socket;
      socket.binaryType = 'arraybuffer';
      this.watch();
      socket.onopen = () => {
        try { socket.send(JSON.stringify({ ...request, ...this.resumeCredentials })); }
        catch (error) { this.fail(t(this.locale, 'fileConnectionLost'), error, true); }
      };
      const receiveBlock = (block: NativeFileBlock) => {
        if (this.socket !== socket || !this.peer || this.view.phase !== 'ready' || !this.job ||
            this.job.savingDownload || this.job.pausedDownload || block.id !== this.jobId) return;
        this.watch(TRANSFER_IDLE_MS);
        this.job.handle(block);
        return this.job?.downloadBackpressure;
      };
      if ('onfileblock' in socket) socket.onfileblock = receiveBlock;
      socket.onmessage = ({data}) => {
        if (this.socket !== socket) return;
        try {
          if (this.peer?.fileBinary && data instanceof ArrayBuffer) {
            receiveBlock(decodeFileBlockFrame(new Uint8Array(data), 'download'));
            return;
          }
          if (typeof data !== 'string') throw new Error('Unexpected file frame');
          this.receive(JSON.parse(data) as ServerMessage, login);
        } catch (error) {
          this.fail(t(this.locale, 'fileInvalidResponse'), error);
        }
      };
      socket.onclose = socket.onerror = () => {
        if (socket === this.socket) this.fail(t(this.locale, 'fileConnectionLost'), undefined, true);
      };
    } catch (error) {
      this.fail(t(this.locale, 'fileConnectionLost'), error, true);
    }
  }

  private clearReconnect() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.retryDownload);
      window.removeEventListener('offline', this.waitForNetwork);
    }
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.retryWhenVisible);
  }

  private retryWhenVisible = () => {
    if (document.visibilityState === 'visible') this.retryDownload();
  };

  private waitForNetwork = () => {
    if (navigator.onLine !== false) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.set({ retryIn: 'offline' });
  };

  private retryDownload = () => {
    if (!this.view.autoResuming || !this.job?.pausedDownload || this.view.phase !== 'error') return;
    if (navigator.onLine === false) return this.waitForNetwork();
    // Only a confirmed offline interval replenishes the retry budget.
    this.retryIndex = recoverAttemptAfterOffline(this.retryIndex + 1, this.view.retryIn === 'offline');
    this.connect('resume');
  };

  private scheduleReconnect() {
    const delay = AUTO_RECONNECT_DELAYS_SEC[this.retryIndex];
    if (delay === undefined || this.job?.savingDownload) return;
    this.clearReconnect();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.retryDownload);
      window.addEventListener('offline', this.waitForNetwork);
    }
    // Background tabs may keep downloading. If timers were throttled, let
    // returning to the tab claim this retry immediately.
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.retryWhenVisible);
    const tick = (seconds: number) => {
      if (navigator.onLine === false) return this.waitForNetwork();
      if (!seconds) return this.retryDownload();
      this.set({ retryIn: seconds });
      this.reconnectTimer = setTimeout(() => tick(seconds - 1), 1000);
    };
    tick(delay);
  }

  private receive(message: ServerMessage, login: Connection) {
    const loggingIn = this.view.phase === 'connecting' || this.view.phase === 'awaitingApproval';
    if (loggingIn && message.type === 'webrtcFallback') login.trackLogin?.(message);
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
      const [coreVersion] = String(message.version ?? '').split(/[-+]/, 1);
      const [major, minor, patch] = coreVersion.split('.').map(Number);
      this.modernHost = major > 1 || major === 1 && (minor > 1 || minor === 1 && patch >= 10);
      this.supportsResume = major > 1 || major === 1 && (minor > 4 || minor === 4 && patch >= 2);
      if (!this.peer) this.revokeAccess();
    } else if (message.type === 'permissions' && message.fileTransferAllowed === false) {
      this.revokeAccess();
    } else if (message.type === 'status' && message.state === 'live') {
      if (!this.peer) { this.revokeAccess(); return; }
      if (!loggingIn) return;
      login.trackLogin?.(this.peer);
      login.trackLogin?.(message);
      const { mode, host, port, peerId, idServer, key } = login.request;
      this.peerIdentity = JSON.stringify([mode, host, port, peerId, idServer, key,
        this.peer.platform, this.peer.hostname, this.peer.username]);
      this.set({ phase: 'ready', peerName: this.peer.hostname?.trim() || undefined });
      // The original login callback would save the rejected credentials again.
      if (!this.resumeCredentials) login.onAuthenticated?.(this.peer);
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
      this.fail(approvalTimeout ? t(this.locale, 'fileApprovalTimeout') : reason, failure,
        !approvalTimeout && RETRYABLE_ERRORS.has(failure.code) && !['identity', 'login', 'admission'].includes(failure.stage));
      // Session state must also change while locked or preserving a paused checkpoint.
      if (failure.code === 'GATEWAY_TOKEN_INVALID') login.onGatewayTokenRejected?.();
      if (rejectedLogin) {
        // Returning to the home form unmounts the session and revokes the
        // local download URL. Keep both unsaved files and checkpoints here.
        if (login.onCredentialError && !this.job?.pausedDownload && this.canReplaceDownload()) {
          login.onCredentialError(failure);
          return;
        }
        const token = failure.code === 'GATEWAY_TOKEN_INVALID';
        this.set({ phase: 'error', credentialRequired: token ? 'token' : 'password',
          error: this.job?.pausedDownload ? t(this.locale, token ? 'fileResumeGatewayToken' : 'fileResumePassword') : reason });
      }
    } else if (message.type === 'status' && message.state === 'closed') {
      this.fail(t(this.locale, 'fileConnectionLost'), undefined, true);
    } else if (message.type === 'fileEvent' && this.peer && this.view.phase === 'ready') {
      if (message.id === 0 && this.view.loading) this.directoryResponse(message, login.desktopPeer);
      else if (this.job && !this.job.savingDownload && !this.job.pausedDownload && message.id === this.jobId) {
        this.watch(TRANSFER_IDLE_MS);
        this.job.handle(message);
      }
    }
  }

  private async acknowledgeWindow(socket: Connection['socket'], seq: number) {
    try {
      // Pause and cancellation unblock an in-flight wait. The ACK belongs to
      // the socket, even if a new job has already replaced the old one.
      await this.job?.downloadBackpressure;
      if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ type: 'fileWindowAck', seq } satisfies ClientMessage));
    } catch (error) {
      if (socket === this.socket) this.fail(t(this.locale, 'fileConnectionLost'), error, true);
    }
  }

  private showDirectory(directory: RemoteFileDirectory, error: string | null = null) {
    this.directory = directory;
    this.set({ path: directory.path, breadcrumbs: directory.breadcrumbs, entries: directory.entries, loading: false, error,
      canGoUp: directory.parent !== null,
      uploadUnavailableReason: this.modernHost ? 'location' : 'version',
      canUpload: directory.writableLocation && this.modernHost });
  }

  private directoryResponse(event: FileTransferEvent, desktop?: Connection['desktopPeer']) {
    if (event.action === 'error') {
      clearTimeout(this.timer);
      const check = this.uploadListing;
      this.uploadListing = undefined;
      if (check?.stage === 'after') {
        this.finishUploadCheck(check.transfer, false, event.message);
        return;
      }
      if (this.browseTarget && this.directory) {
        this.browseTarget = undefined;
        this.showDirectory(this.directory, t(this.locale, 'fileFolderRestoreFailed'));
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
      const uploadNow = this.uploadOnFirstListing;
      this.uploadOnFirstListing = false;
      if (!this.modernHost) this.deferredUploads = [];
      clearTimeout(this.timer);
      this.uploadListing = undefined;
      const target = this.browseTarget;
      this.browseTarget = undefined;
      if (target && target.peer === this.peerIdentity && !directory.samePath(target.path)) {
        // The first reply is the host's default folder. Keep it as a fallback
        // without exposing its upload button before the requested path arrives.
        if (!this.directory) {
          this.directory = directory;
          this.browseTarget = target;
          this.requestDirectory(target.path);
        } else this.showDirectory(this.directory, t(this.locale, 'fileFolderRestoreFailed'));
        return;
      }
      // The file login is independent of the desktop where the user dropped the files.
      const changedPeer = (target && target.peer !== this.peerIdentity) || (uploadNow && desktop &&
        (desktop.hostname !== this.peer!.hostname || desktop.platform !== this.peer!.platform ||
         desktop.username !== this.peer!.username));
      this.showDirectory(directory, changedPeer ? t(this.locale, 'fileFolderPeerChanged') : null);
      if (this.downloadTarget && this.downloadTarget.peer !== this.peerIdentity) {
        this.downloadTarget = undefined;
        this.restartOnReady = false;
        this.job?.stop('error', 'fileResumePeerChanged', undefined, false);
        this.set({ canRestartDownload: false, autoResuming: false, error: t(this.locale, 'fileResumePeerChanged') });
      } else if (this.job?.pausedDownload) {
        if (!this.supportsResume) this.job.stop('error', 'fileResumeUnsupported', undefined, false);
        else if (this.view.autoResuming) this.continueJob();
      } else if (this.restartOnReady) {
        this.restartOnReady = false;
        this.restartDownload();
      } else if (check) {
        const sameFolder = directory.samePath(previousPath);
        if (check.stage === 'before') {
          if (!sameFolder) {
            this.clearQueueState();
            this.set({ error: t(this.locale, 'fileInvalidResponse') });
          } else if (directory.containsName(check.file.name)) {
            this.blockUpload(check.file.name, check.discardUrl);
          } else this.beginJob(check.file.name, check.file.size, check.file, check.discardUrl);
        } else {
          const found = sameFolder && directory.confirmsFile(check.transfer.name, check.transfer.total);
          this.finishUploadCheck(check.transfer, found);
        }
      } else if (uploadNow && !changedPeer) {
        this.confirmDeferredUploads();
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
      if ('sendNativeFileCommand' in this.socket && this.socket.sendNativeFileCommand(command)) return;
      if (command.action === 'block' && command.data instanceof Uint8Array) {
        if (this.peer.fileBinary) {
          this.socket.send(encodeFileBlockFrame({ ...command, data: command.data }));
          return;
        }
        const { buffer, byteOffset, byteLength } = command.data;
        command = { ...command, data: Buffer.from(buffer, byteOffset, byteLength).toString('base64') };
      }
      this.socket.send(JSON.stringify(command));
    } catch (error) { this.fail(t(this.locale, 'fileConnectionLost'), error, true); }
  };

  private list(path: string, changes: Partial<FileTransferView> = {}) {
    if (this.job || this.view.loading || this.view.phase !== 'ready') return;
    this.set({ ...changes, loading: true, error: null });
    this.requestDirectory(path);
  }

  private requestDirectory(path: string) {
    this.watch();
    this.send({ type: 'fileCommand', action: 'list', path, includeHidden: !!this.uploadListing });
  }

  openDirectory(entry: TransferEntry) {
    if (this.uploadConflict || !this.view.entries.includes(entry) || entry.kind !== 'directory') return;
    const next = this.directory?.child(entry.name);
    if (next) {
      this.clearQueueState();
      this.list(next);
    }
  }
  goUp() {
    if (this.uploadConflict) return;
    const parent = this.directory?.parent;
    if (parent) {
      this.clearQueueState();
      this.list(parent);
    }
  }
  navigateTo(path: string) {
    if (this.uploadConflict || !this.directory?.hasAncestor(path)) return;
    this.clearQueueState();
    this.list(path);
  }
  refresh() { if (!this.uploadConflict) this.list(this.view.path); }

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

  dismissResult(transfer: TransferProgress, discardUrl?: string) {
    if (this.view.transfer !== transfer || this.job || this.uploadListing || this.queue.length ||
        transfer.copying || !this.canReplaceDownload(discardUrl)) return;
    this.releaseDownload();
    this.downloadTarget = undefined;
    this.set({ transfer: null, canRestartDownload: false, error: this.view.phase === 'ready' ? null : this.view.error });
  }

  confirmDeferredUploads() {
    if (!this.deferredUploads.length || !this.view.canUpload || this.view.loading ||
        this.view.phase !== 'ready' || this.job || !this.canReplaceDownload()) return;
    const files = this.deferredUploads;
    this.deferredUploads = [];
    this.uploadMany(files);
  }

  cancelDeferredUploads() {
    this.deferredUploads = [];
    this.uploadOnFirstListing = false;
    this.set({});
  }

  private blockUpload(name: string, discardUrl?: string, failedJob?: TransferProgress) {
    if (this.queue.length) {
      this.uploadConflict = name;
      this.pendingDiscardUrl = discardUrl;
    }
    this.set({
      transfer: this.url ? this.view.transfer : failedJob ?? null,
      error: this.uploadConflict ? null : t(this.locale, 'fileNameExists').replace('{file}', () => name),
    });
  }

  skipUploadConflict() {
    if (!this.uploadConflict || this.view.transfer?.copying) return;
    this.uploadConflict = undefined;
    this.set({ error: null });
    this.pumpUploadQueue();
  }

  upload(file: File, discardUrl?: string) {
    if (this.deferredUploads.length || this.uploadConflict || !this.view.canUpload || this.view.loading || this.job ||
        this.view.phase !== 'ready' || !this.canReplaceDownload(discardUrl)) return;
    if (!this.directory?.acceptsName(file.name)) {
      this.clearQueueState();
      this.set({ error: t(this.locale, 'fileInvalidName') });
      return;
    }
    if (this.directory.containsName(file.name)) {
      this.blockUpload(file.name, discardUrl);
      return;
    }
    // Include hidden entries and links when checking whether the destination is occupied.
    this.uploadListing = { stage: 'before', file, discardUrl };
    this.refresh();
  }

  uploadMany(files: readonly File[], discardUrl?: string) {
    const confirmed = this.uploadListing?.stage === 'before' ? this.uploadListing.discardUrl : this.pendingDiscardUrl;
    if (this.deferredUploads.length || !files.length || !this.view.canUpload || this.view.phase !== 'ready' ||
        !this.canReplaceDownload(discardUrl ?? confirmed)) return;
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
    if (!next.length) return this.clearUploadQueue();
    this.queue = next;
    this.set({});
  }

  clearUploadQueue() {
    if (!this.queue.length) return;
    const blocked = !!this.uploadConflict;
    this.clearQueueState();
    this.set(blocked ? { error: null } : {});
  }

  private pumpUploadQueue() {
    if (this.uploadConflict || this.job || this.view.loading || this.uploadListing || this.view.phase !== 'ready' || !this.view.canUpload) return;
    const next = this.queue.shift();
    if (!next) return;
    const discardUrl = this.pendingDiscardUrl;
    this.pendingDiscardUrl = undefined;
    this.set({});
    this.upload(next.file, discardUrl);
  }

  download(entry: TransferEntry, discardUrl?: string) {
    if (this.uploadConflict || this.deferredUploads.length || !this.view.entries.includes(entry) || entry.kind !== 'file' ||
        this.view.loading || this.job || this.view.phase !== 'ready') return;
    this.clearQueueState();
    this.beginJob(entry.name, entry.size, undefined, discardUrl);
  }

  pauseDownload() {
    if (this.view.autoResuming) {
      this.clearReconnect();
      if (this.view.loading) {
        this.disconnect();
        this.set({ phase: 'error', loading: false, canUpload: false, error: t(this.locale, 'fileConnectionLost') });
      }
      this.set({ autoResuming: false, retryIn: undefined });
    } else this.job?.pause(true);
  }

  private resumePausedDownload() {
    this.retryIndex = 0;
    if (this.view.phase !== 'error') return this.continueJob();
    if (navigator.onLine !== false) return this.connect('resume');
    this.set({ autoResuming: true });
    this.scheduleReconnect();
  }

  resumeDownload(credential?: string) {
    if (!this.job?.pausedDownload || this.job.savingDownload) return;
    const required = this.view.credentialRequired;
    if (required) {
      if (!credential) return;
      this.resumeCredentials = { ...this.resumeCredentials, [required]: credential };
      this.set({ credentialRequired: undefined });
    }
    this.resumePausedDownload();
  }

  resumeDownloadAfterGatewayAuth() {
    if (!this.job?.pausedDownload || this.job.savingDownload) return;
    if (this.view.credentialRequired === 'token') {
      this.resumeCredentials = { ...this.resumeCredentials, token: undefined };
      this.set({ credentialRequired: undefined });
    }
    this.resumePausedDownload();
  }

  private continueJob() {
    if (!this.job?.pausedDownload || this.job.savingDownload || this.view.phase !== 'ready' || this.view.loading) return;
    this.watch(TRANSFER_IDLE_MS);
    this.job.resume(++this.jobId);
  }

  restartDownload(password?: string) {
    const transfer = this.view.transfer;
    if (!this.view.canRestartDownload || !this.downloadTarget || !transfer || this.job || this.view.loading) return;
    const required = this.view.credentialRequired;
    if (required === 'password') {
      if (!password) return;
      this.resumeCredentials = { ...this.resumeCredentials, password };
      this.set({ credentialRequired: undefined });
    } else if (required === 'token') {
      return;
    }
    if (this.view.phase === 'error') {
      this.restartOnReady = true;
      this.connect('retry');
    } else if (this.view.phase === 'ready' && this.peerIdentity === this.downloadTarget.peer) {
      this.beginJob(transfer.name, transfer.total, undefined, undefined, this.downloadTarget);
    }
  }

  restartDownloadAfterGatewayAuth() {
    const transfer = this.view.transfer;
    if (!this.view.canRestartDownload || !this.downloadTarget || !transfer || this.job || this.view.loading) return;
    if (this.view.credentialRequired === 'token') {
      this.resumeCredentials = { ...this.resumeCredentials, token: undefined };
      this.set({ credentialRequired: undefined });
    } else if (this.view.credentialRequired) {
      return;
    }
    if (this.view.phase === 'error') {
      this.restartOnReady = true;
      this.connect('retry');
    } else if (this.view.phase === 'ready' && this.peerIdentity === this.downloadTarget.peer) {
      this.beginJob(transfer.name, transfer.total, undefined, undefined, this.downloadTarget);
    }
  }

  private beginJob(name: string, size: number, file?: File, discardUrl?: string, restart?: DownloadTarget) {
    const path = restart?.path ?? this.directory?.child(name);
    if (!path || !this.canReplaceDownload(discardUrl)) return;
    this.releaseDownload();
    this.downloadTarget = file ? undefined : restart ?? { path, folder: this.view.path, peer: this.peerIdentity };
    this.retryIndex = 0;
    this.job = new FileTransferJob({ id: ++this.jobId, path, name, size, file, send: this.send,
      supportsResume: this.supportsResume,
      update: (progress, error, detail, cause) => {
        if (file && progress.status === 'error' && error && error !== 'fileExists' && this.allowUploadRetry()) {
          this.updateJob({ ...progress, retryFile: file }, error, detail, cause);
        } else this.updateJob(progress, error, detail, cause);
      } });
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
      clearTimeout(this.localWriteTimer);
      this.localWriteTimer = setTimeout(() => {
        this.job?.stop('error', 'fileLocalWriteTimeout', undefined, false);
      }, TRANSFER_IDLE_MS);
    }
    if (transfer.status === 'paused') {
      this.set({ transfer, error: error ? t(this.locale, error) : this.view.error });
      if (!transfer.saving) {
        clearTimeout(this.localWriteTimer);
        if (this.view.autoResuming) this.scheduleReconnect();
      }
      return;
    }
    // A successful login alone must not reset the retry budget. Require
    // actual progress beyond the last checkpoint before starting a new round.
    if (transfer.done > (this.view.transfer?.done ?? 0)) this.retryIndex = 0;
    if (error) void recordIssue(error, cause, 'error', undefined, this.downloadDiagnostics());
    if (transfer.finalizing) this.watch(WRITE_CONFIRMATION_MS);
    const restoreFolder = transfer.downloadUrl && this.downloadTarget?.folder;
    if (transfer.downloadUrl) this.savedJob = this.job;
    if (transfer.status !== 'active') {
      this.clearReconnect();
      clearTimeout(this.localWriteTimer);
      clearTimeout(this.timer);
      this.job = undefined;
      if (transfer.status !== 'error') this.downloadTarget = undefined;
    }
    if (transfer.direction === 'upload' && transfer.status === 'done') {
      // Some native hosts acknowledge completion even when the final rename failed.
      this.uploadListing = { stage: 'after', transfer };
      this.refresh();
      return;
    }
    this.url = transfer.downloadUrl;
    if (transfer.direction === 'upload' && error === 'fileExists') {
      this.blockUpload(transfer.name, undefined, transfer);
      return;
    }
    if (transfer.status === 'error' || transfer.status === 'cancelled') {
      this.clearQueueState();
    }
    const result = {
      transfer, autoResuming: false, retryIn: undefined, credentialRequired: undefined,
      canRestartDownload: !!this.downloadTarget && transfer.status === 'error',
      error: error ? [t(this.locale, error), detail].filter(Boolean).join(' ') : null,
    };
    // Publish completion and start restoring the directory together so a
    // frame of the remote home directory never replaces the current list.
    if (restoreFolder && this.view.phase === 'ready' && !this.view.loading &&
        this.directory && !this.directory.samePath(restoreFolder)) this.list(restoreFolder, result);
    else this.set(result);
  }

  cancel() {
    if (this.job?.awaitingWriteConfirmation || this.uploadListing?.stage === 'after') return;
    if (this.uploadListing?.stage === 'before') {
      // Every directory reply has id 0. Retire this socket so a late reply cannot
      // authorize a new upload or replace a directory selected after cancellation.
      this.reconnectBrowser();
      return;
    }
    this.clearReconnect();
    if (this.job?.pausedDownload && (this.view.loading || this.view.phase === 'error')) {
      this.disconnect();
      this.set({ phase: 'disconnected', loading: false, canUpload: false });
    }
    if (this.job) {
      this.clearQueueState();
      this.job.stop('cancelled');
    } else this.clearUploadQueue();
  }

  revokeAccess() {
    this.downloadTarget = undefined;
    if (this.job?.pausedDownload) this.job.stop('error', undefined, undefined, false);
    this.fail(t(this.locale, 'fileTransferDenied'), undefined, false, true);
  }

  private fail(message: string, cause?: unknown, retryable = false, accessRevoked = false) {
    const download = this.downloadDiagnostics();
    const uncertain = this.job?.awaitingWriteConfirmation || this.uploadListing?.stage === 'after';
    const finishingLocalDownload = this.job?.savingDownload && !this.job.pausedDownload;
    const loggingIn = this.view.phase === 'connecting' || this.view.phase === 'awaitingApproval';
    const interrupted = retryable && this.job?.canSuspend;
    const retry = retryable && this.view.phase !== 'awaitingApproval' && (interrupted || this.view.autoResuming);
    this.clearReconnect();
    this.restartOnReady = false;
    this.disconnect();
    if (finishingLocalDownload || (this.url && !loggingIn && !accessRevoked && retryable)) {
      this.set({ phase: 'disconnected', loading: false, canUpload: false, error: null });
      return;
    }
    let failureEvent: I18nKey = uncertain ? 'fileUploadUnconfirmed' : 'fileTransferFailed';
    if (interrupted) this.job?.pause(false);
    else if (this.job && !this.job.pausedDownload) {
      const reason = retryable && download?.receivedBytes && this.job.resumeUnavailable;
      if (reason) {
        failureEvent = reason;
        message += ' ' + t(this.locale, reason);
      }
      this.job.stop('error', undefined, undefined, false);
    }
    const transfer = this.view.transfer;
    const autoResuming = !!(retry && this.job?.pausedDownload && this.retryIndex < AUTO_RECONNECT_DELAYS_SEC.length);
    if (retry && this.job?.pausedDownload && !autoResuming) message += ' ' + t(this.locale, 'fileRetryExhausted');
    this.set({ phase: 'error', loading: false, canUpload: false,
      autoResuming, retryIn: undefined, canRestartDownload: !!this.downloadTarget && transfer?.status === 'error',
      transfer: uncertain && transfer ? { ...transfer, status: 'unconfirmed', finalizing: false } : transfer,
      error: uncertain ? t(this.locale, 'fileUploadUnconfirmed') + ' ' + message : message });
    if (autoResuming) {
      if (interrupted && this.retryIndex === 0) {
        void recordIssue('fileDownloadInterrupted', cause, 'warning', undefined, download);
      }
      this.scheduleReconnect();
    } else {
      const level = retryable && this.job?.pausedDownload && !retry ? 'warning' : 'error';
      void recordIssue(failureEvent, cause, level, undefined, download);
    }
  }

  private disconnect() {
    clearTimeout(this.timer);
    this.uploadListing = undefined;
    this.uploadOnFirstListing = false;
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
    if (this.job) this.cancel();
    else this.clearReconnect();
    this.job = undefined;
    this.disconnect();
  }

  dispose() {
    this.stopConnection();
    // stopConnection() -> cancel() returns early during write confirmation or post-upload checks.
    clearTimeout(this.localWriteTimer);
    this.localWriteTimer = undefined;
    this.clearReconnect();
    this.deferredUploads = [];
    this.releaseDownload();
    this.openConnection = undefined;
    this.resumeCredentials = undefined;
  }
}
