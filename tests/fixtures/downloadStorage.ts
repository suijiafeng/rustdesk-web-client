import { FileTransferSession, initialFileView, type OpenFileConnection } from '../../src/lib/fileTransferSession';
import { FileTransferJob } from '../../src/lib/fileTransferJob';
import { DownloadStorage } from '../../src/lib/downloadStorage';
import { DownloadCheckpoint } from '../../src/lib/downloadCheckpoint';
import { readLog } from '../../src/lib/errorLog';
import { FILE_BLOCK_BYTES } from '../../shared/fileTransfer';
import type { TransferProgress } from '../../src/lib/fileTransferTypes';

async function run() {
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle('rustdesk-downloads', { create: true });
  const stale = crypto.randomUUID();
  await directory.getFileHandle(stale, { create: true });
  await directory.getFileHandle(stale + '.1', { create: true });
  const size = 64 * 1024 * 1024 + 17;
  const wait = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 250; i++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Storage condition timed out');
  };
  const names = async () => {
    const result = [];
    for await (const name of directory.keys()) result.push(name);
    return result;
  };
  const staged = new DownloadStorage(size, error => { throw error; });
  staged.write(new Blob(['abc']));
  staged.write(new Blob(['def']));
  const partial = await new Promise<Blob>(resolve => staged.suspend(6, resolve));
  if (await partial.slice(2, 5).text() !== 'cde') throw new Error('Incorrect checkpoint');
  staged.write(new Blob(['gh']));
  await new Promise<Blob>(resolve => staged.suspend(8, resolve));
  const retry = await new Promise<Blob>(resolve => staged.suspend(8, resolve));
  const checkpoint = await DownloadCheckpoint.read(retry, 8);
  const remainder = checkpoint.consume(new TextEncoder().encode('efghi'));
  if (typeof remainder === 'string' || new TextDecoder().decode(remainder) !== 'i') {
    throw new Error('Could not verify overlap across segments');
  }
  // A cleanup pass for another job must leave every paused segment intact.
  const concurrent = new DownloadStorage(size, error => { throw error; });
  await new Promise<Blob>(resolve => concurrent.finish(1, resolve, new Blob(['z'])));
  concurrent.dispose();
  await wait(async () => (await names()).length === 2);
  const resumed = await new Promise<Blob>(resolve => staged.finish(9, resolve, new Blob([new Uint8Array(remainder)])));
  const segments = (await names()).sort();
  if (segments.length !== 3 || segments[1] !== segments[0] + '.1' || segments[2] !== segments[0] + '.2' ||
      await resumed.text() !== 'abcdefghi' || await partial.text() !== 'abcdef') throw new Error('Incorrect segmented file');
  staged.dispose();
  await wait(async () => (await names()).length === 0);

  const create = FileSystemFileHandle.prototype.createWritable;
  let resumeError: unknown;
  const interrupted = new DownloadStorage(size, error => { resumeError = error; });
  await new Promise<Blob>(resolve => interrupted.suspend(3, resolve, new Blob(['abc'])));
  try {
    FileSystemFileHandle.prototype.createWritable = async () => {
      throw new DOMException('No space for a second segment', 'QuotaExceededError');
    };
    let published = false;
    interrupted.finish(4, () => { published = true; }, new Blob(['d']));
    await wait(() => !!resumeError || published);
    if (published || !(resumeError instanceof DOMException) || resumeError.name !== 'QuotaExceededError') {
      throw new Error('Failed to reject incomplete segments');
    }
  } finally {
    FileSystemFileHandle.prototype.createWritable = create;
    interrupted.dispose();
  }
  await wait(async () => (await names()).length === 0);

  function start() {
    let transfer: TransferProgress;
    const job = new FileTransferJob({ id: 1, name: 'test.bin', size, path: '/test.bin',
      send() {}, update(progress) { transfer = progress; } });
    job.start();
    job.handle({ type: 'fileEvent', action: 'directory', id: 1, path: '', entries: [
      { name: '', kind: 'file', size, hidden: false, modified: 0 },
    ] });
    const block = (data: Uint8Array) => job.handle({ type: 'fileEvent', action: 'block', id: 1, fileNum: 0, data });
    return { job, block, view: () => transfer };
  }
  const first = start();
  for (let offset = 0; offset < size; offset += FILE_BLOCK_BYTES) {
    first.block(new Uint8Array(Math.min(FILE_BLOCK_BYTES, size - offset)).fill(offset / FILE_BLOCK_BYTES % 251));
    if (first.job.downloadBackpressure) await first.job.downloadBackpressure;
    if (first.view().status !== 'active') throw new Error('Download ended before host confirmation');
  }
  first.job.handle({ type: 'fileEvent', action: 'done', id: 1, fileNum: 1 });
  await wait(() => first.view().status !== 'active');
  const url = first.view().downloadUrl;
  if (!url) throw new Error('Missing completed file');
  const files = await names();
  if (files.length !== 1 || files.includes(stale)) throw new Error('Unexpected staging files');
  const second = start();
  for (let i = 0; i < 64; i++) second.block(new Uint8Array(FILE_BLOCK_BYTES));
  await second.job.downloadBackpressure;
  second.job.stop('cancelled');
  await wait(async () => (await names()).length === 1);
  const file = await (await directory.getFileHandle(files[0])).getFile();
  if (file.size !== size) throw new Error('Wrong size');
  for (let offset = 0; offset < size; offset += FILE_BLOCK_BYTES) {
    const bytes = new Uint8Array(await file.slice(offset, offset + FILE_BLOCK_BYTES).arrayBuffer());
    if (!bytes.every(byte => byte === offset / FILE_BLOCK_BYTES % 251)) throw new Error('Corrupt file');
  }
  try {
    FileSystemFileHandle.prototype.createWritable = async () => {
      throw new DOMException('No space', 'QuotaExceededError');
    };
    const full = start();
    await wait(() => full.view().status === 'error');
    if (full.view().downloadUrl) throw new Error('Published a failed download');
    await wait(async () => (await names()).length === 1);
  } finally {
    FileSystemFileHandle.prototype.createWritable = create;
  }
  const target = await root.getFileHandle('saved.bin', { create: true });
  const picker = window as Window & { showSaveFilePicker?: () => Promise<FileSystemFileHandle> };
  const original = picker.showSaveFilePicker;
  picker.showSaveFilePicker = async () => { throw new DOMException('Cancelled', 'AbortError'); };
  try {
    await first.job.saveToDevice();
    throw new Error('Expected picker cancellation');
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'AbortError')) throw error;
  }
  picker.showSaveFilePicker = async () => target;
  const saving = first.job.saveToDevice();
  if (!saving) throw new Error('Missing direct copy');
  URL.revokeObjectURL(url);
  first.job.releaseDownload();
  await saving;
  picker.showSaveFilePicker = original;
  const saved = await target.getFile();
  if (saved.size !== size || new Uint8Array(await saved.slice(-1).arrayBuffer())[0] !== 512 % 251) {
    throw new Error('Closing the panel interrupted the copy');
  }
  await root.removeEntry('saved.bin');
  await wait(async () => (await names()).length === 0);

  // Delay the writer while a gateway window is waiting on the 16 MiB queue.
  // A paused stream must return the ACK before the last partial batch drains.
  for (const action of ['pause', 'cancel', 'close-during-suspend']) {
    let releaseWrite!: () => void;
    let releaseClose!: () => void;
    let closing = false;
    const writing = new Promise<void>(resolve => { releaseWrite = resolve; });
    const finishing = new Promise<void>(resolve => { releaseClose = resolve; });
    const close = FileSystemWritableFileStream.prototype.close;
    FileSystemFileHandle.prototype.createWritable = async function (options) {
      await writing;
      return create.call(this, options);
    };
    FileSystemWritableFileStream.prototype.close = async function () {
      closing = true;
      await finishing;
      return close.call(this);
    };
    const acks: number[] = [];
    const socket = {
      readyState: WebSocket.OPEN, close() {},
      send(text: string) {
        const message = JSON.parse(text);
        if (message.type === 'fileWindowAck') acks.push(message.seq);
      },
      onmessage: null as ((e: MessageEvent) => void) | null,
      onfileblock: undefined as import('../../shared/fileTransfer').FileBlockHandler | undefined,
    };
    const emit = (message: object) => socket.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) }));
    let view = initialFileView;
    const session = new FileTransferSession('en', next => { view = next; });
    try {
      session.start(() => ({ socket, request: { type: 'connect', fileTransfer: true, fileFlowControl: true } } as unknown as ReturnType<OpenFileConnection>));
      emit({ type: 'peer', fileTransferSession: true, platform: 'Linux', version: '1.5.5' });
      emit({ type: 'status', state: 'live' });
      const entries = [{ kind: 'file', size, name: 'full.bin', hidden: false, modified: 123 }];
      const dir = { type: 'fileEvent', action: 'directory', path: '/tmp', entries };
      emit({ ...dir, id: 0 });
      session.download(view.entries[0]);
      emit({ ...dir, id: 1 });
      emit({ type: 'fileEvent', action: 'digest', id: 1, fileNum: 0, upload: false, modified: 123, size });
      const data = new Uint8Array(FILE_BLOCK_BYTES).fill(77);
      for (let i = 0; i < 129; i++) socket.onfileblock!({ type: 'fileEvent', action: 'block', id: 1, fileNum: 0, data });
      emit({ type: 'fileWindow', seq: 10 });
      await Promise.resolve();
      if (acks.length) throw new Error('Ignored active backpressure');
      if (action === 'cancel') session.cancel();
      else session.pauseDownload();
      await wait(() => acks.includes(10));
      emit({ type: 'fileWindow', seq: 11 });
      await wait(() => acks.includes(11));
      releaseWrite();
      if (action !== 'cancel') {
        await wait(() => closing);
        if (action === 'close-during-suspend') session.dispose();
        releaseClose();
        if (action === 'pause') {
          await wait(() => !view.transfer?.saving);
          const stagedFile = await (await directory.getFileHandle((await names())[0])).getFile();
          if (view.transfer?.status !== 'paused' || stagedFile.size !== 129 * FILE_BLOCK_BYTES ||
              new Uint8Array(await stagedFile.slice(-1).arrayBuffer())[0] !== 77) throw new Error('Lost final batch');
          session.cancel();
        }
      }
      await wait(async () => (await names()).length === 0);
      if (view.transfer?.status !== 'cancelled' || view.autoResuming) throw new Error('Cancelled transfer was revived');
    } finally {
      releaseWrite();
      releaseClose();
      session.dispose();
      FileSystemFileHandle.prototype.createWritable = create;
      FileSystemWritableFileStream.prototype.close = close;
    }
  }

  // Drive the real session through host completion, then disconnect before the
  // asynchronous local close finishes. A storage permission denial can fall
  // back before the first write, a quota error above must not.
  for (const denied of [false, true]) {
    if (denied) FileSystemFileHandle.prototype.createWritable = async () => {
      throw new DOMException('Disabled', 'NotAllowedError');
    };
    let view = initialFileView;
    let seek: number | undefined;
    let connections = 0;
    const socket = {
      readyState: WebSocket.OPEN, close() {},
      send(text: string) {
        const command = JSON.parse(text);
        if (command.action === 'confirm') seek = command.offset;
      },
      onmessage: null as ((e: MessageEvent) => void) | null,
      onfileblock: undefined as import('../../shared/fileTransfer').FileBlockHandler | undefined,
    };
    const emit = (message: object) => socket.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) }));
    const session = new FileTransferSession('en', next => { view = next; });
    try {
      session.start(() => ({ socket, request: { type: 'connect', fileTransfer: true, clientSeq: ++connections } } as unknown as ReturnType<OpenFileConnection>));
      const entries = [{ kind: 'file', size, name: 'item.bin', hidden: false, modified: 123 }];
      const dir = { type: 'fileEvent', action: 'directory', path: '/tmp', entries };
      const begin = (id: number) => {
        emit({ type: 'peer', fileTransferSession: true, platform: 'Linux', version: '1.5.5' });
        emit({ type: 'status', state: 'live' });
        emit({ ...dir, id: 0 });
        if (id === 1) session.download(view.entries[0]);
        emit({ ...dir, id });
        emit({ type: 'fileEvent', action: 'digest', id, fileNum: 0, upload: false, modified: 123, size });
      };
      const block = (id: number, length: number, value: number) => socket.onfileblock!({
        type: 'fileEvent', action: 'block', id, fileNum: 0, data: new Uint8Array(length).fill(value),
      });
      begin(1);
      const cutoff = 67 * FILE_BLOCK_BYTES;
      for (let i = 0; i < 67; i++) await block(1, FILE_BLOCK_BYTES, i);
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      emit({ type: 'status', state: 'closed' });
      await wait(() => view.retryIn === 'offline');
      if (view.transfer?.done !== cutoff || view.transfer.saving) throw new Error('Incorrect committed size');
      if (!denied) {
        const partialFile = await (await directory.getFileHandle((await names())[0])).getFile();
        if (partialFile.size !== cutoff) throw new Error('Uncommitted OPFS checkpoint');
      }
      Reflect.deleteProperty(navigator, 'onLine');
      // Online events during an already-online countdown can expedite the
      // next attempt, but must not reset its backoff.
      const expectRetry = (expected: number | 'offline') => {
        if (view.retryIn !== expected) throw new Error(`Expected retry delay ${expected}, got ${view.retryIn}`);
      };
      for (const seconds of [4, 8, 12, 16]) {
        window.dispatchEvent(new Event('online'));
        if (view.phase !== 'connecting') throw new Error('Missed online retry');
        emit({ type: 'status', state: 'closed' });
        expectRetry(seconds);
      }
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      window.dispatchEvent(new Event('offline'));
      expectRetry('offline');
      Reflect.deleteProperty(navigator, 'onLine');
      window.dispatchEvent(new Event('online'));
      await wait(() => view.phase === 'connecting');
      emit({ type: 'status', state: 'closed' });
      expectRetry(4);
      const beforeForeground = connections;
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
      if (connections !== beforeForeground + 1) throw new Error('Foreground retry missed or duplicated');
      begin(2);
      if (seek !== cutoff - 65536) throw new Error('Did not request the overlap');
      const combined = new Uint8Array(FILE_BLOCK_BYTES).fill(66).fill(99, 65536);
      await socket.onfileblock!({ type: 'fileEvent', action: 'block', id: 2, fileNum: 0, data: combined });
      if (view.transfer?.done !== cutoff + 65536) throw new Error('Lost remainder of resume block');
      for (let offset = cutoff + 65536; offset < size; offset += FILE_BLOCK_BYTES) {
        await block(2, Math.min(FILE_BLOCK_BYTES, size - offset), 99);
      }
      emit({ type: 'fileEvent', action: 'done', id: 2, fileNum: 1 });
      if (!view.transfer?.saving) throw new Error('Missing local write state');
      emit({ type: 'status', state: 'closed' });
      await wait(() => view.transfer?.status === 'done');
      if (view.phase !== 'disconnected' || !view.transfer.downloadUrl || view.error) throw new Error('Lost local result');
      if (!denied) {
        const parts = (await names()).sort();
        if (parts.length !== 2 || (await (await directory.getFileHandle(parts[0])).getFile()).size !== cutoff ||
            (await (await directory.getFileHandle(parts[1])).getFile()).size !== size - cutoff) {
          throw new Error('Resume rewrote the committed segment');
        }
        const output = await root.getFileHandle('resumed.bin', { create: true });
        picker.showSaveFilePicker = async () => output;
        if (!session.saveToDevice(view.transfer.downloadUrl)) throw new Error('Missing resumed file stream');
        await wait(() => !!view.transfer?.saved);
        const result = await output.getFile();
        const boundary = new Uint8Array(await result.slice(cutoff - 1, cutoff + 1).arrayBuffer());
        if (result.size !== size || boundary[0] !== 66 || boundary[1] !== 99) throw new Error('Corrupt resume boundary');
        await root.removeEntry('resumed.bin');
      }
    } finally {
      picker.showSaveFilePicker = original;
      Reflect.deleteProperty(document, 'visibilityState');
      Reflect.deleteProperty(navigator, 'onLine');
      session.dispose();
      FileSystemFileHandle.prototype.createWritable = create;
    }
    await wait(async () => (await names()).length === 0);
  }
  const { entries } = await readLog();
  const interruptions = entries.filter(item => item.event === 'fileDownloadInterrupted');
  if (interruptions.length !== 2 || interruptions.some(item => item.level !== 'warning') ||
      entries.some(item => item.event === 'fileTransferFailed')) throw new Error('Unexpected retry diagnostics');
}

run().then(() => Object.assign(window, { storageResult: { status: 'passed' } }))
  .catch(error => Object.assign(window, { storageResult: { status: 'failed', error: String(error) } }));
