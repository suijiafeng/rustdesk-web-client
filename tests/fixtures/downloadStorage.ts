import { FileTransferSession, initialFileView, type OpenFileConnection } from '../../src/lib/fileTransferSession';
import { FileTransferJob } from '../../src/lib/fileTransferJob';
import { FILE_BLOCK_BYTES } from '../../shared/fileTransfer';
import type { TransferProgress } from '../../src/lib/fileTransferTypes';

async function run() {
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle('rustdesk-downloads', { create: true });
  const stale = crypto.randomUUID();
  await directory.getFileHandle(stale, { create: true });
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
  const create = FileSystemFileHandle.prototype.createWritable;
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

  // Drive the real session through host completion, then disconnect before the
  // asynchronous local close finishes. A storage permission denial can fall
  // back before the first write, a quota error above must not.
  for (const denied of [false, true]) {
    if (denied) FileSystemFileHandle.prototype.createWritable = async () => {
      throw new DOMException('Disabled', 'NotAllowedError');
    };
    let view = initialFileView;
    const socket = {
      readyState: WebSocket.OPEN, send() {}, close() {},
      onmessage: null as ((e: MessageEvent) => void) | null,
      onfileblock: undefined as import('../../shared/fileTransfer').FileBlockHandler | undefined,
    };
    const emit = (message: object) => socket.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) }));
    const session = new FileTransferSession('en', next => { view = next; });
    try {
      session.start(() => ({ socket, request: { type: 'connect', fileTransfer: true } } as unknown as ReturnType<OpenFileConnection>));
      emit({ type: 'peer', fileTransferSession: true, platform: 'Linux', version: '1.5.5' });
      emit({ type: 'status', state: 'live' });
      const entries = [{ kind: 'file', size, name: 'item.bin', hidden: false, modified: 0 }];
      const dir = { type: 'fileEvent', action: 'directory', path: '/tmp', entries };
      emit({ ...dir, id: 0 });
      session.download(view.entries[0]);
      emit({ ...dir, id: 1 });
      for (let offset = 0; offset < size; offset += FILE_BLOCK_BYTES) {
        await socket.onfileblock!({ type: 'fileEvent', action: 'block', id: 1, fileNum: 0,
          data: new Uint8Array(Math.min(size - offset, FILE_BLOCK_BYTES)) });
      }
      emit({ type: 'fileEvent', action: 'done', id: 1, fileNum: 1 });
      if (!view.transfer?.saving) throw new Error('Missing local write state');
      emit({ type: 'status', state: 'closed' });
      await wait(() => view.transfer?.status === 'done');
      if (view.phase !== 'disconnected' || !view.transfer.downloadUrl || view.error) throw new Error('Lost local result');
    } finally {
      session.dispose();
      FileSystemFileHandle.prototype.createWritable = create;
    }
    await wait(async () => (await names()).length === 0);
  }
}

run().then(() => Object.assign(window, { storageResult: { status: 'passed' } }))
  .catch(error => Object.assign(window, { storageResult: { status: 'failed', error: String(error) } }));
