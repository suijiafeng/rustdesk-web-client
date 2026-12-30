import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { sendFileCommand } from '../shared/fileSession.ts';
import { FILE_BLOCK_BYTES, decodeFileEvent, fileCommandMessages, type FileTransferCommand } from '../shared/fileTransfer.ts';
import { decodeMessage, encodeMessage } from '../shared/protos.ts';
import type { HostMessage } from '../shared/protoTypes.ts';

const wire = (message: HostMessage) => decodeMessage(encodeMessage(message));

test('file commands preserve host paths and distinguish directory roots from files', () => {
  const list = { type: 'fileCommand', action: 'list', includeHidden: true } as const;
  const download = { type: 'fileCommand', action: 'download', id: 1 } as const;
  for (const path of ['', '/', 'C:\\', 'D:/', 'D:///', '\\\\server\\share', '\\\\server\\share\\', '\\\\server\\\\share']) {
    const [message] = fileCommandMessages({ ...list, path }, 'Windows');
    assert.deepEqual(message.file_action?.read_dir, { path, include_hidden: true });
    assert.throws(() => fileCommandMessages({ ...download, path }, 'Windows'), /path/);
    assert.throws(() => fileCommandMessages({ type: 'fileCommand', action: 'upload', id: 1, path, size: 0, modified: 0 }, 'Windows'), /path/);
  }
  for (const [platform, path] of [
    ['Windows', '\\\\server\\share\\照片📷.jpg'], ['Windows', 'D:/docs/file.txt'],
    ['Windows', 'C:\\docs\\\\folder\\file.txt'], ['Windows', '\\\\server\\\\share\\\\file.txt'],
    ['Linux', '/home//user///a\\b.txt'],
    ['Linux', '/home/用户/a\\b.txt'], ['Linux', '/tmp/CON.txt'], ['macOS', '/.hidden'],
  ]) {
    const [message] = fileCommandMessages({ ...download, path }, platform);
    assert.equal(wire(message).file_action?.send?.path, path);
  }
});

test('a directory ending in repeated separators cannot be used as a file', () => {
  for (const [platform, path] of [
    ['Linux', '///'], ['Linux', '/home//user//'], ['Windows', 'C:/docs//'], ['Windows', '//server/share//dir//'],
  ]) {
    const [list] = fileCommandMessages({ type: 'fileCommand', action: 'list', path }, platform);
    assert.equal(list.file_action?.read_dir?.path, path);
    assert.throws(() => fileCommandMessages({ type: 'fileCommand', action: 'download', id: 1, path }, platform), /path/);
    assert.throws(() => fileCommandMessages({ type: 'fileCommand', action: 'upload', id: 1, path, size: 0, modified: 0 }, platform), /path/);
  }
});

test('all path-bearing file commands validate every remote path component', () => {
  for (const [platform, paths] of [
    ['Linux', ['relative/file', '/a/../b', '/a//..//b', '/./a', '/a\nb', '/a\0b', '/a\ud800', '/' + 'a'.repeat(32767)]],
    ['Windows', [
      'C:', 'C:relative', 'C:\\folder\\..\\a', 'C:/CON .txt/a', 'C:/a:stream', 'C:\\file.', '\\\\server',
      '///server/share/file', '//server///', '//server/share//../x', '\\\\?\\C:\\docs', '\\\\.\\pipe\\name',
      '\\Windows\\win.ini', '/foo.txt', '\\', '/foo',
    ]],
  ] as const) {
    for (const path of paths) {
      assert.throws(() => fileCommandMessages({ type: 'fileCommand', action: 'list', path }, platform), /path/);
      assert.throws(() => fileCommandMessages({ type: 'fileCommand', action: 'download', id: 1, path }, platform), /path/);
      assert.throws(() => fileCommandMessages({ type: 'fileCommand', action: 'upload', id: 1, path, size: 0, modified: 0 }, platform), /path/);
    }
  }
});

test('invalid file session commands report errors without host writes or activity callbacks', async () => {
  const conn = {
    fileTransferSession: true, peerInfo: { platform: 'Windows' },
    stream: { sendRaw: async () => assert.fail('invalid command reached the host') },
  };
  const ids: number[] = [];
  for (const command of [
    { action: 'list', path: '/', includeHidden: 'true' },
    { action: 'download', id: 2, path: '/home/aux.txt' },
    { action: 'finish', id: 3, data: 'AQ==' },
    { action: 'cancel', id: -1 },
    { action: 'unknown' },
  ]) {
    await sendFileCommand(conn, { type: 'fileCommand', ...command } as FileTransferCommand, event => {
      assert.equal(event.action, 'error');
      ids.push(event.id);
    }, () => assert.fail('invalid command counted as activity'));
  }
  assert.deepEqual(ids, [0, 2, 3, 0, 0]);
});

test('file transfer retains zero-valued confirmation oneofs and the host file protocol tags', () => {
  // RustDesk Message.file_action = 17, FileAction.send_confirm = 9,
  // FileTransferSendConfirmRequest.offset_blk = 4 (presence matters even at zero).
  const [confirm] = fileCommandMessages({ type: 'fileCommand', action: 'confirm', id: 1, skip: false });
  const encoded = encodeMessage(confirm);
  assert.deepEqual([...encoded], [0x8a, 1, 6, 0x4a, 4, 8, 1, 0x20, 0]);
  assert.deepEqual(decodeFileEvent(decodeMessage(encoded)), { type: 'fileEvent', action: 'confirm', id: 1, fileNum: 0, skip: false });
  assert.deepEqual(decodeFileEvent(wire({ file_action: { send_confirm: { id: 1, skip: false } } })), decodeFileEvent(decodeMessage(encoded)));
  assert.throws(() => decodeFileEvent(wire({ file_action: { send_confirm: { id: 1, offset_blk: 2 } } })));
  assert.equal(decodeFileEvent(wire({ misc: { close_reason: 'bye' } })), null);
});

test('download confirmation encodes exact uint32 byte offsets without rounding or wrapping', () => {
  const confirm = { type: 'fileCommand', action: 'confirm', id: 1, skip: false } as const;
  for (const offset of [0, 1, 800 * 1024 * 1024 - 65536, 0xffffffff]) {
    const [message] = fileCommandMessages({ ...confirm, offset });
    assert.equal(wire(message).file_action?.send_confirm?.offset_blk, offset);
  }
  for (const offset of [-1, 1.5, NaN, Infinity, 0x100000000]) {
    assert.throws(() => fileCommandMessages({ ...confirm, offset }));
  }
  assert.throws(() => fileCommandMessages({ ...confirm, skip: true, offset: 1 }));
});

test('single-file uploads advertise metadata and use an empty block to create a zero-byte file', () => {
  const [start, check] = fileCommandMessages({ type: 'fileCommand', action: 'upload', id: 2, path: 'C:\\测试\\空.txt', size: 0, modified: 1740000000 });
  const receive = wire(start).file_action?.receive;
  assert.equal(receive?.path, 'C:\\测试\\空.txt');
  assert.equal(receive?.files?.length, 1);
  assert.equal(receive?.files?.[0].name ?? '', '');
  assert.equal(receive?.files?.[0].modified_time, '1740000000');
  assert.deepEqual(decodeFileEvent(wire(check)), { type: 'fileEvent', action: 'digest', id: 2, fileNum: 0, size: 0, modified: 1740000000, upload: false });
  const finish = fileCommandMessages({ type: 'fileCommand', action: 'finish', id: 2 });
  assert.deepEqual(finish.map(m => wire(m).file_response?.union), ['block', 'done']);
  assert.equal(wire(fileCommandMessages({ type: 'fileCommand', action: 'cancel', id: 2 })[0]).file_action?.cancel?.id, 2);
});

test('file directory notifications preserve drives, links, the home directory and the single-file manifest', () => {
  const dir = wire({ file_response: { dir: { path: '/', entries: [
    { name: 'C:', entry_type: 3 }, { name: 'images' }, { name: 'shortcut', entry_type: 2 },
    { name: 'photo.jpg', entry_type: 4, size: '4294967299', is_hidden: true },
  ] } } });
  const event = decodeFileEvent(dir);
  assert.ok(event?.action === 'directory');
  assert.equal(event.id, 0);
  assert.equal(event.path, '/');
  assert.deepEqual(event.entries.map(e => e.kind), ['drive', 'directory', 'link', 'file']);
  assert.equal(event.entries[3].size, 4294967299);
  assert.equal(event.entries[3].hidden, true);
  assert.ok(wire(fileCommandMessages({ type: 'fileCommand', action: 'list', path: '' })[0]).file_action?.read_dir);
  assert.throws(() => decodeFileEvent(wire({ file_response: { dir: { entries: [{ size: '9007199254740992' }] } } })));
});

test('file data round-trips all byte values, bounds inflated data and rejects malformed chunks', () => {
  const original = Buffer.alloc(FILE_BLOCK_BYTES);
  for (let i = 0; i < original.length; i++) original[i] = i & 255;
  const data = original.toString('base64');
  const chunk = { type: 'fileCommand', action: 'block', id: 2, offset: 0, data } as const;
  const [upload] = fileCommandMessages(chunk);
  const [nativeUpload] = fileCommandMessages({ ...chunk, data: new Uint8Array(original) });
  assert.deepEqual(wire(nativeUpload), wire(upload));
  assert.throws(() => fileCommandMessages({ ...chunk, data: new Uint8Array(FILE_BLOCK_BYTES + 1) }));
  const block = { type: 'fileEvent', action: 'block', id: 2, fileNum: 0, data };
  assert.deepEqual(decodeFileEvent(wire(upload)), block);
  const compressed = (data: Uint8Array) => wire({ file_response: { block: { id: 2, data, compressed: true } } });
  assert.deepEqual(decodeFileEvent(compressed(zstdCompressSync(original))), block);
  assert.throws(() => decodeFileEvent(compressed(zstdCompressSync(Buffer.alloc(FILE_BLOCK_BYTES + 1)))));
  assert.throws(() => decodeFileEvent(compressed(Buffer.from([1, 2, 3]))));
  for (const bad of [data + 'AAAA', data.slice(1), data + '!', '', 'YQ', 'YQ= ', 'YR==', 'YWJ=', 'YQ==YQ==']) {
    assert.throws(() => fileCommandMessages({ ...chunk, data: bad }));
  }
  assert.throws(() => fileCommandMessages({ ...chunk, id: 0 }));
  assert.throws(() => fileCommandMessages({ ...chunk, offset: -1 }));
});
