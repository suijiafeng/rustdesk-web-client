import { recordIssue } from './errorLog';

const DISK_THRESHOLD = 64 * 1024 * 1024;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const DIRECTORY = 'rustdesk-downloads';

export function canStageDownload(size: number) {
  return size >= DISK_THRESHOLD && typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function' &&
    typeof navigator.locks?.request === 'function' && typeof crypto.randomUUID === 'function' &&
    typeof FileSystemFileHandle !== 'undefined' &&
    typeof FileSystemFileHandle.prototype.createWritable === 'function';
}

// A closed tab releases its Web Lock even if it never ran dispose().
async function removeAbandoned(directory: FileSystemDirectoryHandle) {
  for await (const name of directory.keys()) {
    if (!/^[a-f0-9-]{36}$/.test(name)) continue;
    await navigator.locks.request(DIRECTORY + name, { ifAvailable: true }, async lock => {
      if (lock) await directory.removeEntry(name);
    });
  }
}

// The host can push blocks faster than the local disk. Bound outstanding writes
// independently of the transport queue and serialize them in wire order.
export class DownloadStorage {
  private readonly name = crypto.randomUUID();
  private directory?: FileSystemDirectoryHandle;
  private handle?: FileSystemFileHandle;
  private writer?: FileSystemWritableFileStream;
  private release!: () => void;
  private pending = 0;
  private disposed = false;
  private tail: Promise<void>;

  constructor(private failed: (error: unknown) => void) {
    const released = new Promise<void>(resolve => { this.release = resolve; });
    this.tail = new Promise<void>((resolve, reject) => {
      void navigator.locks.request(DIRECTORY + this.name, async () => {
        await this.open();
        resolve();
        await released;
      }).catch(reject);
    }).catch(failed);
  }

  private async open() {
    const root = await navigator.storage.getDirectory();
    if (this.disposed) return;
    this.directory = await root.getDirectoryHandle(DIRECTORY, { create: true });
    if (this.disposed) return;
    void removeAbandoned(this.directory).catch(error => recordIssue('fileWriteFailed', error, 'warning'));
    this.handle = await this.directory.getFileHandle(this.name, { create: true });
    if (!this.disposed) this.writer = await this.handle.createWritable();
  }

  write(batch: Blob) {
    if (this.pending + batch.size > MAX_PENDING_BYTES) throw new Error('Download write queue is full');
    this.pending += batch.size;
    this.tail = this.tail.then(async () => {
      if (!this.disposed) await this.writer!.write(batch);
      this.pending -= batch.size;
    }).catch(this.failed);
  }

  get backpressure() {
    return this.pending >= MAX_PENDING_BYTES / 2 ? this.tail : undefined;
  }

  finish(size: number, ready: (file: File) => void) {
    this.tail = this.tail.then(async () => {
      if (this.disposed) return;
      await this.writer!.close();
      this.writer = undefined;
      if (this.disposed) return;
      const file = await this.handle!.getFile();
      if (file.size !== size) throw new Error('Incomplete local file');
      if (!this.disposed) ready(file);
    }).catch(this.failed);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    void this.tail.then(async () => {
      try {
        await this.writer?.abort();
      } finally {
        if (this.handle) await this.directory!.removeEntry(this.name);
      }
    }).catch(error => recordIssue('fileWriteFailed', error, 'warning')).finally(this.release);
  }
}
