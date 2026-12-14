import { canStageDownload, DownloadStorage } from './downloadStorage';
import { Buffer } from 'buffer';
import { FILE_BLOCK_BYTES, decodeFileBlock, type NativeFileBlock, type FileTransferCommand, type FileTransferEvent } from '../../shared/fileTransfer';
import type { TransferProgress } from './fileTransferTypes';
import type { I18nKey } from './i18n';

type JobOptions = {
  id: number;
  path: string;
  name: string;
  size: number;
  file?: File;
  send: (command: FileTransferCommand) => void;
  update: (progress: TransferProgress, error?: I18nKey, detail?: string, cause?: unknown) => void;
};

// RustDesk uses one entry per job here. A host "done", not the last data block, commits the transfer.
export class FileTransferJob {
  private active = true;
  private offset = 0;
  private uploadState: 'waiting' | 'sending' | 'finishing' = 'waiting';
  private pendingEnd = 0;
  private metadata = false;
  private confirmed = false;
  private eof = false;
  private storage?: DownloadStorage;
  private saving = false;
  private writeError?: unknown;
  private parts: Blob[] = [];
  private batch: Uint8Array<ArrayBuffer>[] = [];
  private batchBytes = 0;
  private total: number;
  private lastReport = 0;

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

  private report(status: TransferProgress['status'], error?: I18nKey, detail?: string, downloadUrl?: string) {
    this.options.update({
      direction: this.options.file ? 'upload' : 'download', name: this.options.name,
      done: this.offset, total: this.total, status, downloadUrl, finalizing: this.awaitingWriteConfirmation,
      saving: this.savingDownload,
    }, error, detail, this.writeError);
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

  get downloadBackpressure() { return this.storage?.backpressure; }

  saveToDevice() { return this.storage?.save(this.options.name); }

  releaseDownload() {
    this.storage?.dispose();
    this.storage = undefined;
  }

  stop(status: 'cancelled' | 'error', error?: I18nKey, detail?: string, notifyHost = true) {
    if (!this.active) return;
    this.active = false;
    this.releaseDownload();
    this.parts = [];
    this.batch = [];
    this.report(status, error, detail);
    if (notifyHost && !this.saving) this.options.send({ type: 'fileCommand', action: 'cancel', id: this.options.id });
  }

  private async nextUploadBlock() {
    const { file, id, send } = this.options;
    if (!file || !this.active) return;
    if (this.offset === file.size) {
      this.uploadState = 'finishing';
      this.report('active');
      send({ type: 'fileCommand', action: 'finish', id });
      return;
    }
    this.uploadState = 'sending';
    try {
      const end = Math.min(file.size, this.offset + FILE_BLOCK_BYTES);
      const bytes = await file.slice(this.offset, end).arrayBuffer();
      if (!this.active) return;
      if (bytes.byteLength !== end - this.offset) throw new Error('Short file read');
      this.pendingEnd = end;
      send({ type: 'fileCommand', action: 'block', id, offset: this.offset, data: Buffer.from(bytes).toString('base64') });
    } catch {
      this.stop('error', 'fileReadFailed');
    }
  }

  handle(event: FileTransferEvent | NativeFileBlock) {
    if (!this.active || this.saving || event.id !== this.options.id) return;
    if (event.action === 'error') {
      this.stop('error', 'fileTransferFailed', event.message);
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
      void this.nextUploadBlock();
    } else if (event.action === 'ack' && this.uploadState === 'sending' &&
               event.offset === this.pendingEnd && this.pendingEnd > this.offset) {
      this.offset = this.pendingEnd;
      this.reportProgress();
      void this.nextUploadBlock();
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
      if (entry?.kind === 'file' && (entry.name === '' || entry.name === this.options.name) &&
          Number.isSafeInteger(entry.size) && entry.size >= 0) {
        this.total = entry.size;
        this.metadata = true;
        if (canStageDownload(this.total)) {
          this.storage = new DownloadStorage(this.total, this.failWrite);
        }
        this.report('active');
        return;
      }
    } else if (event.action === 'digest' && !event.upload && this.metadata && !this.confirmed &&
               this.offset === 0 && event.size === this.total) {
      this.confirmed = true;
      this.options.send({ type: 'fileCommand', action: 'confirm', id: event.id, skip: false });
      return;
    } else if (event.action === 'block' && this.metadata && !this.eof) {
      const bytes = event.data instanceof Uint8Array
        ? (event.data.length <= FILE_BLOCK_BYTES ? event.data : null)
        : decodeFileBlock(event.data);
      if (bytes && bytes.length <= this.total - this.offset) {
        this.eof = bytes.length === 0;
        if (bytes.length) {
          try {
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
        }
        return;
      }
    } else if (event.action === 'done' && this.metadata && this.offset === this.total) {
      this.saving = true;
      let url: string;
      try {
        this.flushBatch();
        if (this.storage) {
          this.report('active');
          this.storage.finish(this.total, file => {
            const downloadUrl = URL.createObjectURL(file);
            this.active = false;
            this.report('done', undefined, undefined, downloadUrl);
          });
          return;
        }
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

  private flushBatch() {
    if (this.batch.length) {
      const batch = new Blob(this.batch);
      if (this.storage) this.storage.write(batch);
      else this.parts.push(batch);
    }
    this.batch = [];
    this.batchBytes = 0;
  }

  private reportProgress() {
    const now = Date.now();
    if (now - this.lastReport < 100 && this.offset < this.total) return;
    this.lastReport = now;
    this.report('active');
  }
}
