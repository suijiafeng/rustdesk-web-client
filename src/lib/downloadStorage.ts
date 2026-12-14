import { recordIssue } from './errorLog';

const DISK_THRESHOLD = 64 * 1024 * 1024;
const BACKPRESSURE_BYTES = 8 * 1024 * 1024;
const MAX_FALLBACK_BYTES = 128 * 1024 * 1024;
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
  private fallback?: Blob[];
  private completed?: File;
  private copy?: Promise<void>;
  private pickerFailed = false;
  private browserDownload = false;
  private pending = 0;
  private disposed = false;
  private tail: Promise<void>;

  constructor(size: number, private failed: (error: unknown) => void) {
    const released = new Promise<void>(resolve => { this.release = resolve; });
    this.tail = new Promise<void>((resolve, reject) => {
      void navigator.locks.request(DIRECTORY + this.name, async () => {
        await this.open();
        resolve();
        await released;
      }).catch(reject);
    }).catch(error => {
      if (this.disposed) return;
      // Only fall back before the first write. A quota failure must never trigger
      // a second attempt to retain the whole file in browser storage.
      if (size <= MAX_FALLBACK_BYTES && error instanceof DOMException &&
          ['SecurityError', 'NotAllowedError', 'NotSupportedError'].includes(error.name)) {
        this.fallback = [];
        void recordIssue('fileWriteFailed', error, 'warning');
      } else failed(error);
    });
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
      try {
        if (this.disposed) return;
        if (this.fallback) this.fallback.push(batch);
        else await this.writer!.write(batch);
      } finally {
        this.pending -= batch.size;
      }
    }).catch(this.failed);
  }

  get backpressure() {
    return this.pending >= BACKPRESSURE_BYTES ? this.tail : undefined;
  }

  finish(size: number, ready: (file: Blob) => void) {
    this.tail = this.tail.then(async () => {
      if (this.disposed) return;
      if (this.fallback) {
        const blob = new Blob(this.fallback, { type: 'application/octet-stream' });
        this.fallback = [];
        if (blob.size !== size) throw new Error('Incomplete local file');
        ready(blob);
        return;
      }
      await this.writer!.close();
      this.writer = undefined;
      if (this.disposed) return;
      const file = await this.handle!.getFile();
      if (file.size !== size) throw new Error('Incomplete local file');
      if (!this.disposed) {
        this.completed = file;
        ready(file);
      }
    }).catch(this.failed);
  }

  // Start the picker in the click handler. Keep the source alive across panel
  // teardown until pipeTo closes (or aborts) the destination.
  save(name: string): Promise<void> | undefined {
    if (!this.completed || this.browserDownload) return;
    if (this.copy) return this.copy;
    const picker = (window as Window & {
      showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
    }).showSaveFilePicker;
    if (this.pickerFailed || !picker || window.top !== window) {
      this.browserDownload = true;
      return;
    }
    const file = this.completed;
    this.copy = (async () => {
      const target = await picker.call(window, { suggestedName: name });
      const source = file.stream();
      const destination = await target.createWritable();
      await source.pipeTo(destination);
    })().catch(error => {
      if (!(error instanceof DOMException && error.name === 'AbortError')) this.pickerFailed = true;
      throw error;
    }).finally(() => { this.copy = undefined; });
    return this.copy;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    // Anchor downloads do not report completion. After a click, retain the
    // source under its Web Lock until page teardown for next-visit cleanup.
    if (this.completed && this.browserDownload) return;
    void this.tail.then(async () => {
      await this.copy?.catch(() => {});
      try {
        await this.writer?.abort();
      } finally {
        if (this.handle) await this.directory!.removeEntry(this.name);
      }
    }).catch(error => recordIssue('fileWriteFailed', error, 'warning')).finally(this.release);
  }
}
