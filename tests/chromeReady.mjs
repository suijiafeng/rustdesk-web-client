import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const chromePath = process.env.CHROME_BIN || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');

class ChromeStartupTimeout extends Error {}

export async function waitForChromeDebugPort(profile, chrome, {
  attempts = 150, read = readFile, pause = () => delay(100),
} = {}) {
  let launchError;
  let stderr = '';
  let announcedPort;
  const onData = chunk => {
    // Chrome can announce the endpoint on stderr before the profile file is visible.
    stderr = (stderr + chunk).slice(-4096);
    const match = stderr.match(/DevTools listening on ws:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})\/devtools\/browser\//);
    if (match && Number(match[1]) <= 65535) announcedPort = Number(match[1]);
  };
  const onError = error => { launchError = error; };
  chrome.on('error', onError);
  chrome.stderr?.on('data', onData);
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let attempt = 0; attempt < attempts; attempt++) {
      let data;
      try {
        data = await read(portFile, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (launchError) throw launchError;
      if (chrome.exitCode !== null || chrome.signalCode !== null) {
        throw new Error(`Chrome exited before publishing its debugging port (${chrome.exitCode ?? chrome.signalCode}).`);
      }
      if (announcedPort) return announcedPort;
      // Chrome may create this file before finishing the write. Wait for a
      // complete first line, not just a successful read or a partial number.
      const firstLine = data?.match(/^([1-9]\d{0,4})\r?\n/);
      if (firstLine && Number(firstLine[1]) <= 65535) return Number(firstLine[1]);
      if (attempt + 1 < attempts) await pause();
    }
    throw new ChromeStartupTimeout(`Chrome did not publish a valid debugging port after ${attempts} checks (${chromePath}).`);
  } catch (error) {
    if (stderr.trim()) error.message += `\nChrome stderr:\n${stderr.trim()}`;
    throw error;
  } finally {
    chrome.off('error', onError);
    chrome.stderr?.off('data', onData);
    chrome.stderr?.resume();
  }
}

async function closeChrome(chrome, profile) {
  try {
    if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
      const exited = once(chrome, 'exit');
      chrome.kill('SIGTERM');
      const deadline = setTimeout(() => chrome.kill('SIGKILL'), 5_000);
      try { await exited; } finally { clearTimeout(deadline); }
    }
  } finally {
    // Chrome's updater can inherit stderr and keep Node alive after Chrome exits.
    chrome?.stderr?.destroy();
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export async function launchChrome(args = [], {
  start = spawn, retries = process.env.CI ? 1 : 0, headed = process.env.RUSTDESK_BROWSER_HEADED === '1', ...waitOptions
} = {}) {
  for (let attempt = 0; ; attempt++) {
    const profile = await mkdtemp(path.join(os.tmpdir(), 'rd-browser-'));
    let chrome;
    try {
      chrome = start(chromePath, [
        ...(headed ? [
          '--window-size=1440,960', '--window-position=10,20', '--mute-audio',
          '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
          '--disable-backgrounding-occluded-windows',
        ] : ['--headless']),
        '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        ...(process.env.CI && process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
        '--remote-debugging-port=0', `--user-data-dir=${profile}`, ...args, 'about:blank',
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      const port = await waitForChromeDebugPort(profile, chrome, waitOptions);
      return { port, close: () => closeChrome(chrome, profile) };
    } catch (error) {
      await closeChrome(chrome, profile);
      if (!(error instanceof ChromeStartupTimeout) || attempt >= retries) throw error;
      console.warn(`${error.message}\nRetrying Chrome with a fresh profile.`);
    }
  }
}
