import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

async function runDirectWss(webRtcOptIn) {
  const result = await runBrowserFixture('tests/fixtures/directWss.tsx', {
    resultName: 'directWssResult',
    configure: async cdp => {
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      if (webRtcOptIn) {
        // Desktop reconnect intentionally waits for focus, even in a visible tab.
        await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
        await cdp('Page.enable');
        await cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'window.testWebRtcFallback = true' });
      }
    },
  });
  assert.equal(result.offers, webRtcOptIn ? 2 : 0, 'Only desktop startup and a network change should negotiate WebRTC');
}

test('static direct WSS uses independent file sessions from home, desktop toolbar and drag-and-drop', async () => {
  await runDirectWss(false);
});

test('a desktop reuses its WSS fallback for files and reconnects until the network changes', async () => {
  await runDirectWss(true);
});
