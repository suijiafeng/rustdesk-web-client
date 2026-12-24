import test from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

test('web and PWA updates wait for idle, survive dismissal in About, and follow the next build', async () => {
  await runBrowserFixture('tests/fixtures/clientUpdates.tsx', {
    resultName: 'updatesResult',
    configure: cdp => cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true }),
  });
});
