import { test } from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

test('static direct WSS uses independent file sessions from home, desktop menu and drag-and-drop', async () => {
  await runBrowserFixture('tests/fixtures/directWss.tsx', {
    resultName: 'directWssResult',
    configure: cdp => cdp('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 800, deviceScaleFactor: 1, mobile: false,
    }),
  });
});
