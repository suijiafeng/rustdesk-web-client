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
  URL.revokeObjectURL(url);
  first.job.releaseDownload();
  await wait(async () => (await names()).length === 0);
}

run().then(() => Object.assign(window, { storageResult: { status: 'passed' } }))
  .catch(error => Object.assign(window, { storageResult: { status: 'failed', error: String(error) } }));
