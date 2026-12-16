import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { createServer } from 'vite';
import { launchChrome } from './chromeReady.mjs';

const sharedBrowserTests = ['session-toolbar.browser.test.mjs', 'connection-setup.browser.test.mjs'];
let vite;
let chrome;

async function run(file, environment = {}) {
  const child = spawn(process.execPath, ['--test', '--test-timeout=60000', `tests/${file}`], {
    stdio: 'inherit', env: { ...process.env, ...environment },
  });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error(`${file} failed with exit code ${code}`);
}

try {
  vite = await createServer({ server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false }, logLevel: 'error' });
  await vite.listen();
  chrome = await launchChrome();
  const environment = { APP_URL: `http://127.0.0.1:${vite.httpServer.address().port}/`, CDP_URL: `http://127.0.0.1:${chrome.port}` };
  for (const file of sharedBrowserTests) await run(file, environment);
} finally {
  await Promise.all([chrome?.close(), vite?.close()]);
}

// Each remaining fixture owns its own ephemeral server/profile. Run serially
// so constrained CI runners never launch several Chromium processes at once.
for (const file of (await readdir('tests')).filter(file => file.endsWith('.browser.test.mjs') && !sharedBrowserTests.includes(file)).sort()) {
  await run(file);
}
