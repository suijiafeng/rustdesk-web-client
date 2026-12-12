import test from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

test('screen wake lock throttles failures and releases stale grants', async () => {
  await runBrowserFixture('tests/fixtures/wakeLock.tsx', { resultName: 'wakeLockResult' });
});
