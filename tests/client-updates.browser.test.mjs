import test from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

test('web and PWA updates auto-apply only when idle, survive dismissal in About, and follow the next build', async t => {
  // The shared Vite dev server can leave NODE_ENV=development in the browser
  // runner. This fixture needs the production-only initPwa branch in its bundle.
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  await runBrowserFixture('tests/fixtures/clientUpdates.tsx', {
    resultName: 'updatesResult',
    timeoutMs: 40_000,
    configure: async cdp => {
      await cdp('Page.bringToFront');
      await cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
    },
  });
});


test('manual version feedback and long release labels fit mobile light and dark themes', async t => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  for (const width of [320, 390]) for (const theme of ['light', 'dark']) {
    await runBrowserFixture('tests/fixtures/clientUpdates.tsx', {
      resultName: 'updatesResult',
      timeoutMs: 15_000,
      configure: async cdp => {
        await cdp('Page.bringToFront');
        await cdp('Page.enable');
        await cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'window.manualUpdateTheme = ' + JSON.stringify(theme) });
        await cdp('Emulation.setDeviceMetricsOverride', { width, height: 740, deviceScaleFactor: 1, mobile: true });
        await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
      },
    });
  }
});
