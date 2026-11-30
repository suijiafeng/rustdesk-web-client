import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function waitForChromeDebugPort(profile, chrome, {
  attempts = 150, read = readFile, pause = () => delay(100),
} = {}) {
  let launchError;
  const onError = error => { launchError = error; };
  chrome.on('error', onError);
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (launchError) throw launchError;
      if (chrome.exitCode !== null || chrome.signalCode !== null) {
        throw new Error(`Chrome exited before publishing its debugging port (${chrome.exitCode ?? chrome.signalCode}).`);
      }
      let data;
      try {
        data = await read(portFile, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      // Chrome may create this file before finishing the write. Wait for a
      // complete first line, not just a successful read or a partial number.
      const firstLine = data?.match(/^([1-9]\d{0,4})\r?\n/);
      if (firstLine && Number(firstLine[1]) <= 65535) return Number(firstLine[1]);
      if (attempt + 1 < attempts) await pause();
    }
    throw new Error('Chrome did not publish a valid debugging port; check the CHROME_BIN setting.');
  } finally {
    chrome.off('error', onError);
  }
}
