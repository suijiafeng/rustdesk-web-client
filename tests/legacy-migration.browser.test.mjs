import assert from 'node:assert/strict';
import test from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

test('deferred legacy import restores settings, a favorite and its credential through both home layouts', async () => {
  const result = await runBrowserFixture('tests/fixtures/legacyMigration.tsx', {
    resultName: 'legacyMigrationResult',
    chromeArgs: ['--window-size=1280,900'],
  });
  assert.ok(result.checks >= 15);
});
