import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync, zstdCompressSync } from 'node:zlib';
import {
  decodeClipboard,
  decodeClipboardImageBase64,
  decodeClipboardPayload,
  encodeRgbaToPng,
  MAX_CLIPBOARD_BYTES,
  MAX_CLIPBOARD_IMAGE_BYTES,
  parsePngDimensions,
  selectClipboardPayload,
} from '../shared/clipboard.ts';
import { toHostMessage } from '../shared/control.ts';
import { ClipboardFormatValues } from '../shared/protos.ts';

test('clipboard preserves Unicode, line breaks, whitespace and empty text', () => {
  for (const text of ['', '  中文\nsecond line\t🙂  ']) {
    assert.equal(decodeClipboard({ content: Buffer.from(text) }), text);
    assert.equal(decodeClipboard({ content: zstdCompressSync(Buffer.from(text)), compress: true }), text);
  }
});

test('clipboard accepts a compressed RustDesk-sized long text', () => {
  const text = 'long text 中文\n'.repeat(8000);
  assert.equal(decodeClipboard({ content: zstdCompressSync(Buffer.from(text)), compress: true }), text);
});

test('clipboard rejects images, oversized text, corrupt frames and concatenated frames', () => {
  const frame = zstdCompressSync(Buffer.from('hello'));
  assert.equal(decodeClipboard({ format: 1, content: Buffer.from('image') }), null);
  assert.equal(decodeClipboard({ content: Buffer.alloc(MAX_CLIPBOARD_BYTES + 1) }), null);
  assert.equal(decodeClipboard({ content: zstdCompressSync(Buffer.alloc(MAX_CLIPBOARD_BYTES + 1)), compress: true }), null);
  assert.equal(decodeClipboard({ content: frame.subarray(0, frame.length - 1), compress: true }), null);
  assert.equal(decodeClipboard({ content: Buffer.concat([frame, frame]), compress: true }), null);
});

test('clipboard decodes raw and zstd-compressed PNG images and rejects invalid payloads', () => {
  const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
  const png = encodeRgbaToPng(rgba, 2, 2, deflateSync);
  assert.ok(png, 'encodeRgbaToPng must produce a valid PNG');
  assert.deepEqual(parsePngDimensions(png), { width: 2, height: 2 });

  const decodedRaw = decodeClipboardPayload({ format: ClipboardFormatValues.ImagePng, content: png });
  assert.deepEqual(decodedRaw, {
    kind: 'image',
    image: Buffer.from(png).toString('base64'),
    width: 2,
    height: 2,
  });

  const decodedCompressed = decodeClipboardPayload({
    format: ClipboardFormatValues.ImagePng,
    compress: true,
    content: zstdCompressSync(png),
  });
  assert.deepEqual(decodedCompressed, decodedRaw);

  assert.equal(decodeClipboardPayload({ format: ClipboardFormatValues.ImagePng, content: Buffer.from('not-a-png') }), null);
  assert.equal(decodeClipboardPayload({ format: ClipboardFormatValues.ImagePng, content: Buffer.alloc(MAX_CLIPBOARD_IMAGE_BYTES + 1) }), null);
});

test('clipboard converts RGBA images (raw and zstd) to PNG with or without deflate', () => {
  const rgba = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255]);
  const withDeflate = decodeClipboardPayload(
    { format: ClipboardFormatValues.ImageRgba, width: 2, height: 1, content: zstdCompressSync(rgba), compress: true },
    deflateSync,
  );
  assert.equal(withDeflate?.kind, 'image');
  assert.equal(withDeflate?.width, 2);
  assert.equal(withDeflate?.height, 1);
  assert.deepEqual(parsePngDimensions(Buffer.from(withDeflate.image, 'base64')), { width: 2, height: 1 });

  const withoutDeflate = decodeClipboardPayload({
    format: ClipboardFormatValues.ImageRgba,
    width: 2,
    height: 1,
    content: rgba,
  });
  assert.equal(withoutDeflate?.kind, 'image');
  assert.deepEqual(parsePngDimensions(Buffer.from(withoutDeflate.image, 'base64')), { width: 2, height: 1 });

  // Mismatched RGBA dimensions must be rejected.
  assert.equal(
    decodeClipboardPayload({ format: ClipboardFormatValues.ImageRgba, width: 3, height: 1, content: rgba }, deflateSync),
    null,
  );
});

test('selectClipboardPayload prioritizes non-empty text, then ImagePng over ImageRgba, then empty text', () => {
  const rgba = new Uint8Array([255, 0, 0, 255]);
  const png = encodeRgbaToPng(rgba, 1, 1, deflateSync)!;
  const pngBase64 = Buffer.from(png).toString('base64');

  // HTML + ImageRgba + ImagePng -> chooses ImagePng directly
  const fromImages = selectClipboardPayload([
    { format: ClipboardFormatValues.Html, content: Buffer.from('<img/>') },
    { format: ClipboardFormatValues.ImageRgba, width: 1, height: 1, content: rgba },
    { format: ClipboardFormatValues.ImagePng, content: png },
  ]);
  assert.deepEqual(fromImages, { kind: 'image', image: pngBase64, width: 1, height: 1 });

  // Empty text + ImagePng -> chooses ImagePng
  const emptyTextAndImage = selectClipboardPayload([
    { format: ClipboardFormatValues.Text, content: Buffer.from('') },
    { format: ClipboardFormatValues.ImagePng, content: png },
  ]);
  assert.deepEqual(emptyTextAndImage, { kind: 'image', image: pngBase64, width: 1, height: 1 });

  // Non-empty text + ImagePng -> preserves text
  const textAndImage = selectClipboardPayload([
    { format: ClipboardFormatValues.ImagePng, content: png },
    { format: ClipboardFormatValues.Text, content: Buffer.from('caption') },
  ]);
  assert.deepEqual(textAndImage, { kind: 'text', text: 'caption' });
});

test('toHostMessage encodes client PNG clipboard messages and rejects invalid images', () => {
  const png = encodeRgbaToPng(new Uint8Array([1, 2, 3, 255]), 1, 1, deflateSync)!;
  const base64 = Buffer.from(png).toString('base64');

  assert.deepEqual(decodeClipboardImageBase64(base64), { bytes: Buffer.from(png), width: 1, height: 1 });
  assert.equal(decodeClipboardImageBase64(Buffer.from('not-a-png').toString('base64')), null);

  const hostMsg = toHostMessage({ type: 'clipboard', image: base64 });
  assert.equal(hostMsg?.clipboard?.format, ClipboardFormatValues.ImagePng);
  assert.equal(hostMsg?.clipboard?.compress, false);
  assert.equal(hostMsg?.clipboard?.width, 1);
  assert.equal(hostMsg?.clipboard?.height, 1);
  assert.deepEqual(hostMsg?.clipboard?.content, Buffer.from(png));

  assert.equal(toHostMessage({ type: 'clipboard', image: 'invalid' }), null);
});
