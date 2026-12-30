import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { fileCommandMessages, type FileTransferCommand, type RemoteFileEntry } from '../../shared/fileTransfer.ts';
import { FILE_APPROVAL_WAIT_MS } from '../../shared/fileApproval.ts';
import { errorPayload, hostCloseError } from '../../shared/errors.ts';
import { AUTO_RECONNECT_DELAYS_SEC } from './autoReconnect.ts';
import { resumeOffset } from './downloadCheckpoint.ts';
import type { ClientMessage, ServerMessage } from './protocol.ts';
import { decodeFileBlockFrame } from '../../shared/fileBlockFrame.ts';
import { FileTransferSession, initialFileView, type OpenFileConnection } from './fileTransferSession.ts';
import { remoteBreadcrumbs, remoteChild, remoteParent, safeFileName } from './remoteFilePaths.ts';

const remoteFile = (name: string, size = 0): RemoteFileEntry => ({ name, size, kind: 'file', hidden: false, modified: 0 });

function fixture(platform = 'Linux', version = '1.5.3', autoAccept = true) {
  const windows: number[] = [];
  const logins: Extract<ClientMessage, { type: 'connect' }>[] = [];
  const authEvents: string[] = [];
  const sent: FileTransferCommand[] = [];
  let current = initialFileView;
  const createSocket = () => ({
    readyState: WebSocket.OPEN,
    onmessage: null as ((e: MessageEvent) => void) | null,
    onopen: null as (() => void) | null,
    close() {},
    send(text: string | Uint8Array) {
      const command: ClientMessage = typeof text === 'string' ? JSON.parse(text) : decodeFileBlockFrame(text, 'upload');
      if (command.type === 'connect') logins.push(command);
      if (command.type === 'fileWindowAck') windows.push(command.seq);
      if (command.type === 'fileCommand') sent.push(command);
    },
  });
  let socket: ReturnType<typeof createSocket>;
  const emit = (m: Partial<ServerMessage>) => socket.onmessage?.(new MessageEvent('message', { data: JSON.stringify(m) }));
  const session = new FileTransferSession('en', view => { current = view; });
  const open: OpenFileConnection = () => {
    socket = createSocket();
    return {
      socket: socket as unknown as WebSocket,
      request: {
        type: 'connect', fileTransfer: true, fileFlowControl: true, mode: 'id',
        codecs: { reported: false, vp8: false, vp9: false, av1: false, h264: false, h265: false },
      },
      onAuthenticated: () => authEvents.push('authenticated'),
      onGatewayTokenRejected: () => authEvents.push('token-rejected'),
      onCredentialError: () => authEvents.push('rejected'),
    };
  };
  session.start(open);
  socket!.onopen?.();
  const accept = (fileBinary = false) => {
    emit({ type: 'peer', fileBinary, fileTransferSession: true, fileTransferAllowed: true, platform, version });
    emit({ type: 'status', state: 'live' });
  };
  if (autoAccept) accept();
  const list = (path: string, entries: RemoteFileEntry[]) => emit({ type: 'fileEvent', action: 'directory', id: 0, path, entries });
  return { session, open, emit, list, sent, windows, accept, view: () => current,
    logins, authEvents, connect: () => socket.onopen?.(), currentSocket: () => socket };
}

function partialDownload(version = '1.5.3', prefix = 'abcdefgh', size = 12, hasDigest = true) {
  const f = fixture('Linux', version);
  const entry = { ...remoteFile('test.bin', size), modified: 123 };
  const manifest = (id: number, changes: Partial<RemoteFileEntry> = {}) =>
    f.emit({ type: 'fileEvent', action: 'directory', id, path: '/tmp/test.bin', entries: [{ ...entry, name: '', ...changes }] });
  const digest = (id: number, modified = 123) =>
    f.emit({ type: 'fileEvent', action: 'digest', id, fileNum: 0, size, modified, upload: false });
  const block = (id: number, data: string) =>
    f.emit({ type: 'fileEvent', action: 'block', fileNum: 0, id, data: Buffer.from(data).toString('base64') });
  const drop = () => f.emit({ type: 'status', state: 'closed' });
  const done = (id: number) => f.emit({ type: 'fileEvent', action: 'done', id, fileNum: 1 });
  f.list('/tmp', [entry]);
  f.session.download(f.view().entries[0]);
  manifest(1);
  if (hasDigest) digest(1);
  if (prefix.length) block(1, prefix);
  return { ...f, manifest, digest, block, done, drop };
}

const checkpointReady = () => new Promise<void>(resolve => setImmediate(resolve));

test('host-reported network failures preserve a resumable download, unlike explicit refusals', t => {
  for (const [reason, code, resume] of [
    ['Connection timed out', 'TIMEOUT', true],
    ['The remote session disconnected unexpectedly.', 'SESSION_INTERRUPTED', true],
    ['ECONNRESET', 'CONNECTION_CLOSED', true],
    ['Wrong Password', 'HOST_REFUSED', false],
    ['Too many failed attempts', 'RATE_LIMITED', false],
  ] as const) {
    const f = partialDownload();
    t.after(() => f.session.dispose());
    const failure = errorPayload(hostCloseError(reason));
    assert.equal(failure.code, code);
    assert.equal(failure.stage, 'session');
    f.emit({ type: 'status', state: 'error', ...failure });
    assert.equal(f.view().transfer?.status, resume ? 'paused' : 'error');
    assert.equal(f.view().autoResuming, resume);
    assert.deepEqual(f.authEvents, ['authenticated']);
  }
});

test('file retries ignore a failed quality-based route suggestion', t => {
  const f = fixture();
  t.after(() => f.session.dispose());
  const attempts: boolean[] = [];
  f.session.start(retry => {
    attempts.push(retry === true);
    return f.open();
  });
  f.connect();
  f.emit({ type: 'status', state: 'error', code: 'UNREACHABLE', stage: 'transport', detail: 'No route' });
  assert.deepEqual(attempts, [false]);
  f.session.retry();
  assert.deepEqual(attempts, [false, true]);
  f.connect();
  f.accept();
  assert.equal(f.view().phase, 'ready');
});

test('file capabilities use the numeric host version before release and build suffixes', () => {
  for (const [version, upload, resume] of [
    ['1.1.9-99', false, false],
    ['1.1.10-nightly', true, false],
    ['1.4.1-99', true, false],
    ['1.4.2-nightly', true, true],
    ['1.4.2+build.7', true, true],
    ['1.4.5-1', true, true],
  ] as const) {
    const f = partialDownload(version);
    try {
      assert.equal(f.view().canUpload, upload, version);
      assert.equal(f.view().transfer?.canPause, resume, version);
    } finally { f.session.dispose(); }
  }
});

test('zero and one byte interruptions start at zero without retaining a duplicate byte', async () => {
  for (const prefix of ['', 'a']) {
    const f = partialDownload('1.4.2', prefix, 3);
    try {
      assert.equal(f.view().transfer?.canPause, !!prefix);
      f.drop();
      await checkpointReady();
      f.session.resumeDownload();
      f.accept();
      f.list('/other', []);
      f.manifest(2);
      f.digest(2);
      const confirmation = f.sent.at(-1);
      assert.ok(confirmation?.action === 'confirm');
      assert.equal(confirmation.offset ?? 0, 0);
      f.block(2, 'abc');
      f.done(2);
      assert.equal(await (await fetch(f.view().transfer!.downloadUrl!)).text(), 'abc');
    } finally { f.session.dispose(); }
  }
});

test('stale blocks, errors and completion cannot refresh the resumed job deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = partialDownload();
  t.after(() => f.session.dispose());
  f.session.pauseDownload();
  await checkpointReady();
  f.session.resumeDownload();
  t.mock.timers.tick(119_999);
  f.block(1, 'xxxx');
  f.done(1);
  f.emit({ type: 'fileEvent', action: 'error', id: 1, fileNum: 0, message: 'cancelled' });
  assert.equal(f.view().transfer?.status, 'active');
  t.mock.timers.tick(1);
  assert.equal(f.view().transfer?.status, 'paused');
  assert.equal(f.view().autoResuming, true);
});

test('manual pause keeps the unflushed batch and verifies a split overlap without duplicating it', async t => {
  const f = partialDownload();
  t.after(() => f.session.dispose());
  assert.equal(f.view().transfer?.canPause, true);
  f.session.pauseDownload();
  assert.equal(f.sent.at(-1)?.action, 'cancel');
  f.block(1, 'xxxx');
  f.session.upload(new File(['a'], 'next'));
  f.session.download(f.view().entries[0]);
  await checkpointReady();
  assert.equal(f.view().transfer?.status, 'paused');
  assert.equal(f.view().transfer?.done, 8);
  f.session.resumeDownload();
  f.manifest(2);
  f.digest(2);
  assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'confirm', id: 2, skip: false, offset: 4 });
  f.done(1);
  f.block(2, 'ef');
  assert.equal(f.view().transfer?.done, 8);
  f.block(2, 'ghijkl');
  f.done(2);
  assert.equal(await (await fetch(f.view().transfer!.downloadUrl!)).text(), 'abcdefghijkl');
});

test('speed counts only new payload, decays during stalls and resets across verification', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10_000 });
  t.mock.method(performance, 'now', () => Date.now());
  const f = partialDownload();
  t.after(() => f.session.dispose());
  t.mock.timers.tick(500);
  assert.equal(f.view().transfer?.bytesPerSecond, 16);
  for (let i = 0; i < 6; i++) t.mock.timers.tick(500);
  assert.equal(f.view().transfer?.bytesPerSecond, 0);
  f.session.pauseDownload();
  await checkpointReady();
  assert.equal(f.view().transfer?.bytesPerSecond, undefined);
  f.session.resumeDownload();
  assert.equal(f.view().transfer?.verifying, true);
  f.manifest(2);
  f.digest(2);
  f.block(2, 'efgh');
  t.mock.timers.tick(5000);
  assert.equal(f.view().transfer?.verifying, true);
  assert.equal(f.view().transfer?.bytesPerSecond, undefined);
  assert.equal(f.view().transfer?.done, 8);
  f.block(2, 'ij');
  assert.equal(f.view().transfer?.verifying, false);
  t.mock.timers.tick(500);
  assert.equal(f.view().transfer?.bytesPerSecond, 4);
  f.session.cancel();
  t.mock.timers.tick(1000);
  assert.equal(f.view().transfer?.status, 'cancelled');
  assert.equal(f.view().transfer?.bytesPerSecond, undefined);
});

test('automatic resume waits for authentication and the initial folder, then uses the original full path', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = partialDownload();
  const original = f.view().entries;
  t.after(() => f.session.dispose());
  t.mock.timers.tick(120_000);
  await checkpointReady();
  assert.equal(f.view().retryIn, 2);
  t.mock.timers.tick(1000);
  assert.equal(f.view().retryIn, 1);
  t.mock.timers.tick(1000);
  assert.equal(f.view().phase, 'connecting');
  assert.equal(f.view().entries, original);
  f.accept();
  assert.equal(f.sent.at(-1)?.action, 'confirm');
  f.list('/home', []);
  assert.equal(f.view().entries, original);
  assert.equal(f.view().path, '/tmp');
  assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'download', path: '/tmp/test.bin', id: 2 });
  f.manifest(2);
  f.digest(2);
  f.block(2, 'efghijkl');
  f.drop();
  await checkpointReady();
  assert.equal(f.view().transfer?.done, 12);
  assert.equal(f.view().transfer?.downloadUrl, undefined);
  f.session.resumeDownload();
  f.accept();
  f.list('/home', []);
  f.manifest(3);
  f.digest(3);
  f.block(3, 'ghijkl');
  f.done(3);
  assert.equal(f.view().entries, original);
  assert.equal(f.view().path, '/tmp');
  assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'list', path: '/tmp', includeHidden: false });
  f.list('/tmp', [remoteFile('next.bin')]);
  assert.equal(f.view().path, '/tmp');
  assert.equal(f.view().entries[0]?.name, 'next.bin');
  assert.equal(await (await fetch(f.view().transfer!.downloadUrl!)).text(), 'abcdefghijkl');
});

test('transient ICE failures consume the existing retry budget without discarding the download checkpoint', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = partialDownload();
  t.after(() => f.session.dispose());
  f.drop();
  await checkpointReady();
  for (const [seconds, code] of [[2, 'GATEWAY_UNAVAILABLE'], [4, 'TIMEOUT'], [8, null]] as const) {
    assert.equal(f.view().retryIn, seconds);
    assert.equal(f.view().transfer?.done, 8);
    for (let s = 0; s < seconds; s++) t.mock.timers.tick(1000);
    assert.equal(f.view().phase, 'connecting');
    if (code) f.emit({ type: 'status', state: 'error', stage: 'signaling', code, detail: 'ICE configuration request failed' });
  }
  f.accept();
  f.list('/tmp', []);
  f.manifest(2);
  f.digest(2);
  const command = f.sent.at(-1);
  assert.ok(command?.action === 'confirm');
  assert.equal(command.offset, resumeOffset(8));
  f.block(2, 'efghijkl');
  f.done(2);
  assert.equal(await (await fetch(f.view().transfer!.downloadUrl!)).text(), 'abcdefghijkl');
});

test('a failed folder restore after restarting a download keeps the new file available', async t => {
  const f = partialDownload('1.4.1');
  t.after(() => f.session.dispose());
  f.drop();
  f.session.restartDownload();
  f.accept();
  f.list('/home', []);
  f.manifest(2);
  f.digest(2);
  f.block(2, 'abcdefghijkl');
  f.done(2);
  assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'list', path: '/tmp', includeHidden: false });
  f.emit({ type: 'fileEvent', action: 'error', id: 0, fileNum: 0, message: 'Folder unavailable' });
  assert.equal(f.view().loading, false);
  assert.equal(f.view().path, '/home');
  assert.equal(f.view().transfer?.status, 'done');
  assert.equal(await (await fetch(f.view().transfer!.downloadUrl!)).text(), 'abcdefghijkl');
});

test('five failed connections retain the checkpoint, manual resume works and cancellation disarms retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = partialDownload();
  t.after(() => f.session.dispose());
  f.drop();
  await checkpointReady();
  for (const seconds of AUTO_RECONNECT_DELAYS_SEC) {
    assert.equal(f.view().retryIn, seconds);
    for (let s = 0; s < seconds; s++) t.mock.timers.tick(1000);
    assert.equal(f.view().phase, 'connecting');
    f.drop();
  }
  assert.equal(f.view().autoResuming, false);
  assert.match(f.view().error!, /Automatic retries ended/);
  assert.equal(f.view().transfer?.status, 'paused');
  f.session.resumeDownload();
  f.accept();
  f.list('/', []);
  assert.equal(f.sent.at(-1)?.action, 'download');
  f.drop();
  await checkpointReady();
  f.session.pauseDownload();
  t.mock.timers.tick(30_000);
  assert.equal(f.view().phase, 'error');
  f.session.resumeDownload();
  f.session.cancel();
  f.accept();
  f.list('/', []);
  assert.equal(f.view().transfer?.status, 'cancelled');
  assert.equal(f.sent.filter(c => c.action === 'download').length, 2);
});

test('cancelling during checkpoint creation or a failed approval cannot launch a late retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = partialDownload();
  f.drop();
  f.session.cancel();
  await checkpointReady();
  t.mock.timers.tick(60_000);
  assert.equal(f.view().transfer?.status, 'cancelled');
  assert.equal(f.view().autoResuming, false);
  f.session.dispose();
  for (const failure of ['approval', 'password', 'permission']) {
    const g = partialDownload();
    g.drop();
    await checkpointReady();
    g.session.resumeDownload();
    if (failure === 'approval') {
      g.emit({ type: 'fileApprovalPending' });
      t.mock.timers.tick(FILE_APPROVAL_WAIT_MS);
    } else if (failure === 'password') g.emit({ type: 'error', message: 'Wrong password' });
    else g.emit({ type: 'permissions', fileTransferAllowed: false });
    assert.equal(g.view().autoResuming, false);
    assert.equal(g.view().phase, 'error');
    if (failure === 'password') {
      assert.equal(g.view().credentialRequired, 'password');
      g.session.cancel();
      assert.equal(g.view().credentialRequired, undefined);
      assert.equal(g.view().transfer?.status, 'cancelled');
    }
    g.session.dispose();
  }
});

test('a resumed download can correct credentials without replacing the active checkpoint or saving old credentials', async t => {
  const f = partialDownload();
  t.after(() => f.session.dispose());
  f.drop();
  await checkpointReady();
  f.session.resumeDownload();
  f.connect();
  f.emit({ type: 'error', stage: 'admission', code: 'GATEWAY_TOKEN_INVALID', detail: 'Invalid token' });
  assert.equal(f.view().credentialRequired, 'token');
  assert.deepEqual(f.authEvents, ['authenticated', 'token-rejected']);
  assert.equal(f.view().autoResuming, false);
  f.session.resumeDownload();
  assert.equal(f.view().phase, 'error');
  f.session.resumeDownload('updated token');
  f.connect();
  assert.equal(f.logins.at(-1)?.token, 'updated token');
  f.emit({ type: 'error', stage: 'login', code: 'PASSWORD_REQUIRED', detail: 'Password required' });
  assert.equal(f.view().credentialRequired, 'password');
  f.session.resumeDownload('expired password');
  f.connect();
  f.emit({ type: 'error', message: 'Wrong password' });
  assert.equal(f.view().credentialRequired, 'password');
  assert.equal(f.view().transfer?.done, 8);
  f.session.resumeDownload('updated password');
  f.connect();
  assert.equal(f.logins.at(-1)?.token, 'updated token');
  assert.equal(f.logins.at(-1)?.password, 'updated password');
  assert.equal(f.view().credentialRequired, undefined);
  assert.doesNotMatch(JSON.stringify(f.view()), /updated token|updated password/);
  f.accept();
  f.list('/tmp', []);
  assert.deepEqual(f.authEvents, ['authenticated', 'token-rejected']);
  f.manifest(2);
  f.digest(2);
  const command = f.sent.at(-1);
  assert.ok(command?.action === 'confirm');
  assert.equal(command.offset, resumeOffset(8));
  f.block(2, 'efghijkl');
  f.done(2);
  assert.equal(await (await fetch(f.view().transfer!.downloadUrl!)).text(), 'abcdefghijkl');
});

test('correcting a password preserves peer verification and the initial login still uses its own prompt', async t => {
  const initial = fixture('Linux', '1.5.3', false);
  t.after(() => initial.session.dispose());
  initial.emit({ type: 'error', message: 'Wrong password' });
  assert.deepEqual(initial.authEvents, ['rejected']);
  assert.equal(initial.view().credentialRequired, undefined);

  const f = partialDownload();
  t.after(() => f.session.dispose());
  f.drop();
  await checkpointReady();
  f.session.resumeDownload();
  f.emit({ type: 'error', message: 'Wrong password' });
  f.session.resumeDownload('new password');
  f.emit({ type: 'peer', fileTransferSession: true, platform: 'Linux', version: '1.5.3', hostname: 'different' });
  f.emit({ type: 'status', state: 'live' });
  f.list('/tmp', []);
  assert.equal(f.view().transfer?.status, 'error');
  assert.equal(f.sent.filter(command => command.action === 'download').length, 1);
});

test('a split overlap cancels the job as soon as neither sample can match', async t => {
  const f = partialDownload();
  t.after(() => f.session.dispose());
  f.session.pauseDownload();
  await checkpointReady();
  f.session.resumeDownload();
  f.manifest(2);
  f.digest(2);
  f.block(2, 'e');
  assert.equal(f.view().transfer?.status, 'active');
  f.block(2, 'x');
  assert.match(f.view().error!, /did not match/);
  assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'cancel', id: 2 });
  assert.equal(f.view().canRestartDownload, true);
});

test('a temporary host lock preserves new bytes for manual retry without retrying permanent failures', async () => {
  for (const [message, busy] of [
    ['Device or resource busy (os error 16)', true], ['ERROR_SHARING_VIOLATION', true],
    ['文件正由另一进程使用。 (os error 32)', true], ['Permission denied', false],
    ['No such file or directory', false], ['Unexpected error', false],
  ] as const) {
    const f = partialDownload();
    try {
      f.session.pauseDownload();
      await checkpointReady();
      f.session.resumeDownload();
      f.manifest(2);
      f.digest(2);
      f.block(2, 'efghij');
      f.emit({ type: 'fileEvent', action: 'error', id: 2, fileNum: 0, message });
      await checkpointReady();
      assert.equal(f.view().transfer?.status, busy ? 'paused' : 'error', message);
      assert.equal(f.view().autoResuming, false);
      if (!busy) {
        assert.equal(f.view().canRestartDownload, true);
        continue;
      }
      assert.match(f.view().error!, /in use/);
      assert.equal(f.view().transfer?.done, 10);
      f.session.resumeDownload();
      assert.equal(f.view().error, null);
      f.manifest(3);
      f.digest(3);
      assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'confirm', id: 3, skip: false, offset: 5 });
      f.block(3, 'fghijkl');
      f.done(3);
      assert.equal(await (await fetch(f.view().transfer!.downloadUrl!)).text(), 'abcdefghijkl');
    } finally { f.session.dispose(); }
  }
});

test('changed metadata, missing digest, ignored seeks and identical prefix overruns cannot produce a file', async () => {
  for (const reason of ['size', 'mtime', 'digest', 'no digest', 'seek', 'modified bytes', 'repeated']) {
    const f = partialDownload('1.5.3', reason === 'repeated' ? 'aaaaaaaa' : 'abcdefgh');
    try {
      f.session.pauseDownload();
      await checkpointReady();
      f.session.resumeDownload();
      f.manifest(2, reason === 'size' ? { size: 13 } : reason === 'mtime' ? { modified: 124 } : {});
      if (reason !== 'no digest') f.digest(2, reason === 'digest' ? 124 : 123);
      f.block(2, reason === 'repeated' ? 'aaaaaaaaa' : reason === 'modified bytes' ? 'eezz' : 'abcd');
      f.done(2);
      assert.equal(f.view().transfer?.status, 'error', reason);
      assert.equal(f.view().transfer?.downloadUrl, undefined);
      assert.equal(f.sent.at(-1)?.action, 'cancel');
      assert.match(f.view().error!, ['seek', 'no digest', 'repeated'].includes(reason) ? /cannot resume/ : /changed|did not match/);
      f.session.restartDownload();
      assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'download', id: 3, path: '/tmp/test.bin' });
      assert.equal(f.view().transfer?.done, 0);
    } finally { f.session.dispose(); }
  }
});

test('legacy hosts can restart but cannot resume, and a changed peer cannot reuse the path', async () => {
  for (const version of ['1.4.1', '1.4.2']) {
    const f = partialDownload(version, 'abcdefgh', 12, version === '1.4.1');
    f.drop();
    assert.match(f.view().error!, /cannot resume/);
    assert.equal(f.view().canRestartDownload, true);
    f.session.restartDownload();
    f.accept();
    f.list('/home', []);
    assert.equal(f.view().transfer?.done, 0);
    assert.equal(f.sent.at(-1)?.action, 'download');
    f.session.dispose();
  }
  const g = partialDownload();
  g.drop();
  await checkpointReady();
  g.session.start(g.open);
  g.emit({ type: 'peer', fileTransferSession: true, platform: 'Linux', hostname: 'other', version: '1.5.3' });
  g.emit({ type: 'status', state: 'live' });
  g.list('/tmp', []);
  assert.match(g.view().error!, /account changed/);
  assert.equal(g.view().canRestartDownload, false);
  assert.equal(g.sent.at(-1)?.action, 'confirm');
  g.session.dispose();
});

test('the uint32 limit applies to the seek position after subtracting the overlap', () => {
  assert.equal(resumeOffset(1), 0);
  assert.equal(resumeOffset(5), 3);
  assert.equal(resumeOffset(0xffffffff + 65536), 0xffffffff);
  assert.equal(resumeOffset(0x100000000 + 65536), 0x100000000);
});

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
  assert.equal(remoteParent('\\\\server\\\\share', true), '/');
  assert.equal(remoteBreadcrumbs('\\\\server\\\\share\\docs', true)[1].path, '\\\\server\\\\share');
  assert.equal(remoteChild('/', '資料', false), '/資料');
  assert.equal(remoteParent('/資料', false), '/');
  assert.equal(remoteParent('/', false), null);
  for (const name of ['../x', '..', 'file:stream', 'con.txt']) assert.equal(safeFileName(name, true), false);
});

test('refresh and upload checks accept the same host directories as the shared command encoder', t => {
  for (const [platform, reply, requested, checked, destination] of [
    ['Windows', 'D:', 'D:\\', 'D:', 'D:\\report.txt'],
    ['Windows', 'C:\\docs\\\\files', 'C:\\docs\\\\files', 'C:\\docs\\files', 'C:\\docs\\files\\report.txt'],
    ['Windows', '\\\\host\\\\share\\docs', '\\\\host\\\\share\\docs', '\\\\host\\share\\docs', '\\\\host\\share\\docs\\report.txt'],
    ['Linux', '/home//user', '/home//user', '/home/user', '/home/user/report.txt'],
  ]) {
    const f = fixture(platform);
    t.after(() => f.session.dispose());
    const latest = () => fileCommandMessages(f.sent.at(-1)!, platform)[0].file_action;
    f.list(reply, []);
    f.session.refresh();
    assert.deepEqual(latest()?.read_dir, { path: requested, include_hidden: false });
    f.list(reply, []);
    f.session.upload(new File([], 'report.txt'));
    assert.deepEqual(latest()?.read_dir, { path: requested, include_hidden: true });
    f.list(checked, []);
    assert.equal(latest()?.receive?.path, destination);
    f.emit({ type: 'fileEvent', action: 'confirm', id: 1, fileNum: 0, skip: false });
    f.emit({ type: 'fileEvent', action: 'done', id: 1, fileNum: 1 });
    assert.equal(latest()?.read_dir?.include_hidden, true);
    f.list(reply, [remoteFile('report.txt')]);
    assert.equal(f.view().transfer?.status, 'done');
  }
});

test('file uploads use raw bytes on native and binary gateways and Base64 on older gateways', async t => {
  for (const mode of ['native', 'binary', 'legacy']) {
    const native = mode === 'native';
    const f = fixture('Linux', '1.5.3', false);
    f.accept(mode === 'binary');
    t.after(() => f.session.dispose());
    const sent: FileTransferCommand[] = [];
    Object.assign(f.currentSocket(), {
      sendNativeFileCommand(command: FileTransferCommand) {
        if (native) sent.push(command);
        return native;
      },
    });
    f.list('/tmp', []);
    f.session.upload(new File(['xyz'], 'test.bin'));
    f.list('/tmp', []);
    f.emit({ type: 'fileEvent', action: 'confirm', id: 1, fileNum: 0, skip: false });
    await new Promise<void>(resolve => setImmediate(resolve));
    const blocks = [...sent, ...f.sent].filter(command => command.action === 'block');
    assert.equal(blocks.length, 1);
    assert.deepEqual(blocks[0].data, mode !== 'legacy' ? Uint8Array.of(120, 121, 122) : 'eHl6');
    assert.equal(sent.length > 0, native);
  }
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

test('a standalone reconnect corrects rejected credentials in place while a completed download is unsaved', async t => {
  const f = partialDownload('1.5.3', 'abcdefgh', 8);
  t.after(() => f.session.dispose());
  f.done(1);
  const url = f.view().transfer!.downloadUrl!;
  f.drop();
  f.session.retry();
  f.connect();
  f.emit({ type: 'error', stage: 'login', code: 'PASSWORD_INVALID', detail: 'Wrong password' });
  assert.equal(f.view().credentialRequired, 'password');
  assert.match(f.view().error!, /password/i);
  assert.equal(f.view().transfer?.downloadUrl, url);
  f.session.retry();
  assert.equal(f.logins.length, 2);
  f.session.retry('replacement');
  f.connect();
  assert.equal(f.logins.at(-1)?.password, 'replacement');
  f.emit({ type: 'error', stage: 'admission', code: 'GATEWAY_TOKEN_INVALID', detail: 'Invalid token' });
  assert.equal(f.view().credentialRequired, 'token');
  f.session.retry();
  f.connect();
  assert.equal(f.logins.at(-1)?.password, 'replacement');
  f.accept();
  f.list('/tmp', []);
  assert.deepEqual(f.authEvents, ['authenticated', 'token-rejected']);
  assert.equal(f.view().credentialRequired, undefined);
  assert.equal(f.view().error, null);
  assert.equal(f.view().transfer?.downloadUrl, url);
  assert.equal(await (await fetch(url)).text(), 'abcdefgh');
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

test('upload checks take precedence over a previous download and cancellation restores its local copy', async t => {
  const f = fixture();
  t.after(() => f.session.dispose());
  f.list('/tmp', [remoteFile('old.txt', 1)]);
  f.session.download(f.view().entries[0]);
  f.emit({ type: 'fileEvent', action: 'directory', id: 1, path: '', entries: [remoteFile('', 1)] });
  f.emit({ type: 'fileEvent', action: 'block', id: 1, fileNum: 0, data: 'YQ==' });
  f.emit({ type: 'fileEvent', action: 'done', id: 1, fileNum: 1 });
  const url = f.view().transfer!.downloadUrl!;
  f.session.uploadMany([new File([], 'new.txt')], url);
  assert.equal(f.view().transfer?.checking, true);
  assert.equal(f.view().transfer?.name, 'new.txt');
  f.session.uploadMany([new File([], 'another.txt')]);
  assert.equal(f.view().uploadQueue[0].name, 'another.txt');
  f.session.cancel();
  assert.equal(f.view().transfer?.downloadUrl, url);
  assert.equal(await (await fetch(url)).text(), 'a');
  f.accept();
  f.list('/tmp', [remoteFile('old.txt', 1)]);
  f.session.markSaveRequested(url);
  f.session.uploadMany([new File([], 'next.txt')]);
  assert.equal(f.view().transfer?.checking, true);
  assert.equal(f.view().transfer?.direction, 'upload');
  f.session.cancel();
  assert.equal(f.view().transfer?.saveRequested, true);
  assert.equal(f.sent.some(command => command.action === 'upload'), false);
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
    assert.equal(f.view().transfer?.name, 'second.txt');
    assert.equal(f.view().transfer?.status, 'active');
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

test('cancelling an upload clears the queue but a preflight collision waits for an explicit skip', () => {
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

    // The preflight result can include a file that was not in the original list.
    f.session.uploadMany([new File(['abc'], 'taken.txt'), new File(['def'], 'next.txt')]);
    assert.equal(f.view().uploadQueue.length, 1);
    f.list(path, [remoteFile('taken.txt', 3)]);
    assert.match(f.view().error!, /taken\.txt.*already exists.*1/);
    assert.equal(f.view().uploadConflict, 'taken.txt');
    assert.deepEqual(f.view().uploadQueue.map(item => item.name), ['next.txt']);
    assert.equal(f.view().uploadBusy, false);
    f.session.uploadMany([new File([], 'tail.txt')]);
    assert.match(f.view().error!, /taken\.txt.*2/);
    assert.equal(f.view().transfer, null);
    f.session.skipUploadConflict();
    assert.equal(f.view().uploadConflict, undefined);
    assert.equal(f.view().transfer?.name, 'next.txt');
    f.list(path, [remoteFile('taken.txt')]);
    const next = f.sent.at(-1);
    assert.ok(next?.action === 'upload' && next.path === path + '/next.txt');
    assert.deepEqual(f.view().uploadQueue.map(item => item.name), ['tail.txt']);
  } finally { f.session.dispose(); }
});

test('a collision after upload completion hides the old success and removing the last queued item unlocks navigation', t => {
  const f = fixture();
  t.after(() => f.session.dispose());
  f.list('/home', [remoteFile('taken.txt')]);
  f.session.uploadMany(['a.txt', 'taken.txt', 'next.txt'].map(name => new File([], name)));
  f.list('/home', [remoteFile('taken.txt')]);
  f.emit({ type: 'fileEvent', action: 'confirm', id: 1, fileNum: 0, skip: false });
  f.emit({ type: 'fileEvent', action: 'done', id: 1, fileNum: 1 });
  f.list('/home', [remoteFile('a.txt'), remoteFile('taken.txt')]);
  assert.equal(f.view().transfer, null);
  assert.equal(f.view().uploadConflict, 'taken.txt');
  assert.equal(f.view().uploadQueue[0].name, 'next.txt');
  f.session.removeQueuedUpload(f.view().uploadQueue[0].id);
  assert.equal(f.view().uploadConflict, undefined);
  assert.equal(f.view().error, null);
  f.session.uploadMany([new File([], 'taken.txt')]);
  assert.match(f.view().error!, /taken\.txt/);
  assert.equal(f.view().uploadConflict, undefined);
  f.session.goUp();
  assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'list', path: '/', includeHidden: false });
});

test('a host reporting an occupied name after preflight never overwrites it or starts the next file', t => {
  const f = fixture();
  t.after(() => f.session.dispose());
  f.list('/tmp', []);
  f.session.uploadMany([new File([], 'first'), new File([], 'second')]);
  f.list('/tmp', []);
  f.emit({ type: 'fileEvent', action: 'confirm', id: 1, fileNum: 0, skip: true });
  assert.deepEqual(f.sent.map(command => command.action), ['list', 'upload', 'cancel']);
  assert.equal(f.view().uploadConflict, 'first');
  assert.equal(f.view().uploadQueue[0].name, 'second');
  f.session.clearUploadQueue();
  f.session.skipUploadConflict();
  assert.equal(f.view().uploadConflict, undefined);
  assert.equal(f.view().error, null);
  assert.equal(f.sent.length, 3);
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
    const late = f.currentSocket().onmessage!;
    f.session.cancel();
    assert.equal(f.view().uploadBusy, false);
    assert.deepEqual(f.view().uploadQueue, []);
    assert.equal(f.view().phase, 'connecting');
    f.accept();
    f.list('/home/test', []);
    assert.equal(f.view().loading, true);
    assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'list', path: '/home/test/sub', includeHidden: false });
    f.list('/home/test/sub', []);
    assert.equal(f.view().loading, false);

    // Appending files during an active upload queues them and clearUploadQueue does not cancel the active upload.
    f.session.uploadMany([new File([], 'active.txt')]);
    late(new MessageEvent('message', { data: JSON.stringify({
      type: 'fileEvent', action: 'directory', id: 0, path: '/home/test/sub', entries: [],
    }) }));
    assert.equal(f.sent.filter(c => c.action === 'upload').length, 0);
    f.list('/home/test/sub', []);
    assert.equal(f.view().transfer?.status, 'active');
    f.session.uploadMany([new File([], 'extra.txt')]);
    assert.deepEqual(f.view().uploadQueue.map(item => item.name), ['extra.txt']);
    f.session.clearUploadQueue();
    assert.deepEqual(f.view().uploadQueue, []);
    assert.equal(f.view().transfer?.status, 'active');
  } finally { f.session.dispose(); }
});

test('manual retry reopens the last folder only after matching the original peer', t => {
  const f = fixture();
  t.after(() => f.session.dispose());
  f.list('/home/test/docs', [remoteFile('contract')]);
  f.emit({ type: 'status', state: 'closed' });
  f.session.retry();
  f.accept();
  f.list('/home/test', [remoteFile('home')]);
  assert.equal(f.view().loading, true);
  assert.equal(f.view().canUpload, false);
  assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'list', path: '/home/test/docs', includeHidden: false });
  f.list('/home/test/docs', [remoteFile('contract')]);
  assert.equal(f.view().path, '/home/test/docs');
  assert.equal(f.view().entries[0].name, 'contract');
  assert.equal(f.view().canUpload, true);
  assert.equal(f.view().error, null);

  f.emit({ type: 'status', state: 'closed' });
  f.session.retry();
  f.emit({ type: 'peer', fileTransferSession: true, fileTransferAllowed: true, platform: 'Linux', username: 'other', version: '1.5.3' });
  f.emit({ type: 'status', state: 'live' });
  f.list('/other', []);
  assert.equal(f.sent.length, 1);
  assert.equal(f.view().path, '/other');
  assert.match(f.view().error!, /account changed/);
});

test('a missing or redirected folder falls back to the default directory with a warning', t => {
  for (const redirected of [false, true]) {
    const f = fixture();
    t.after(() => f.session.dispose());
    f.list('/home/test/docs', []);
    f.emit({ type: 'status', state: 'closed' });
    f.session.retry();
    f.accept();
    f.list('/home/test', [remoteFile('home')]);
    if (redirected) f.list('/other', []);
    else f.emit({ type: 'fileEvent', action: 'error', id: 0, fileNum: 0, message: 'Permission denied' });
    assert.equal(f.view().path, '/home/test');
    assert.equal(f.view().entries[0].name, 'home');
    assert.equal(f.view().loading, false);
    assert.match(f.view().error!, /default folder/);
  }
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

test('stage drops wait for confirmation if the file connection opens under a different account', t => {
  const f = fixture('Linux', '1.5.3', false);
  t.after(() => f.session.dispose());
  const desktopPeer = { platform: 'Linux', hostname: 'host', username: 'first' };
  f.session.start(() => ({ ...f.open(), desktopPeer }), [new File([], 'report.txt')]);
  f.emit({ type: 'peer', ...desktopPeer, username: 'second', fileTransferSession: true, version: '1.5.3' });
  f.emit({ type: 'status', state: 'live' });
  f.list('/home/second', []);
  assert.equal(f.view().deferredUploadCount, 1);
  assert.match(f.view().error ?? '', /account changed/);
  assert.equal(f.sent.length, 0);
  f.session.confirmDeferredUploads();
  assert.deepEqual(f.sent.at(-1), { type: 'fileCommand', action: 'list', path: '/home/second', includeHidden: true });
});

test('stage drops at the Windows drive picker wait for a confirmed destination', t => {
  const f = fixture('Windows', '1.5.3', false);
  t.after(() => f.session.dispose());
  f.session.start(f.open, [new File([], 'report.txt')]);
  f.accept();
  f.list('', [{ ...remoteFile('D:'), kind: 'drive' }]);
  f.session.confirmDeferredUploads();
  assert.equal(f.view().deferredUploadCount, 1);
  assert.equal(f.sent.length, 0);
  f.session.openDirectory(f.view().entries[0]);
  f.list('D:\\', []);
  assert.equal(f.view().deferredUploadCount, 1);
  assert.equal(f.sent.length, 1);
  f.session.confirmDeferredUploads();
  f.session.confirmDeferredUploads();
  assert.equal(f.view().deferredUploadCount, 0);
  f.list('D:\\', []);
  const upload = f.sent.at(-1);
  assert.ok(upload?.action === 'upload' && upload.path === 'D:\\report.txt');
});

test('a desktop file login can replace a rejected password and keep dropped files pending', t => {
  const f = fixture('Linux', '1.5.3', false);
  t.after(() => f.session.dispose());
  f.session.start(() => {
    const login = f.open();
    login.request.password = 'old';
    login.request.token = 'expired';
    login.desktopPeer = { platform: 'Linux', hostname: 'host', username: 'user' };
    delete login.onCredentialError;
    return login;
  }, [new File([], 'report.txt')]);
  f.connect();
  f.emit({ type: 'error', stage: 'admission', code: 'GATEWAY_TOKEN_INVALID', detail: 'Invalid token' });
  assert.equal(f.view().credentialRequired, 'token');
  f.session.retry();
  f.connect();
  assert.equal(f.logins.at(-1)?.token, undefined);
  f.emit({ type: 'error', message: 'Wrong password' });
  assert.equal(f.view().credentialRequired, 'password');
  f.session.retry();
  assert.equal(f.view().phase, 'error');
  f.session.retry('new');
  f.connect();
  assert.equal(f.logins.at(-1)?.password, 'new');
  assert.equal(f.logins.at(-1)?.token, undefined);
  f.accept();
  f.list('/home', []);
  assert.equal(f.view().phase, 'ready');
  assert.equal(f.view().deferredUploadCount, 1);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.authEvents, ['token-rejected']);
});

test('stage drops survive failed connections without automatically uploading on retry', t => {
  const f = fixture('Linux', '1.5.3', false);
  t.after(() => f.session.dispose());
  f.session.start(f.open, [new File([], 'report.txt')]);
  f.emit({ type: 'status', state: 'closed' });
  assert.equal(f.view().deferredUploadCount, 1);
  f.session.retry();
  f.accept();
  f.list('/home', []);
  assert.equal(f.view().deferredUploadCount, 1);
  f.session.cancelDeferredUploads();
  f.session.confirmDeferredUploads();
  assert.equal(f.view().deferredUploadCount, 0);
  assert.equal(f.sent.length, 0);
});

test('a drop on an old host refuses upload and leaves downloads available', t => {
  const f = fixture('Linux', '1.1.9', false);
  t.after(() => f.session.dispose());
  f.session.start(f.open, [new File([], 'report.txt')]);
  f.accept();
  f.list('/home', [remoteFile('readme')]);
  assert.equal(f.view().deferredUploadCount, 0);
  assert.equal(f.view().uploadUnavailableReason, 'version');
  f.session.download(f.view().entries[0]);
  assert.deepEqual(f.sent.map(command => command.action), ['download']);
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

function mockBrowserLifecycle(t: TestContext, initialOnline = true) {
  let online = initialOnline;
  const winListeners = new Map<string, Set<EventListener>>();
  const docListeners = new Map<string, Set<EventListener>>();
  const fakeWindow = {
    addEventListener(type: string, listener: EventListener) {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      winListeners.get(type)?.delete(listener);
    },
  };
  const fakeDocument = {
    visibilityState: 'visible',
    addEventListener(type: string, listener: EventListener) {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      docListeners.get(type)?.delete(listener);
    },
  };
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDocument });
  Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => online });
  t.after(() => {
    if (origWindow) Object.defineProperty(globalThis, 'window', origWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (origDocument) Object.defineProperty(globalThis, 'document', origDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    if (origOnLine) Object.defineProperty(Navigator.prototype, 'onLine', origOnLine);
    else Reflect.deleteProperty(Navigator.prototype, 'onLine');
  });
  return {
    setOnline(next: boolean) { online = next; },
    listenerCount() {
      let total = 0;
      for (const set of winListeners.values()) total += set.size;
      for (const set of docListeners.values()) total += set.size;
      return total;
    },
  };
}

test('dispose clears localWriteTimer, reconnect timer, and listeners even when cancel returns early', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const browser = mockBrowserLifecycle(t, true);

  for (const stage of ['finishing', 'after'] as const) {
    const f = fixture();
    let closed = 0;
    const origClose = f.currentSocket().close;
    f.currentSocket().close = () => { closed++; origClose(); };

    f.list('/tmp', []);
    f.session.upload(new File([], `check-${stage}.txt`));
    f.list('/tmp', []);
    f.emit({ type: 'fileEvent', action: 'confirm', id: 1, fileNum: 0, skip: false });
    if (stage === 'after') {
      f.emit({ type: 'fileEvent', action: 'done', id: 1, fileNum: 1 });
    }
    // Simulate lingering localWriteTimer and reconnect state across an early-return boundary.
    const internal = f.session as unknown as {
      localWriteTimer?: ReturnType<typeof setTimeout>;
      reconnectTimer?: ReturnType<typeof setTimeout>;
      scheduleReconnect(): void;
      clearReconnect(): void;
    };
    let leakedWriteFired = false;
    let leakedReconnectFired = false;
    internal.localWriteTimer = setTimeout(() => { leakedWriteFired = true; }, 1000);
    internal.scheduleReconnect();
    clearTimeout(internal.reconnectTimer);
    internal.reconnectTimer = setTimeout(() => { leakedReconnectFired = true; }, 1000);
    assert.ok(browser.listenerCount() > 0, `${stage}: listeners should be registered`);
    const viewsBeforeDispose = f.view();

    f.session.dispose();
    assert.equal(closed, 1, `${stage}: socket should close on dispose`);
    assert.equal(browser.listenerCount(), 0, `${stage}: listeners must be removed on dispose`);
    assert.equal(f.sent.some(cmd => cmd.action === 'cancel'), false, `${stage}: must not send cancel`);

    t.mock.timers.tick(200_000);
    assert.equal(leakedWriteFired, false, `${stage}: localWriteTimer must be cleared on dispose`);
    assert.equal(leakedReconnectFired, false, `${stage}: reconnectTimer must be cleared on dispose`);
    assert.equal(f.view(), viewsBeforeDispose, `${stage}: no late timeout view updates after dispose`);
  }
});

test('resumeDownload and resumeDownloadAfterGatewayAuth share online/offline resume semantics', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const browser = mockBrowserLifecycle(t, true);

  // Offline resumeDownloadAfterGatewayAuth clears token requirement and schedules auto-resume.
  const tokenFlow = partialDownload();
  t.after(() => tokenFlow.session.dispose());
  tokenFlow.drop();
  await checkpointReady();
  tokenFlow.session.resumeDownload();
  tokenFlow.connect();
  tokenFlow.emit({ type: 'error', stage: 'admission', code: 'GATEWAY_TOKEN_INVALID', detail: 'Invalid token' });
  assert.equal(tokenFlow.view().credentialRequired, 'token');
  assert.equal(tokenFlow.view().autoResuming, false);

  browser.setOnline(false);
  tokenFlow.session.resumeDownloadAfterGatewayAuth();
  assert.equal(tokenFlow.view().credentialRequired, undefined);
  assert.equal(tokenFlow.view().autoResuming, true);
  assert.equal(tokenFlow.view().retryIn, 'offline');
  assert.ok(browser.listenerCount() > 0);

  // Switching back online allows immediate resume on resumeDownloadAfterGatewayAuth.
  browser.setOnline(true);
  tokenFlow.session.resumeDownloadAfterGatewayAuth();
  assert.equal(tokenFlow.view().phase, 'connecting');
  tokenFlow.accept();
  tokenFlow.list('/tmp', []);
  assert.equal(tokenFlow.sent.at(-1)?.action, 'download');
  tokenFlow.manifest(2);
  tokenFlow.digest(2);
  assert.equal(tokenFlow.sent.at(-1)?.action, 'confirm');

  // Password requirement is NOT cleared by resumeDownloadAfterGatewayAuth, and resumeDownload requires a value.
  const passwordFlow = partialDownload();
  t.after(() => passwordFlow.session.dispose());
  passwordFlow.drop();
  await checkpointReady();
  passwordFlow.session.resumeDownload();
  passwordFlow.emit({ type: 'error', message: 'Wrong password' });
  assert.equal(passwordFlow.view().credentialRequired, 'password');

  passwordFlow.session.resumeDownload();
  assert.equal(passwordFlow.view().phase, 'error');
  assert.equal(passwordFlow.view().credentialRequired, 'password');

  browser.setOnline(false);
  passwordFlow.session.resumeDownloadAfterGatewayAuth();
  assert.equal(passwordFlow.view().credentialRequired, 'password');
  assert.equal(passwordFlow.view().autoResuming, true);

  passwordFlow.session.resumeDownload('fresh-password');
  assert.equal(passwordFlow.view().credentialRequired, undefined);
  assert.equal(passwordFlow.view().autoResuming, true);
  browser.setOnline(true);
  passwordFlow.session.resumeDownload();
  passwordFlow.connect();
  assert.equal(passwordFlow.logins.at(-1)?.password, 'fresh-password');
});

test('dispose clears real localWriteTimer armed while saving a paused download', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = partialDownload();
  f.session.pauseDownload();
  assert.equal(f.view().transfer?.saving, true);
  const viewBeforeDispose = f.view();

  f.session.dispose();
  const viewAfterDispose = f.view();
  t.mock.timers.tick(200_000);
  // After dispose, the 120s local write timeout must not fire or overwrite the cancelled state.
  assert.equal(f.view(), viewAfterDispose);
  assert.equal(f.view().error, null);
  assert.equal(f.view().transfer?.status, 'cancelled');
  assert.notEqual(f.view(), viewBeforeDispose);
});

test('restartDownload refuses stale credentials and retries once fresh password or gateway auth is supplied', () => {
  const f = partialDownload();
  f.manifest(1);
  f.emit({ type: 'fileEvent', action: 'error', id: 1, fileNum: 0, message: 'read failed' });
  assert.equal(f.view().canRestartDownload, true);
  // Desktop sessions without onCredentialError keep credentialRequired in place.
  const openWithoutHandler: OpenFileConnection = () => ({ ...f.open(), onCredentialError: undefined });
  f.session.start(openWithoutHandler);
  f.connect();
  f.emit({ type: 'error', stage: 'login', code: 'PASSWORD_INVALID', detail: 'Wrong password' });
  assert.equal(f.view().credentialRequired, 'password');
  assert.equal(f.view().canRestartDownload, true);

  const countBefore = f.logins.length;
  f.session.restartDownload();
  f.session.restartDownloadAfterGatewayAuth();
  assert.equal(f.logins.length, countBefore);

  f.session.restartDownload('fresh-pw');
  f.connect();
  assert.equal(f.logins.at(-1)?.password, 'fresh-pw');
  assert.equal(f.view().credentialRequired, undefined);

  f.emit({ type: 'error', stage: 'admission', code: 'GATEWAY_TOKEN_INVALID', detail: 'Bad token' });
  assert.equal(f.view().credentialRequired, 'token');
  const tokenCountBefore = f.logins.length;
  f.session.restartDownload('ignored');
  assert.equal(f.logins.length, tokenCountBefore);

  f.session.restartDownloadAfterGatewayAuth();
  f.connect();
  assert.equal(f.logins.length, tokenCountBefore + 1);
  assert.equal(f.view().credentialRequired, undefined);
  f.session.dispose();
});

test('completed download URL preserves idle disconnects while surfacing reconnect errors and permission denials', () => {
  const f = partialDownload('1.5.3', 'abcdefgh', 8);
  f.done(1);
  const url = f.view().transfer!.downloadUrl!;
  // Idle disconnect while ready stays silent.
  f.emit({ type: 'status', state: 'closed' });
  assert.equal(f.view().phase, 'disconnected');
  assert.equal(f.view().error, null);
  assert.equal(f.view().transfer?.downloadUrl, url);

  // Reconnect failure during connecting surfaces the real error while retaining the saved URL.
  f.session.retry();
  f.connect();
  f.emit({ type: 'status', state: 'error', stage: 'transport', code: 'PEER_OFFLINE', detail: 'Peer offline' });
  assert.equal(f.view().phase, 'error');
  assert.ok(f.view().error);
  assert.equal(f.view().transfer?.downloadUrl, url);

  // Revoking access also surfaces the denial error instead of silent disconnect.
  f.session.retry();
  f.connect();
  f.emit({ type: 'peer', fileTransferSession: true, fileTransferAllowed: false, platform: 'Linux', version: '1.5.3' });
  assert.equal(f.view().phase, 'error');
  assert.ok(f.view().error);
  assert.equal(f.view().transfer?.downloadUrl, url);
  f.session.dispose();
});

test('starting while access is blocked retains openConnection so retry works once access is restored', () => {
  let attempts = 0;
  let socket: { readyState: number; onmessage: null; onopen: (() => void) | null; close: () => void; send: () => void };
  let current = initialFileView;
  const session = new FileTransferSession('en', view => { current = view; });
  const open: OpenFileConnection = () => {
    attempts++;
    socket = { readyState: WebSocket.OPEN, onmessage: null, onopen: null, close() {}, send() {} };
    return {
      socket: socket as unknown as WebSocket,
      request: {
        type: 'connect', fileTransfer: true, fileFlowControl: true, mode: 'id',
        codecs: { reported: false, vp8: false, vp9: false, av1: false, h264: false, h265: false },
      },
    };
  };
  session.start(open, undefined, true);
  assert.equal(attempts, 0);
  assert.equal(current.phase, 'error');

  session.setAccessBlocked(false);
  session.retry();
  assert.equal(attempts, 1);
  assert.equal(current.phase, 'connecting');
  session.dispose();
});

test('file transfer accepts v-prefixed and suffixed RustDesk versions for modern uploads and resume', t => {
  const f = fixture();
  t.after(() => f.session.dispose());
  f.emit({ type: 'peer', fileTransferSession: true, fileTransferAllowed: true, platform: 'Linux', version: 'v1.4.2-beta+1' });
  f.emit({ type: 'status', state: 'live' });
  f.list('/tmp', []);
  assert.equal(f.view().canUpload, true);
  assert.equal((f.session as unknown as { supportsResume: boolean }).supportsResume, true);
});

test('file transfer ignores credential invalidation on pre-login refusals and live-session errors', t => {
  const f = partialDownload();
  t.after(() => f.session.dispose());
  f.drop();
  f.session.retry();
  f.connect();
  f.emit({ type: 'status', state: 'error', stage: 'rendezvous', code: 'PASSWORD_INVALID', detail: 'Wrong Password' });
  assert.equal(f.view().credentialRequired, undefined);
  assert.equal(f.authEvents.includes('token-rejected'), false);

  const live = partialDownload();
  t.after(() => live.session.dispose());
  live.emit({ type: 'status', state: 'error', stage: 'session', code: 'PASSWORD_INVALID', detail: 'Wrong Password' });
  assert.equal(live.view().credentialRequired, undefined);
  assert.equal(live.authEvents.includes('token-rejected'), false);

  const token = partialDownload();
  t.after(() => token.session.dispose());
  token.emit({ type: 'status', state: 'error', stage: 'admission', code: 'GATEWAY_TOKEN_INVALID', detail: 'Invalid token' });
  assert.equal(token.view().credentialRequired, undefined);
  assert.equal(token.authEvents.includes('token-rejected'), false);
});
