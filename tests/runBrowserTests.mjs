import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { createServer } from 'vite';
import { chooseBrowserTest } from './browserMenu.mjs';
import { launchChrome } from './chromeReady.mjs';

const suffix = '.browser.test.mjs';
const suites = (await readdir('tests')).filter(file => file.endsWith(suffix)).sort()
  .map(file => file.slice(0, -suffix.length));
const options = await chooseBrowserTest(suites, process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exit(1);
});
if (!options) process.exit(0);
const { suite, match, headed, delayMs } = options;

async function run(name, environment = {}) {
  const args = ['--test', '--test-timeout=60000'];
  if (match) args.push('--test-name-pattern=' + match);
  const child = spawn(process.execPath, [...args, 'tests/' + name + suffix], {
    stdio: 'inherit',
    env: {
      ...process.env, ...environment,
      RUSTDESK_BROWSER_HEADED: headed ? '1' : '0',
      RUSTDESK_BROWSER_DELAY_MS: String(delayMs),
      RUSTDESK_TEST_FILTER: match,
    },
  });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error(`${name} failed with exit code ${code}`);
}

// These two suites share Vite and Chrome. Other fixtures own their own server and profile.
const shared = ['session-toolbar', 'connection-setup'].filter(name => !suite || name === suite);
if (shared.length) {
  let vite;
  let chrome;
  try {
    vite = await createServer({ server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false }, logLevel: 'error' });
    await vite.listen();
    chrome = await launchChrome([], { headed });
    const environment = { APP_URL: `http://127.0.0.1:${vite.httpServer.address().port}/`, CDP_URL: `http://127.0.0.1:${chrome.port}` };
    for (const name of shared) await run(name, environment);
  } finally {
    await Promise.all([chrome?.close(), vite?.close()]);
  }
}

for (const name of suite ? [suite] : suites) {
  if (!shared.includes(name)) await run(name);
}
