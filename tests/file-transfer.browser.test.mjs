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

test('screen lock hides file dialogs, preserves active transfers and resumes idle locking after completion or error', async () => {
  await runBrowserFixture('tests/fixtures/fileTransfer.tsx', {
    resultName: 'fileResult',
    configure: async cdp => {
      await cdp('Page.enable');
      await cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'window.fileScreenLock = true' });
    },
  });
});

for (const [mode, title] of [
  ['cancel', 'cancelling gateway login on resume leaves the browser signed out'],
  ['retry', 'gateway login on resume handles lock, token rejection and network errors without losing progress'],
]) {
  test(title, async () => {
    await runBrowserFixture('tests/fixtures/fileTransfer.tsx', {
      resultName: 'fileResult',
      configure: async cdp => {
        await cdp('Page.enable');
        await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `window.resumeGateway = '${mode}'` });
      },
    });
  });
}

test('a changed password can be corrected on resume without losing progress or leaking desktop keys', async () => {
  await runBrowserFixture('tests/fixtures/fileTransfer.tsx', {
    resultName: 'filePromptReady',
    configure: async cdp => {
      await cdp('Page.enable');
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'window.resumePassword = "new"' });
    },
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
});

test('large downloads stage verified data on disk and release temporary files', async () => {
  await runBrowserFixture('tests/fixtures/downloadStorage.ts', { resultName: 'storageResult' });
});
