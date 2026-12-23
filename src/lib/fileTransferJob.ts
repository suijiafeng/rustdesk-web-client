import { canStageDownload, DownloadStorage } from './downloadStorage';
import { DownloadCheckpoint, resumeOffset } from './downloadCheckpoint';
import { FILE_BLOCK_BYTES, MAX_RESUME_OFFSET, decodeFileBlock, type NativeFileBlock, type FileTransferCommand, type FileTransferEvent } from '../../shared/fileTransfer';
import type { TransferProgress } from './fileTransferTypes';
import type { I18nKey } from './i18n';

// FileTransferError carries host text only. Limit manual retries to known
// contention errors. A missing file, denied access or unknown error is final.
function isFileBusy(message: string) {
  return /\b(EBUSY|EAGAIN|EWOULDBLOCK|ERROR_SHARING_VIOLATION|ERROR_LOCK_VIOLATION)\b/i.test(message) ||
    /\b(device or resource busy|resource temporarily unavailable|sharing violation|file (?:is )?(?:locked|busy|in use)|being used by another process)\b/i.test(message) ||
    /文件(?:正由另一进程使用|被占用|已锁定)|另一个程序正在使用此文件|设备或资源忙/.test(message);
}

// Limit unacknowledged upload data to 512 KiB. The stream writes blocks in order.
const UPLOAD_WINDOW_BLOCKS = 4;

type JobOptions = {
  id: number;
  path: string;
  name: string;
  size: number;
  file?: File;
  supportsResume?: boolean;
  send: (command: FileTransferCommand) => void;
  update: (progress: TransferProgress, error?: I18nKey, detail?: string, cause?: unknown) => void;
};

// RustDesk uses one entry per job here. A host "done", not the last data block, commits the transfer.
export class FileTransferJob {
  private active = true;
  private offset = 0;
  private uploadState: 'waiting' | 'sending' | 'finishing' = 'waiting';
  private readonly pendingEnds: number[] = [];
  private readingUpload = false;
  private metadata = false;
  private confirmed = false;
  private modified = 0;
  private manifestPath = '';
  private paused = false;
  private checkpoint?: DownloadCheckpoint;
  private eof = false;
  private storage?: DownloadStorage;
  private saving = false;
  private writeError?: unknown;
  private parts: Blob[] = [];
  private batch: Uint8Array<ArrayBuffer>[] = [];
  private batchBytes = 0;
  private total: number;
  private lastReport = 0;
  private speedTimer?: ReturnType<typeof setInterval>;
  private bytesPerSecond?: number;

  constructor(private options: JobOptions) {
    this.total = options.size;
  }

  private readonly startedAt = performance.now();

  get downloadDiagnostics() {
    if (this.options.file) return undefined;
    return {
      receivedBytes: this.offset,
      totalBytes: this.total,
      elapsedMs: Math.round(performance.now() - this.startedAt),
    };
  }

  get awaitingWriteConfirmation() {
    return this.active && this.uploadState === 'finishing';
  }

  get savingDownload() {
    return this.active && this.saving && !this.options.file;
  }

  get pausedDownload() { return this.active && this.paused; }

  get resumeUnavailable(): I18nKey | undefined {
    if (resumeOffset(this.offset) > MAX_RESUME_OFFSET) return 'fileResumeLimit';
    if (!this.options.supportsResume || !this.modified || !(this.confirmed || this.checkpoint)) {
      return 'fileResumeUnsupported';
    }
  }

  get canSuspend() {
    return this.active && !this.options.file && !this.paused && !this.saving && !this.resumeUnavailable;
  }

  private report(status: TransferProgress['status'], error?: I18nKey, detail?: string, downloadUrl?: string) {
    const receiving = status === 'active' && !this.saving && !this.options.file;
    if (!receiving && this.speedTimer !== undefined) {
      clearInterval(this.speedTimer);
      this.speedTimer = undefined;
      this.bytesPerSecond = undefined;
    }
    this.options.update({
      direction: this.options.file ? 'upload' : 'download', name: this.options.name,
      done: this.offset, total: this.total, status, downloadUrl, finalizing: this.awaitingWriteConfirmation,
      saving: this.savingDownload, canPause: this.canSuspend && this.offset > 0,
      verifying: receiving && this.checkpoint?.committed === this.offset, bytesPerSecond: this.bytesPerSecond,
    }, error, detail, this.writeError);
  }

  pause(notifyHost: boolean, reason?: I18nKey) {
    if (!this.canSuspend || (notifyHost && !this.offset)) return;
    this.paused = true;
    this.saving = true;
    this.report('paused', reason);
    if (notifyHost) this.options.send({ type: 'fileCommand', action: 'cancel', id: this.options.id });
    try {
      if (this.storage) this.storage.suspend(this.offset, this.readCheckpoint, this.takeBatch());
      else {
        this.flushBatch();
        this.readCheckpoint(new Blob(this.parts));
      }
    } catch (error) {
      this.failWrite(error);
    }
  }

  private readCheckpoint = (file: Blob) => {
    void DownloadCheckpoint.read(file, this.offset).then(checkpoint => {
      if (!this.active) return;
      this.checkpoint = checkpoint;
      this.saving = false;
      this.report('paused');
    }).catch(this.failWrite);
  };

  resume(id: number) {
    if (!this.pausedDownload || this.saving || !this.checkpoint) return;
    if (this.offset <= 1) {
      this.releaseDownload();
      this.parts = [];
      this.offset = 0;
    }
    this.options.id = id;
    this.paused = false;
    this.metadata = false;
    this.confirmed = false;
    this.eof = false;
    this.lastReport = 0;
    this.start();
  }

  start() {
    const { file, id, path } = this.options;
    this.report('active');
    if (file) {
      this.options.send({ type: 'fileCommand', action: 'upload', id, path, size: file.size,
        modified: Math.max(0, Math.floor(file.lastModified / 1000)) });
    } else {
      this.options.send({ type: 'fileCommand', action: 'download', id, path });
    }
  }

  get downloadBackpressure() { return this.paused || this.saving ? undefined : this.storage?.backpressure; }

  saveToDevice() { return this.storage?.save(this.options.name); }

  releaseDownload() {
    this.storage?.dispose();
    this.storage = undefined;
    this.checkpoint = undefined;
  }

  stop(status: 'cancelled' | 'error', error?: I18nKey, detail?: string, notifyHost = true) {
    if (!this.active) return;
    this.active = false;
    this.releaseDownload();
    this.parts = [];
    this.batch = [];
    this.report(status, error, detail);
    if (notifyHost && !this.saving && !this.paused) this.options.send({ type: 'fileCommand', action: 'cancel', id: this.options.id });
  }

  private async fillUploadWindow() {
    const { file, id, send } = this.options;
    if (!file || !this.active || this.readingUpload) return;
    this.readingUpload = true;
    try {
      while (this.active && this.pendingEnds.length < UPLOAD_WINDOW_BLOCKS) {
        const offset = this.pendingEnds.at(-1) ?? this.offset;
        if (offset === file.size) {
          if (!this.pendingEnds.length) {
            this.uploadState = 'finishing';
            this.report('active');
            send({ type: 'fileCommand', action: 'finish', id });
          }
          return;
        }
        const end = Math.min(file.size, offset + FILE_BLOCK_BYTES);
        const bytes = await file.slice(offset, end).arrayBuffer();
        if (!this.active) return;
        if (bytes.byteLength !== end - offset) throw new Error('Short file read');
        // A local transport can acknowledge synchronously from inside send().
        this.pendingEnds.push(end);
        send({ type: 'fileCommand', action: 'block', id, offset, data: new Uint8Array(bytes) });
      }
    } catch {
      this.stop('error', 'fileReadFailed');
    } finally {
      this.readingUpload = false;
    }
  }

  handle(event: FileTransferEvent | NativeFileBlock) {
    if (!this.active || this.saving || this.paused || event.id !== this.options.id) return;
    if (event.action === 'error') {
      if (this.checkpoint && this.canSuspend && isFileBusy(event.message)) this.pause(false, 'fileResumeBusy');
      else this.stop('error', 'fileTransferFailed', event.message);
      return;
    }
    if (event.action !== 'ack' && event.action !== 'directory' && event.fileNum !== 0 &&
        !(event.action === 'done' && event.fileNum === 1)) {
      this.stop('error', 'fileInvalidResponse');
      return;
    }
    if (this.options.file) this.handleUpload(event);
    else this.handleDownload(event);
  }

  private handleUpload(event: FileTransferEvent | NativeFileBlock) {
    if (event.action === 'digest' && event.upload || event.action === 'confirm' && event.skip) {
      this.stop('error', 'fileExists');
    } else if (event.action === 'confirm' && this.uploadState === 'waiting') {
      this.uploadState = 'sending';
      void this.fillUploadWindow();
    } else if (event.action === 'ack' && this.uploadState === 'sending' &&
               this.pendingEnds.length && event.offset === this.pendingEnds[0]) {
      this.pendingEnds.shift();
      this.offset = event.offset;
      this.reportProgress();
      void this.fillUploadWindow();
    } else if (event.action === 'done' && this.uploadState === 'finishing') {
      this.active = false;
      this.report('done');
    } else {
      this.stop('error', 'fileInvalidResponse');
    }
  }

  private failWrite = (cause: unknown) => {
    this.writeError = cause;
    const quota = cause instanceof DOMException && cause.name === 'QuotaExceededError';
    this.stop('error', quota ? 'fileStorageFull' : 'fileWriteFailed');
  };

  private handleDownload(event: FileTransferEvent | NativeFileBlock) {
    if (event.action === 'directory' && !this.metadata) {
      const entry = Array.isArray(event.entries) && event.entries.length === 1 ? event.entries[0] : undefined;
      if (this.checkpoint && (entry?.kind !== 'file' || entry.size !== this.total ||
          entry.modified !== this.modified || event.path !== this.manifestPath)) {
        this.stop('error', 'fileResumeChanged');
        return;
      }
      if (entry?.kind === 'file' && (entry.name === '' || entry.name === this.options.name) &&
          Number.isSafeInteger(entry.size) && entry.size >= 0) {
        this.total = entry.size;
        this.manifestPath = event.path;
        this.modified = Number.isSafeInteger(entry.modified) && entry.modified > 0 ? entry.modified : 0;
        this.metadata = true;
        if (!this.checkpoint && canStageDownload(this.total)) {
          this.storage = new DownloadStorage(this.total, this.failWrite);
        }
        this.report('active');
        return;
      }
    } else if (event.action === 'digest' && !event.upload && this.metadata && !this.confirmed &&
               (this.offset === 0 || this.checkpoint)) {
      const verifyTime = !!this.checkpoint || (this.modified > 0 && event.modified > 0);
      if (event.size !== this.total || (verifyTime && event.modified !== this.modified)) {
        this.stop('error', 'fileResumeChanged');
        return;
      }
      // The digest's is_resume describes the sender's job, not its ability
      // to seek. A new download request starts a fresh job on the host.
      if (event.modified !== this.modified) this.modified = 0;
      this.confirmed = true;
      const offset = this.checkpoint?.offset;
      this.options.send({ type: 'fileCommand', action: 'confirm', id: event.id, skip: false, offset });
      return;
    } else if (event.action === 'block' && this.metadata && !this.eof) {
      if (this.checkpoint && !this.confirmed) {
        this.stop('error', 'fileResumeUnsupported');
        return;
      }
      let bytes = event.data instanceof Uint8Array
        ? (event.data.length <= FILE_BLOCK_BYTES ? event.data : null)
        : decodeFileBlock(event.data);
      if (bytes && this.checkpoint && !this.checkpoint.verified) {
        const remainder = this.checkpoint.consume(bytes);
        if (typeof remainder === 'string') {
          this.stop('error', remainder);
          return;
        }
        bytes = remainder;
        if (!bytes.length) return;
      }
      if (!bytes || bytes.length > this.total - this.offset) {
        // Identical head and tail samples can hide a host that restarted at zero.
        this.stop('error', bytes && this.checkpoint ? 'fileResumeUnsupported' : 'fileInvalidResponse');
        return;
      }
      this.eof = bytes.length === 0;
      if (this.eof) return;
      try {
        if (this.speedTimer === undefined) this.startSpeedSampling();
        this.batch.push(new Uint8Array(bytes));
        this.batchBytes += bytes.length;
        this.offset += bytes.length;
        // Hand filled batches to the browser's Blob store instead of retaining the whole file as JS buffers.
        if (this.batchBytes >= 2 * 1024 * 1024) this.flushBatch();
      } catch (error) {
        this.failWrite(error);
        return;
      }
      this.reportProgress();
      return;
    } else if (event.action === 'done' && this.metadata && this.offset === this.total &&
               (!this.checkpoint || this.checkpoint.verified)) {
      this.saving = true;
      let url: string;
      try {
        if (this.storage) {
          this.report('active');
          this.storage.finish(this.total, file => {
            const downloadUrl = URL.createObjectURL(file);
            this.active = false;
            this.report('done', undefined, undefined, downloadUrl);
          }, this.takeBatch());
          return;
        }
        this.flushBatch();
        url = URL.createObjectURL(new Blob(this.parts, { type: 'application/octet-stream' }));
      } catch (error) {
        this.failWrite(error);
        return;
      }
      this.parts = [];
      this.active = false;
      this.report('done', undefined, undefined, url);
      return;
    }
    this.stop('error', 'fileInvalidResponse');
  }

  private takeBatch() {
    if (!this.batch.length) return;
    const batch = new Blob(this.batch);
    this.batch = [];
    this.batchBytes = 0;
    return batch;
  }

  private flushBatch() {
    const batch = this.takeBatch();
    if (!batch) return;
    if (this.storage) this.storage.write(batch);
    else this.parts.push(batch);
  }

  // Start at the first new payload byte, excluding handshake and overlap.
  // Sample even if the host stalls so the displayed rate falls to zero.
  private startSpeedSampling() {
    const samples = [{ time: performance.now(), bytes: this.offset }];
    this.speedTimer = setInterval(() => {
      const now = performance.now();
      const first = samples[0];
      const rate = Math.round((this.offset - first.bytes) * 1000 / Math.max(1, now - first.time));
      samples.push({ time: now, bytes: this.offset });
      if (samples.length > 6) samples.shift();
      if (rate !== this.bytesPerSecond) {
        this.bytesPerSecond = rate;
        this.report('active');
      }
    }, 500);
  }

  private reportProgress() {
    const now = Date.now();
    if (now - this.lastReport < 100 && this.offset < this.total) return;
    this.lastReport = now;
    this.report('active');
  }
}
