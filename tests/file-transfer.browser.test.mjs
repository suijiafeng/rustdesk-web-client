import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBrowserFixture } from './browserHarness.mjs';

for (const [device, width, height, mobile] of [
  ['desktop', 1280, 800, false],
  ['portrait phone', 390, 844, true],
  ['landscape phone', 844, 390, true],
]) {
  test('file upload and download from the live session on ' + device, async () => {
    await runBrowserFixture('tests/fixtures/fileTransfer.tsx', {
      resultName: 'fileResult',
      configure: async cdp => {
        await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
        if (mobile) await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      },
    });
  });
}

test('a file download completes on its authenticated channel when the desktop connection drops', async () => {
  const result = await runBrowserFixture('tests/fixtures/fileTransfer.tsx', {
    resultName: 'fileResult',
    configure: async cdp => {
      await cdp('Page.enable');
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'window.dropDesktopDuringDownload = true' });
    },
  });
  assert.equal(result.desktopClosed, true);
});

test('large downloads stage verified data on disk and release temporary files', async () => {
  await runBrowserFixture('tests/fixtures/downloadStorage.ts', { resultName: 'storageResult' });
});
