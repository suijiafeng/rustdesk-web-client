import assert from 'node:assert/strict';
import test from 'node:test';
import { extractDroppedFiles, hasDraggedFiles } from './fileTransferDrop.ts';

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
