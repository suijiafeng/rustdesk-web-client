import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBrowserFixture } from './browserHarness.mjs';

const desktop = { width: 1280, height: 800, mobile: false };
const delayMs = Number(process.env.RUSTDESK_BROWSER_DELAY_MS ?? 0);
// The longest path opens the mobile dock twice and pauses at nine actions.
const pauseMs = 9 * delayMs;

function fileTransferTest(title, { viewport, flags, language, resultName = 'fileResult', inspect }) {
  const timeout = Math.min(2_147_483_647, 60_000 + pauseMs);
  test(title, { timeout }, () => runBrowserFixture('tests/fixtures/fileTransfer.tsx', {
    resultName, inspect, timeoutMs: 15_000 + pauseMs,
    configure: async cdp => {
      // Chrome needs the Page domain enabled to run scripts on navigation.
      await cdp('Page.enable');
      if (language) {
        await cdp('Page.addScriptToEvaluateOnNewDocument', {
          source: `Object.defineProperty(navigator, 'language', { value: ${JSON.stringify(language)} })`,
        });
      }
      if (flags.filePanelFailure) {
        await cdp('Network.enable');
        await cdp('Network.setBlockedURLs', { urls: ['*SessionFiles-*.' + flags.filePanelFailure] });
      }
      if (viewport) {
        await cdp('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1 });
        if (viewport.mobile) await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      }
      await cdp('Page.addScriptToEvaluateOnNewDocument', {
        source: 'Object.assign(window, ' + JSON.stringify({ fileTestDelay: delayMs, ...flags }) + ')',
      });
    },
  }));
}

for (const asset of ['js', 'css', '*']) {
  fileTransferTest('reopening files recovers ' + (asset === '*' ? 'both assets' : 'panel ' + asset) + ' without interrupting the desktop', {
    viewport: desktop, flags: { filePanelFailure: asset },
    inspect: async cdp => {
      await cdp('Network.setBlockedURLs', { urls: [] });
      if (asset === 'js') {
        for (const [key, keyCode, modifiers] of [['Tab', 9, 0], ['Tab', 9, 8], ['Escape', 27, 0]]) {
          for (const type of ['keyDown', 'keyUp']) {
            await cdp('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: keyCode, modifiers });
          }
          if (key === 'Tab') {
            const focus = await cdp('Runtime.evaluate', {
              expression: 'document.activeElement === document.querySelector("[data-testid=lazy-load-error] button")',
            });
            assert.equal(focus.result.value, true, 'Tab must stay inside the load error');
          }
        }
      }
      const resumed = await cdp('Runtime.evaluate', {
        expression: 'window.reopenFilePanel()', awaitPromise: true, returnByValue: true,
      });
      assert.equal(resumed.exceptionDetails, undefined, resumed.exceptionDetails?.exception?.description);
      assert.equal(resumed.result.value, true);
    },
  });
}

for (const [device, viewport, language] of [
  ['desktop', desktop],
  ['portrait phone', { width: 390, height: 844, mobile: true }],
  ['landscape phone', { width: 844, height: 390, mobile: true }],
  ['small landscape phone', { width: 568, height: 320, mobile: true }],
  ['compact landscape phone', { width: 480, height: 320, mobile: true }],
  ['small portrait phone', { width: 320, height: 568, mobile: true }],
  ['touch tablet', { width: 768, height: 1024, mobile: true }, 'en-US'],
  ['touch tablet (Chinese)', { width: 768, height: 1024, mobile: true }, 'zh-CN'],
]) {
  fileTransferTest('file upload and download from the live session on ' + device, { viewport, language, flags: { fileBinary: device === 'desktop' } });
}

fileTransferTest('a file download completes on its authenticated channel when the desktop connection drops', {
  viewport: desktop, flags: { dropDesktopDuringDownload: true },
  inspect: (_, result) => assert.equal(result.desktopClosed, true),
});

fileTransferTest('screen lock hides file dialogs, preserves active transfers and resumes idle locking after completion or error', {
  flags: { fileScreenLock: true },
});

for (const [mode, title] of [
  ['cancel', 'cancelling gateway login on resume leaves the browser signed out'],
  ['retry', 'gateway login on resume handles lock, token rejection and network errors without losing progress'],
]) {
  fileTransferTest(title, { flags: { resumeGateway: mode } });
}

fileTransferTest('a changed password can be corrected on resume without losing progress or leaking desktop keys', {
  viewport: desktop, flags: { resumePassword: 'new' }, resultName: 'filePromptReady',
  inspect: async cdp => {
    const press = async (key, code, windowsVirtualKeyCode, text) => {
      const event = { key, code, windowsVirtualKeyCode };
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...event, text });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    };
    const waitFor = async expression => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const state = await cdp('Runtime.evaluate', { expression, returnByValue: true });
        if (state.result.value) return state.result.value;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail('Timed out waiting for ' + expression);
    };
    await press('Escape', 'Escape', 27);
    const prompt = await waitFor('window.filePromptReady.reopened || window.fileResult');
    assert.equal(prompt, true, JSON.stringify(prompt));
    for (const key of 'new') await press(key, 'Key' + key.toUpperCase(), key.toUpperCase().charCodeAt(0), key);
    await press('Enter', 'Enter', 13, String.fromCharCode(13));
    const result = await waitFor('window.fileResult');
    assert.equal(result.status, 'passed', JSON.stringify(result));
    assert.equal(result.desktopClosed, false);
  },
});

test('large downloads stage verified data on disk and release temporary files', async () => {
  await runBrowserFixture('tests/fixtures/downloadStorage.ts', { resultName: 'storageResult' });
});
