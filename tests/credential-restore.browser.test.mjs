import assert from 'node:assert/strict';
import test from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

test('encrypted vault migrates credentials across tabs and remembers new passwords only when unlocked', async () => {
  const result = await runBrowserFixture('tests/fixtures/credentialRestore.tsx', {
    resultName: 'credentialRestoreResult',
    chromeArgs: ['--disable-popup-blocking'],
  });
  assert.ok(result.checks >= 51);
});
