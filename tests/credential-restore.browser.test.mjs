import assert from 'node:assert/strict';
import test from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

test('encrypted vault migrates verified credentials and remembers new passwords only when unlocked', async () => {
  const result = await runBrowserFixture('tests/fixtures/credentialRestore.tsx', { resultName: 'credentialRestoreResult' });
  assert.ok(result.checks >= 47);
});
