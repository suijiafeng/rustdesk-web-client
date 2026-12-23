import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFileEvent, FILE_BLOCK_BYTES, type FileTransferCommand } from '../../shared/fileTransfer.ts';
import { FileTransferJob } from './fileTransferJob.ts';
import type { TransferProgress } from './fileTransferTypes.ts';
import type { I18nKey } from './i18n.ts';
import { remoteChild, safeFileName } from './remoteFilePaths.ts';

function download(size: number) {
  const commands: FileTransferCommand[] = [];
  const updates: { progress: TransferProgress; error?: I18nKey }[] = [];
  const job = new FileTransferJob({ id: 1, path: '/example', name: 'example', size,
    send: command => commands.push(command), update: (progress, error) => updates.push({ progress, error }) });
  job.start();
  job.handle({ type: 'fileEvent', action: 'directory', id: 1, path: '', entries: [
    { name: '', kind: 'file', size, hidden: false, modified: 0 },
  ] });
  const block = (data: string) => job.handle({ type: 'fileEvent', action: 'block', id: 1, fileNum: 0, data });
  const done = (fileNum: number) => job.handle({ type: 'fileEvent', action: 'done', id: 1, fileNum });
  return { job, block, done, commands, last: () => updates.at(-1)! };
}

test('native downloads preserve 30 MiB across Blob batches without JSON blocks', async () => {
  const size = 30 * 1024 * 1024;
  const transfer = download(size);
  const data = new Uint8Array(FILE_BLOCK_BYTES);
  for (let i = 0; i < size / data.length; i++) {
    data.fill(i);
    assert.equal(decodeFileEvent({ file_response: { block: { id: 1, data } } },
      block => transfer.job.handle(block)), null);
  }
  transfer.done(1);
  const url = transfer.last().progress.downloadUrl!;
  try {
    const result = new Uint8Array(await (await fetch(url)).arrayBuffer());
    assert.equal(result.length, size);
    for (let i = 0; i < size / data.length; i++) assert.equal(result[i * data.length], i);
  } finally {
    URL.revokeObjectURL(url);
  }
});

test('downloads reject malformed blocks and invalid completion file numbers', () => {
  for (const data of ['YQ%%', 'YQ', 'YR==', '!!!!']) {
    const transfer = download(1);
    transfer.block(data);
    assert.equal(transfer.last().error, 'fileInvalidResponse', data);
    assert.equal(transfer.commands.at(-1)?.action, 'cancel');
  }
  for (const fileNum of [-1, 2, 999]) {
    const transfer = download(1);
    transfer.block('YQ==');
    transfer.done(fileNum);
    assert.equal(transfer.last().error, 'fileInvalidResponse');
    assert.equal(transfer.last().progress.downloadUrl, undefined);
  }
});

test('unavailable Blob storage stops a running download and cancels the host job', t => {
  const NativeBlob = globalThis.Blob;
  class UnavailableBlob extends NativeBlob {
    constructor() { super(); throw new DOMException('Storage unavailable', 'QuotaExceededError'); }
  }
  t.after(() => { globalThis.Blob = NativeBlob; });
  globalThis.Blob = UnavailableBlob;
  const total = 2 * 1024 * 1024;
  const transfer = download(total);
  const data = Buffer.alloc(FILE_BLOCK_BYTES).toString('base64');
  for (let offset = 0; offset < total; offset += FILE_BLOCK_BYTES) transfer.block(data);
  assert.equal(transfer.last().error, 'fileStorageFull');
  assert.equal(transfer.commands.at(-1)?.action, 'cancel');
});

test('a failed download URL reports a local write error after host completion', t => {
  t.mock.method(URL, 'createObjectURL', () => { throw new Error('Storage unavailable'); });
  const transfer = download(1);
  transfer.block('YQ==');
  transfer.done(0);
  assert.equal(transfer.last().error, 'fileWriteFailed');
  assert.equal(transfer.last().progress.downloadUrl, undefined);
  assert.deepEqual(transfer.commands.map(command => command.action), ['download']);
});

test('file names distinguish POSIX backslashes from Windows separators and device names', () => {
  assert.equal(remoteChild('/home', 'a\\b.txt', false), '/home/a\\b.txt');
  assert.equal(remoteChild('C:\\', 'a\\b.txt', true), null);
  for (const name of ['COM¹.txt', 'lpt³.log', 'LPT²', 'CON .txt', 'CONIN$', 'conout$']) {
    assert.equal(safeFileName(name, true), false, name);
    assert.equal(safeFileName(name, false), true, name);
  }
  assert.equal(safeFileName('COM10.txt', true), true);
  assert.equal(safeFileName('café.aux', true), true);
});

test('an upload cancelled during a local read never sends the pending block', async () => {
  let finishRead!: (data: ArrayBuffer) => void;
  const file = new File(['a'], 'draft.txt');
  const slice = file.slice();
  slice.arrayBuffer = () => new Promise(resolve => { finishRead = resolve; });
  file.slice = () => slice;
  const commands: FileTransferCommand[] = [];
  const job = new FileTransferJob({ id: 3, path: '/draft.txt', name: file.name, size: file.size, file,
    send: command => commands.push(command), update() {} });
  job.start();
  job.handle({ type: 'fileEvent', action: 'confirm', id: 3, fileNum: 0, skip: false });
  job.stop('cancelled');
  finishRead(new ArrayBuffer(1));
  await Promise.resolve();
  assert.deepEqual(commands.map(command => command.action), ['upload', 'cancel']);
});

function beginUpload() {
  const bytes = Uint8Array.from({ length: FILE_BLOCK_BYTES * 5 + 7 }, (_, i) => i % 251);
  const file = new File([bytes], 'window.bin');
  const commands: FileTransferCommand[] = [];
  const updates: TransferProgress[] = [];
  const job = new FileTransferJob({ id: 1, file, path: '/window.bin', name: file.name, size: file.size,
    send: command => commands.push(command), update: progress => updates.push(progress) });
  job.start();
  job.handle({ type: 'fileEvent', action: 'confirm', fileNum: 0, id: 1, skip: false });
  return {
    bytes, commands, updates, job,
    blocks: () => commands.filter(command => command.action === 'block'),
    ack: (offset: number) => job.handle({ type: 'fileEvent', action: 'ack', id: 1, offset }),
  };
}

test('upload keeps four ordered blocks in flight and waits for the final short block acknowledgement', async () => {
  const f = beginUpload();
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  await flush();
  assert.equal(f.blocks().length, 4);
  assert.equal(f.updates.at(-1)?.done, 0);
  f.ack(FILE_BLOCK_BYTES);
  await flush();
  assert.equal(f.blocks().length, 5);
  for (let n = 2; n <= 5; n++) f.ack(n * FILE_BLOCK_BYTES);
  await flush();
  assert.equal(f.commands.at(-1)?.action, 'block');
  assert.equal(f.blocks().length, 6);
  for (const [i, block] of f.blocks().entries()) {
    assert.equal(block.offset, i * FILE_BLOCK_BYTES);
    assert.deepEqual(block.data, f.bytes.subarray(block.offset, block.offset + FILE_BLOCK_BYTES));
  }
  f.ack(f.bytes.length);
  assert.equal(f.commands.at(-1)?.action, 'finish');
  assert.equal(f.updates.at(-1)?.status, 'active');
  f.job.handle({ type: 'fileEvent', action: 'done', id: 1, fileNum: 1 });
  assert.equal(f.updates.at(-1)?.status, 'done');
});

test('out-of-order acknowledgements cancel an upload and late acknowledgements cannot restart it', async () => {
  const f = beginUpload();
  await new Promise<void>(resolve => setImmediate(resolve));
  f.ack(2 * FILE_BLOCK_BYTES);
  f.ack(FILE_BLOCK_BYTES);
  assert.equal(f.commands.at(-1)?.action, 'cancel');
  assert.equal(f.updates.at(-1)?.status, 'error');
  assert.equal(f.blocks().length, 4);
});
