import assert from 'node:assert/strict';
import test from 'node:test';
import type { FileTransferCommand, RemoteFileEntry } from '../../shared/fileTransfer.ts';
import { FILE_APPROVAL_WAIT_MS } from '../../shared/fileApproval.ts';
import type { ClientMessage, ServerMessage } from './protocol.ts';
import { FileTransferSession, initialFileView, type OpenFileConnection } from './fileTransferSession.ts';
import { remoteBreadcrumbs, remoteChild, remoteParent, safeFileName } from './remoteFilePaths.ts';

const remoteFile = (name: string, size = 0): RemoteFileEntry => ({ name, size, kind: 'file', hidden: false, modified: 0 });

function fixture(platform = 'Linux', version = '1.5.3', autoAccept = true) {
  const windows: number[] = [];
  const sent: FileTransferCommand[] = [];
  let current = initialFileView;
  const socket = {
    readyState: WebSocket.OPEN,
    onmessage: null as ((e: MessageEvent) => void) | null,
    onopen: null as (() => void) | null,
    close() {},
    send(text: string) {
      const command: ClientMessage = JSON.parse(text);
      if (command.type === 'fileWindowAck') windows.push(command.seq);
      if (command.type === 'fileCommand') sent.push(command);
    },
  };
  const emit = (m: Partial<ServerMessage>) => socket.onmessage?.(new MessageEvent('message', { data: JSON.stringify(m) }));
  const session = new FileTransferSession('en', view => { current = view; });
  const open: OpenFileConnection = () => ({ socket: socket as unknown as WebSocket, request: {
    type: 'connect', fileTransfer: true, fileFlowControl: true, mode: 'id', codecs: { reported: false, vp8: false, vp9: false, av1: false, h264: false, h265: false },
  } });
  session.start(open);
  socket.onopen?.();
  const accept = () => {
    emit({ type: 'peer', fileTransferSession: true, fileTransferAllowed: true, platform, version });
    emit({ type: 'status', state: 'live' });
  };
  if (autoAccept) accept();
  const list = (path: string, entries: RemoteFileEntry[]) => emit({ type: 'fileEvent', action: 'directory', id: 0, path, entries });
  return { session, open, emit, list, sent, windows, accept, view: () => current };
}

test('remote approval has its own bounded waiting state and requires authenticated acceptance', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = fixture('Linux', '1.5.3', false);
  assert.equal(first.view().phase, 'connecting');
  first.emit({ type: 'fileApprovalPending' });
  assert.equal(first.view().phase, 'awaitingApproval');
  assert.equal(first.view().canUpload, false);
  t.mock.timers.tick(FILE_APPROVAL_WAIT_MS - 1);
  first.emit({ type: 'fileApprovalPending' });
  t.mock.timers.tick(1);
  assert.equal(first.view().phase, 'error');
  assert.match(first.view().error!, /did not accept/);
  first.session.dispose();

  const accepted = fixture('Linux', '1.5.3', false);
  accepted.emit({ type: 'fileApprovalPending' });
  accepted.accept();
  accepted.list('/home/test', []);
  assert.equal(accepted.view().canUpload, true);
  accepted.emit({ type: 'fileApprovalPending' });
  assert.equal(accepted.view().phase, 'ready');
  accepted.session.dispose();

  const refused = fixture('Linux', '1.5.3', false);
  refused.emit({ type: 'fileApprovalPending' });
  refused.emit({ type: 'status', state: 'error', detail: 'Permission denied' });
  assert.equal(refused.view().phase, 'error');
  assert.equal(refused.view().canUpload, false);
  refused.session.dispose();
});

test('remote paths support Unix, drive roots and UNC shares without traversing through entry names', () => {
  assert.equal(remoteChild('/', 'D:', true), 'D:\\');
  assert.equal(remoteChild('D:\\', '报告.pdf', true), 'D:\\报告.pdf');
  assert.equal(remoteParent('D:\\报告', true), 'D:\\');
  assert.equal(remoteParent('D:\\', true), '/');
  assert.equal(remoteParent('\\\\server\\share', true), '/');
  assert.equal(remoteChild('/', '資料', false), '/資料');
  assert.equal(remoteParent('/資料', false), '/');
  assert.equal(remoteParent('/', false), null);
  for (const name of ['../x', '..', 'file:stream', 'con.txt']) assert.equal(safeFileName(name, true), false);
});

test('upload waits for confirmation and rejects existing files even if the folder listing is stale', () => {
  const f = fixture('Windows');
  try {
    f.list('D:\\', [remoteFile('Report')]);
    f.session.upload(new File(['a'], 'report'));
    assert.match(f.view().error!, /already exists/);
    assert.equal(f.sent.length, 0);
    f.session.upload(new File(['a'], 'new'));
    assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'list', path: 'D:\\', includeHidden: true });
    f.list('D:\\', [remoteFile('Report')]);
    const start = f.sent.at(-1);
    assert.ok(start?.action === 'upload');
    f.emit({ type: 'fileEvent', action: 'digest', id: start.id, fileNum: 0, upload: true, size: 1, modified: 0 });
    assert.deepEqual(f.sent.map(e => e.action), ['list', 'upload', 'cancel']);
    assert.equal(f.view().transfer?.status, 'error');
  } finally { f.session.dispose(); }
});

test('downloads with truncated data cannot be saved and cancelled requests cannot complete a newer job', () => {
  const f = fixture();
  try {
    f.list('/tmp', [remoteFile('a', 12)]);
    const entry = f.view().entries[0];
    f.session.download(entry);
    f.session.cancel();
    assert.equal(f.view().transfer?.status, 'cancelled');
    f.session.download(entry);
    f.emit({ type: 'fileEvent', action: 'done', fileNum: 1, id: 1 });
    assert.equal(f.view().transfer?.status, 'active');
    f.emit({ type: 'fileEvent', action: 'directory', id: 2, path: '', entries: [remoteFile('', 12)] });
    f.emit({ type: 'fileEvent', action: 'done', fileNum: 1, id: 2 });
    assert.equal(f.view().transfer?.status, 'error');
    assert.equal(f.view().transfer?.downloadUrl, undefined);
  } finally { f.session.dispose(); }
});

test('an unsaved download survives reconnects and only the current file can be discarded', async () => {
  const f = fixture();
  try {
    const entries = [remoteFile('a', 1), remoteFile('b', 1)];
    f.list('/tmp', entries);
    f.session.download(f.view().entries[0]);
    f.emit({ type: 'fileEvent', action: 'directory', id: 1, path: '', entries: [remoteFile('', 1)] });
    f.emit({ type: 'fileEvent', action: 'block', id: 1, fileNum: 0, data: 'YQ==' });
    f.emit({ type: 'fileEvent', action: 'done', id: 1, fileNum: 1 });
    const url = f.view().transfer!.downloadUrl!;
    f.emit({ type: 'status', state: 'closed' });
    f.session.start(f.open);
    assert.equal(f.view().transfer?.downloadUrl, url);
    assert.equal(await (await fetch(url)).text(), 'a');
    f.accept();
    f.list('/tmp', entries);
    f.session.download(f.view().entries[1], 'blob:stale');
    f.session.upload(new File(['b'], 'next'));
    assert.deepEqual(f.sent.map(command => command.action), ['download']);
    // Confirming an upload with an occupied name still leaves the local copy available.
    f.session.upload(new File(['c'], 'c'), url);
    f.list('/tmp', [...entries, remoteFile('c')]);
    assert.equal(f.view().transfer?.downloadUrl, url);
    f.session.download(f.view().entries[1], url);
    assert.equal(f.sent.at(-1)?.action, 'download');
    assert.equal(f.view().transfer?.name, 'b');
    await assert.rejects(fetch(url));
  } finally { f.session.dispose(); }
});

test('empty files are saved only after host completion and a permission revocation ends the file session', async () => {
  const f = fixture();
  try {
    f.list('/tmp', [remoteFile('empty')]);
    f.session.download(f.view().entries[0]);
    f.emit({ type: 'fileEvent', action: 'directory', id: 1, path: '', entries: [remoteFile('')] });
    f.emit({ type: 'fileEvent', action: 'block', id: 1, fileNum: 0, data: '' });
    assert.equal(f.view().transfer?.status, 'active');
    f.emit({ type: 'fileEvent', action: 'done', id: 1, fileNum: 1 });
    const result = await fetch(f.view().transfer!.downloadUrl!);
    assert.equal((await result.blob()).size, 0);
    f.session.markSaveRequested(f.view().transfer!.downloadUrl!);
    f.session.upload(new File([], 'zero'));
    f.list('/tmp', [remoteFile('empty')]);
    f.emit({ type: 'fileEvent', action: 'confirm', id: 2, fileNum: 0, skip: false });
    assert.equal(f.sent.at(-1)?.action, 'finish');
    assert.equal(f.view().transfer?.status, 'active');
    f.emit({ type: 'permissions', fileTransferAllowed: false });
    assert.equal(f.view().phase, 'error');
    assert.equal(f.view().transfer?.status, 'unconfirmed');
    assert.match(f.view().error!, /check the remote folder/i);
  } finally { f.session.dispose(); }
});

test('a final write acknowledgement needs a matching listing before declaring upload success', () => {
  const f = fixture('Mac OS');
  try {
    const path = '/Users/test';
    const name = 'café.txt';
    const sendEmpty = (id: number) => {
      f.list(path, []);
      f.session.upload(new File([], name));
      f.list(path, []);
      f.emit({ type: 'fileEvent', action: 'confirm', id, fileNum: 0, skip: false });
      assert.equal(f.view().transfer?.finalizing, true);
      f.session.cancel();
      assert.equal(f.sent.at(-1)?.action, 'finish');
      f.emit({ type: 'fileEvent', action: 'done', id, fileNum: 1 });
      assert.equal(f.view().transfer?.status, 'active');
      assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'list', path, includeHidden: true });
    };
    sendEmpty(1);
    f.list(path, [{ ...remoteFile(name), kind: 'directory' }]);
    assert.equal(f.view().transfer?.status, 'unconfirmed');
    f.session.refresh();
    sendEmpty(2);
    f.list(path, [remoteFile(name, 99)]);
    assert.equal(f.view().transfer?.status, 'unconfirmed');
    f.session.refresh();
    sendEmpty(3);
    f.list(path, [remoteFile(name.normalize('NFD'))]);
    assert.equal(f.view().transfer?.status, 'done');
    assert.ok(!f.sent.some(cmd => cmd.action === 'cancel'));
  } finally { f.session.dispose(); }
});

test('hidden directories and links prevent uploads before any bytes are sent', () => {
  for (const kind of ['directory', 'link'] as const) {
    const f = fixture();
    try {
      f.list('/home/test', []);
      f.session.upload(new File(['text'], '.config'));
      f.list('/home/test', [{ ...remoteFile('.config'), kind, hidden: true }]);
      assert.match(f.view().error!, /already exists/);
      assert.deepEqual(f.view().entries, []);
      assert.deepEqual(f.sent.map(cmd => cmd.action), ['list']);
    } finally { f.session.dispose(); }
  }
});

test('older hosts can download but cannot start uploads without collision detection', () => {
  const f = fixture('Linux', '1.1.9');
  try {
    f.list('/home/test', [remoteFile('report')]);
    assert.equal(f.view().canUpload, false);
    f.session.upload(new File([], 'zero'));
    assert.equal(f.sent.length, 0);
    f.session.download(f.view().entries[0]);
    assert.equal(f.sent.at(-1)?.action, 'download');
  } finally { f.session.dispose(); }
});

test('uploadMany transfers queued files serially and supports removing or clearing queued items', () => {
  const f = fixture();
  try {
    const path = '/home/test';
    f.list(path, []);
    f.session.uploadMany([
      new File([], 'first.txt'),
      new File([], 'skip.txt'),
      new File([], 'second.txt'),
    ]);

    // First file begins pre-upload check while remaining two stay queued.
    assert.deepEqual(f.view().uploadQueue.map(item => item.name), ['skip.txt', 'second.txt']);
    f.session.removeQueuedUpload(f.view().uploadQueue[0].id);
    assert.deepEqual(f.view().uploadQueue.map(item => item.name), ['second.txt']);

    // Complete first upload (empty file goes straight to finish on confirm).
    f.list(path, []);
    const firstUpload = f.sent.at(-1);
    assert.ok(firstUpload?.action === 'upload' && firstUpload.path === '/home/test/first.txt');
    f.emit({ type: 'fileEvent', action: 'confirm', id: firstUpload.id, fileNum: 0, skip: false });
    f.emit({ type: 'fileEvent', action: 'done', id: firstUpload.id, fileNum: 1 });
    f.list(path, [remoteFile('first.txt', 0)]);

    // Second file should automatically start after first is confirmed.
    assert.deepEqual(f.view().uploadQueue, []);
    f.list(path, [remoteFile('first.txt', 0)]);
    const secondUpload = f.sent.at(-1);
    assert.ok(secondUpload?.action === 'upload' && secondUpload.path === '/home/test/second.txt');
    f.emit({ type: 'fileEvent', action: 'confirm', id: secondUpload.id, fileNum: 0, skip: false });
    f.emit({ type: 'fileEvent', action: 'done', id: secondUpload.id, fileNum: 1 });
    f.list(path, [remoteFile('first.txt', 0), remoteFile('second.txt', 0)]);
    assert.equal(f.view().transfer?.status, 'done');
    assert.equal(f.view().transfer?.name, 'second.txt');
  } finally { f.session.dispose(); }
});

test('cancelling an active upload or hitting a conflict clears remaining queued uploads', () => {
  const f = fixture();
  try {
    const path = '/home/test';
    f.list(path, []);
    f.session.uploadMany([new File(['abc'], 'a.txt'), new File(['def'], 'b.txt')]);
    assert.equal(f.view().uploadQueue.length, 1);
    f.list(path, []);
    assert.equal(f.view().transfer?.status, 'active');
    f.session.cancel();
    assert.equal(f.view().transfer?.status, 'cancelled');
    assert.deepEqual(f.view().uploadQueue, []);

    // A pre-upload collision also clears the remaining queue so the error stays visible.
    f.session.uploadMany([new File(['abc'], 'taken.txt'), new File(['def'], 'next.txt')]);
    assert.equal(f.view().uploadQueue.length, 1);
    f.list(path, [remoteFile('taken.txt', 3)]);
    assert.match(f.view().error!, /already exists/);
    assert.deepEqual(f.view().uploadQueue, []);
    assert.equal(f.view().uploadBusy, false);
  } finally { f.session.dispose(); }
});

test('uploadMany handles directory errors, pre-check cancel, active enqueueing, and navigation isolation', () => {
  const f = fixture();
  try {
    const path = '/home/test';
    f.list(path, [{ name: 'sub', size: 0, kind: 'directory', hidden: false, modified: 0 }]);

    // Ignored during non-upload folder navigation so files cannot land in the wrong folder.
    f.session.openDirectory(f.view().entries[0]);
    assert.equal(f.view().loading, true);
    assert.equal(f.view().uploadBusy, false);
    f.session.uploadMany([new File(['x'], 'wrong-folder.txt')]);
    assert.deepEqual(f.view().uploadQueue, []);
    f.list('/home/test/sub', []);
    assert.equal(f.sent.filter(c => c.action === 'upload').length, 0);

    // Directory error during pre-upload check clears remaining queue and uploadBusy.
    f.session.uploadMany([new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]);
    assert.equal(f.view().uploadBusy, true);
    assert.equal(f.view().uploadQueue.length, 1);
    f.emit({ type: 'fileEvent', action: 'error', id: 0, fileNum: 0, message: 'Permission denied' });
    assert.match(f.view().error!, /Permission denied/);
    assert.deepEqual(f.view().uploadQueue, []);
    assert.equal(f.view().uploadBusy, false);

    // Cancelling during pre-upload check prevents the delayed list response from starting an upload.
    f.session.uploadMany([new File(['a'], 'c.txt'), new File(['b'], 'd.txt')]);
    assert.equal(f.view().uploadBusy, true);
    f.session.cancel();
    assert.equal(f.view().uploadBusy, false);
    assert.deepEqual(f.view().uploadQueue, []);
    f.list('/home/test/sub', []);
    assert.equal(f.sent.filter(c => c.action === 'upload').length, 0);

    // Appending files during an active upload queues them and clearUploadQueue does not cancel the active upload.
    f.session.uploadMany([new File([], 'active.txt')]);
    f.list('/home/test/sub', []);
    assert.equal(f.view().transfer?.status, 'active');
    f.session.uploadMany([new File([], 'extra.txt')]);
    assert.deepEqual(f.view().uploadQueue.map(item => item.name), ['extra.txt']);
    f.session.clearUploadQueue();
    assert.deepEqual(f.view().uploadQueue, []);
    assert.equal(f.view().transfer?.status, 'active');
  } finally { f.session.dispose(); }
});

test('remoteBreadcrumbs parses Unix, Windows drive, and UNC paths and navigateTo only visits ancestors', () => {
  assert.deepEqual(remoteBreadcrumbs('/home/dev/release-v2', false), [
    { label: '/', path: '/', isRoot: true },
    { label: 'home', path: '/home' },
    { label: 'dev', path: '/home/dev' },
    { label: 'release-v2', path: '/home/dev/release-v2' },
  ]);
  assert.deepEqual(remoteBreadcrumbs('D:\\Projects\\release-v2', true), [
    { label: '/', path: '/', isRoot: true },
    { label: 'D:', path: 'D:\\' },
    { label: 'Projects', path: 'D:\\Projects' },
    { label: 'release-v2', path: 'D:\\Projects\\release-v2' },
  ]);
  assert.deepEqual(remoteBreadcrumbs('\\\\server\\share\\docs', true), [
    { label: '/', path: '/', isRoot: true },
    { label: '\\\\server\\share', path: '\\\\server\\share' },
    { label: 'docs', path: '\\\\server\\share\\docs' },
  ]);

  const f = fixture('Linux', '1.5.3', false);
  try {
    f.emit({ type: 'peer', fileTransferSession: true, fileTransferAllowed: true, hostname: 'Linux-Dev', platform: 'Linux', version: '1.5.3' });
    f.emit({ type: 'status', state: 'live' });
    assert.equal(f.view().peerName, 'Linux-Dev');

    f.list('/home/dev/release-v2', []);
    assert.deepEqual(f.view().breadcrumbs.map(c => c.path), ['/', '/home', '/home/dev', '/home/dev/release-v2']);

    // Arbitrary or current paths must be rejected.
    f.session.navigateTo('/etc/shadow');
    f.session.navigateTo('/home/dev/release-v2');
    assert.equal(f.sent.length, 0);

    // Valid ancestor breadcrumb navigates directly.
    f.session.navigateTo('/home');
    assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'list', path: '/home', includeHidden: false });
  } finally { f.session.dispose(); }
});

test('start with initialUploads queues dropped files once the home directory loads', () => {
  const f = fixture('Linux', '1.5.3', false);
  try {
    f.session.start(f.open, [new File([], 'dropped-1.txt'), new File([], 'dropped-2.txt')]);
    f.accept();
    f.list('/home/dev', []);
    assert.deepEqual(f.view().uploadQueue.map(item => item.name), ['dropped-2.txt']);
    assert.equal(f.view().uploadBusy, true);
    assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'list', path: '/home/dev', includeHidden: true });
  } finally { f.session.dispose(); }
});

test('file progress renews the idle deadline, but unrelated pongs do not', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  t.after(() => f.session.dispose());
  f.list('/tmp', [remoteFile('a', 2)]);
  f.session.download(f.view().entries[0]);
  f.emit({ type: 'fileEvent', action: 'directory', id: 1, path: '', entries: [remoteFile('', 2)] });
  t.mock.timers.tick(90_000);
  f.emit({ type: 'fileEvent', action: 'block', id: 1, fileNum: 0, data: 'YQ==' });
  t.mock.timers.tick(119_999);
  assert.equal(f.view().transfer?.status, 'active');
  f.emit({ type: 'pong', seq: 1 });
  t.mock.timers.tick(1);
  assert.equal(f.view().transfer?.status, 'error');
});

test('uploads wait up to three minutes for remote write confirmation', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  t.after(() => f.session.dispose());
  f.list('/tmp', []);
  f.session.upload(new File([], 'zero'));
  f.list('/tmp', []);
  f.emit({ type: 'fileEvent', action: 'confirm', id: 1, fileNum: 0, skip: false });
  t.mock.timers.tick(179_999);
  assert.equal(f.view().transfer?.finalizing, true);
  t.mock.timers.tick(1);
  assert.equal(f.view().transfer?.status, 'unconfirmed');
});

test('gateway window replies survive cancellation but never cross a reconnect', async t => {
  const f = fixture();
  t.after(() => f.session.dispose());
  f.list('/tmp', [remoteFile('item', 10)]);
  f.session.download(f.view().entries[0]);
  f.session.cancel();
  f.emit({ type: 'fileWindow', seq: 1 });
  await Promise.resolve();
  assert.deepEqual(f.windows, [1]);
  f.emit({ type: 'fileWindow', seq: 2 });
  f.session.dispose();
  await Promise.resolve();
  assert.deepEqual(f.windows, [1]);
});
