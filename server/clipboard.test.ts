import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { decodeClipboard, MAX_CLIPBOARD_BYTES } from '../shared/clipboard.ts';
import { clipboardTextError, isValidClipboardText } from '../shared/clipboardLimits.ts';
import { toHostMessage } from '../shared/control.ts';
import { ClipboardFormatValues, decodeMessage, encodeMessage } from '../shared/protos.ts';

test('clipboard validation counts UTF-8 bytes and rejects malformed text before encoding', () => {
  const full = '界'.repeat(Math.floor(MAX_CLIPBOARD_BYTES / 3)) + 'a';
  for (const text of ['', ' \t中文\r\n🙂', full, 'a'.repeat(MAX_CLIPBOARD_BYTES)]) {
    assert.equal(isValidClipboardText(text), true);
  }
  for (const value of [null, {}, 1, 'a\0b', '\ud800', '\udfff']) {
    assert.equal(clipboardTextError(value), 'clipInvalidText');
    assert.equal(isValidClipboardText(value), false);
  }
  for (const text of [full + 'a', 'a'.repeat(MAX_CLIPBOARD_BYTES + 1)]) {
    assert.equal(clipboardTextError(text), 'clipTooLarge');
    assert.equal(isValidClipboardText(text), false);
  }
});

test('clipboard preserves Unicode, line breaks, whitespace and empty text', () => {
  for (const text of ['', '\uFEFFfirst', '  中文\nsecond line\t🙂  ']) {
    const message = encodeMessage({ clipboard: { content: Buffer.from(text) } });
    assert.equal(decodeClipboard(decodeMessage(message).clipboard), text);
    assert.equal(decodeClipboard({ content: zstdCompressSync(Buffer.from(text)), compress: true }), text);
  }
  assert.equal(decodeClipboard(undefined), null);
  assert.equal(decodeClipboard({ compress: true }), null);
});

test('clipboard accepts a compressed RustDesk-sized long text', () => {
  const text = 'long text 中文\n'.repeat(8000);
  assert.equal(decodeClipboard({ content: zstdCompressSync(Buffer.from(text)), compress: true }), text);
});

test('clipboard ignores non-text formats even when the bytes are valid UTF-8', () => {
  const { ImagePng, ImageRgba, ImageSvg, Html, Rtf, Special } = ClipboardFormatValues;
  const content = Buffer.from('text');
  const compressed = zstdCompressSync(content);
  for (const format of [ImagePng, ImageRgba, ImageSvg, Html, Rtf, Special]) {
    assert.equal(decodeClipboard({ format, content }), null);
    assert.equal(decodeClipboard({ format, compress: true, content: compressed }), null);
  }
});

test('clipboard rejects oversized text, corrupt frames and concatenated frames', () => {
  const frame = zstdCompressSync(Buffer.from('hello'));
  assert.equal(decodeClipboard({ content: Buffer.alloc(MAX_CLIPBOARD_BYTES + 1) }), null);
  assert.equal(decodeClipboard({ content: zstdCompressSync(Buffer.alloc(MAX_CLIPBOARD_BYTES + 1)), compress: true }), null);
  assert.equal(decodeClipboard({ content: frame.subarray(0, frame.length - 1), compress: true }), null);
  assert.equal(decodeClipboard({ content: Buffer.concat([frame, frame]), compress: true }), null);
});

test('toHostMessage preserves explicit text clears and enforces the UTF-8 byte limit', () => {
  const full = '🙂'.repeat(MAX_CLIPBOARD_BYTES / 4);
  for (const text of ['', full]) {
    const clipboard = toHostMessage({ type: 'clipboard', text })?.clipboard;
    assert.deepEqual(clipboard?.content, Buffer.from(text));
    assert.equal(clipboard?.format ?? 0, ClipboardFormatValues.Text);
  }
  assert.equal(toHostMessage({ type: 'clipboard', text: full + 'x' }), null);
  assert.equal(toHostMessage({ type: 'clipboard', text: '\ud800' }), null);
  assert.equal(toHostMessage({ type: 'clipboard', text: 'a\0b' }), null);
});
