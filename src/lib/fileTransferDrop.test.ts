import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_CLIPBOARD_IMAGE_BYTES } from '../../shared/clipboardLimits.ts';
import { extractDroppedFiles, extractPastedFiles, hasDraggedFiles } from './fileTransferDrop.ts';

test('hasDraggedFiles detects Files type and ignores non-file drags', () => {
  assert.equal(hasDraggedFiles({ types: ['Files'] }), true);
  assert.equal(hasDraggedFiles({ types: ['text/plain', 'Files'] }), true);
  assert.equal(hasDraggedFiles({ types: ['text/plain'] }), false);
  assert.equal(hasDraggedFiles(null), false);
});

test('extractDroppedFiles filters out directories when items expose webkitGetAsEntry', () => {
  const a = new File(['hello'], 'a.txt');
  const b = new File(['world'], 'b.txt');
  const result = extractDroppedFiles({
    items: [
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }), getAsFile: () => a },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }), getAsFile: () => new File([], 'folder') },
      { kind: 'string', getAsFile: () => null },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }), getAsFile: () => b },
    ],
  });
  assert.deepEqual(result.files, [a, b]);
  assert.equal(result.skippedDirectories, 1);
});

test('extractDroppedFiles falls back to dataTransfer.files when items are absent', () => {
  const f = new File(['data'], 'doc.pdf');
  const result = extractDroppedFiles({ files: [f] });
  assert.deepEqual(result.files, [f]);
  assert.equal(result.skippedDirectories, 0);
});

test('extractPastedFiles returns files including screenshots when preferImageClipboard is false', () => {
  const screenshot = new File(['png'], 'image.png', { type: 'image/png' });
  const result = extractPastedFiles({ types: ['Files'], files: [screenshot] });
  assert.deepEqual(result.files, [screenshot]);
  assert.equal(result.skippedDirectories, 0);
});

test('extractPastedFiles keeps screenshots and copied web images on clipboard when preferImageClipboard is true', () => {
  const screenshot = new File(['png'], 'image.png', { type: 'image/png' });
  assert.deepEqual(
    extractPastedFiles({ types: ['Files'], files: [screenshot] }, { preferImageClipboard: true }),
    { files: [], skippedDirectories: 0 },
  );

  const webImage = new File(['jpg'], 'banner.jpg', { type: 'image/jpeg' });
  assert.deepEqual(
    extractPastedFiles({ types: ['text/html', 'Files'], files: [webImage] }, { preferImageClipboard: true }),
    { files: [], skippedDirectories: 0 },
  );
});

test('extractPastedFiles uploads disk files, named images without html, oversized images, and multi-file copies', () => {
  const doc = new File(['pdf'], 'report.pdf', { type: 'application/pdf' });
  assert.deepEqual(
    extractPastedFiles({ types: ['text/plain', 'Files'], files: [doc] }, { preferImageClipboard: true }),
    { files: [doc], skippedDirectories: 0 },
  );

  const diskImage = new File(['png'], 'diagram.png', { type: 'image/png' });
  assert.deepEqual(
    extractPastedFiles({ types: ['text/plain', 'Files'], files: [diskImage] }, { preferImageClipboard: true }),
    { files: [diskImage], skippedDirectories: 0 },
  );

  const oversized = new File([new Uint8Array(MAX_CLIPBOARD_IMAGE_BYTES + 1)], 'image.png', { type: 'image/png' });
  assert.deepEqual(
    extractPastedFiles({ types: ['Files'], files: [oversized] }, { preferImageClipboard: true }),
    { files: [oversized], skippedDirectories: 0 },
  );

  const a = new File(['1'], 'image.png', { type: 'image/png' });
  const b = new File(['2'], 'photo.png', { type: 'image/png' });
  assert.deepEqual(
    extractPastedFiles({ types: ['Files'], files: [a, b] }, { preferImageClipboard: true }),
    { files: [a, b], skippedDirectories: 0 },
  );
});
