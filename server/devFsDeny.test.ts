import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { resolveConfig } from 'vite';
import { devFsDeny } from '../build/devFsDeny.ts';

test('devFsDeny preserves all Vite default deny patterns and appends private data rules', async () => {
  const defaults = await resolveConfig({ configFile: false, logLevel: 'silent' }, 'serve');
  const merged = devFsDeny();
  for (const pattern of defaults.server.fs.deny) {
    assert.ok(merged.includes(pattern), `Missing Vite default deny pattern: ${pattern}`);
  }
  assert.ok(merged.includes('.data'));
  assert.ok(merged.includes('**/.data/**'));

  const repoRoot = path.resolve(import.meta.dirname, '..');
  const project = await resolveConfig({ root: repoRoot, logLevel: 'silent' }, 'serve');
  for (const pattern of defaults.server.fs.deny) {
    assert.ok(project.server.fs.deny.includes(pattern), `Project config missing Vite default deny pattern: ${pattern}`);
  }
  assert.ok(project.server.fs.deny.includes('.data'));
  assert.ok(project.server.fs.deny.includes('**/.data/**'));

  const withExtra = devFsDeny(['/abs/store.json', '/abs/store.json.*', '.data']);
  assert.ok(withExtra.includes('/abs/store.json'));
  assert.ok(withExtra.includes('/abs/store.json.*'));
  assert.equal(new Set(withExtra).size, withExtra.length, 'devFsDeny should deduplicate entries');
});
