import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { FILE_BLOCK_BYTES, decodeFileEvent, fileCommandMessages } from '../shared/fileTransfer.ts';
import { decodeMessage, encodeMessage } from '../shared/protos.ts';
import type { HostMessage } from '../shared/protoTypes.ts';

const wire = (message: HostMessage) => decodeMessage(encodeMessage(message));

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
  const block = { type: 'fileEvent', action: 'block', id: 2, fileNum: 0, data };
  assert.deepEqual(decodeFileEvent(wire(upload)), block);
  const compressed = (data: Uint8Array) => wire({ file_response: { block: { id: 2, data, compressed: true } } });
  assert.deepEqual(decodeFileEvent(compressed(zstdCompressSync(original))), block);
  assert.throws(() => decodeFileEvent(compressed(zstdCompressSync(Buffer.alloc(FILE_BLOCK_BYTES + 1)))));
  assert.throws(() => decodeFileEvent(compressed(Buffer.from([1, 2, 3]))));
  for (const bad of [data + 'AAAA', data.slice(1), data + '!', '']) {
    assert.throws(() => fileCommandMessages({ ...chunk, data: bad }));
  }
  assert.throws(() => fileCommandMessages({ ...chunk, id: 0 }));
  assert.throws(() => fileCommandMessages({ ...chunk, offset: -1 }));
});
