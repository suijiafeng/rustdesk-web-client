import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { after } from 'node:test';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { launchChrome } from './chromeReady.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// Node also exits successfully when --test-name-pattern matches zero tests.
let ranFixture = false;
if (process.env.RUSTDESK_TEST_FILTER) {
  after(() => assert.ok(ranFixture, 'No browser test matched: ' + process.env.RUSTDESK_TEST_FILTER));
}

export async function connectCdp(socket) {
  const requests = new Map();
  const exceptions = [];
  let sequence = 0;
  let failure;
  await new Promise((resolve, reject) => {
    function disconnect(error) {
      failure = error;
      reject(error);
      for (const pending of requests.values()) pending.reject(error);
      requests.clear();
    }
    socket.onopen = resolve;
    socket.onerror = () => disconnect(new Error('Chrome DevTools connection failed'));
    socket.onclose = event => disconnect(new Error(`Chrome DevTools connection closed (${event.code})`));
  });
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails);
    const pending = requests.get(message.id);
    if (!pending) return;
    requests.delete(message.id);
    if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
    else pending.resolve(message.result);
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    if (socket.readyState !== WebSocket.OPEN) return reject(new Error('Chrome DevTools connection is not open'));
    const id = ++sequence;
    socket.send(JSON.stringify({ id, method, params }));
    requests.set(id, { resolve, reject });
  });
  return { cdp, exceptions };
}

export async function runBrowserFixture(fixturePath, {
  resultName = 'cspResult', chromeArgs = [], timeoutMs = 15000, configure, inspect,
} = {}) {
  ranFixture = true;
  const built = await build({
    configFile: path.join(root, 'vite.config.ts'),
    logLevel: 'error',
    build: { write: false, rollupOptions: { input: path.join(root, fixturePath) } },
  });
  const output = (Array.isArray(built) ? built[0] : built).output;
  const entry = output.find(item => item.type === 'chunk' && item.isEntry);
  assert.ok(entry, 'Vite must produce the browser fixture');
  const files = new Map(output.map(item => ['/' + item.fileName, item.type === 'chunk' ? item.code : item.source]));
  const styles = output.filter(item => item.fileName.endsWith('.css'))
    .map(item => `<link rel="stylesheet" href="/${item.fileName}">`).join('');
  const server = http.createServer((request, response) => {
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; connect-src 'self'");
    const resource = files.get(request.url);
    response.setHeader('Content-Type', resource ? request.url.endsWith('.css') ? 'text/css' : 'text/javascript' : 'text/html');
    response.end(resource ?? `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">${styles}<script type="module" src="/${entry.fileName}"></script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let chrome;
  let socket;
  try {
    chrome = await launchChrome(chromeArgs);
    const response = await fetch(`http://127.0.0.1:${chrome.port}/json/new?about:blank`, { method: 'PUT' });
    assert.ok(response.ok);
    const tab = await response.json();
    socket = new WebSocket(tab.webSocketDebuggerUrl);
    const { cdp, exceptions } = await connectCdp(socket);
    await cdp('Runtime.enable');
    await configure?.(cdp);
    await cdp('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    let result;
    for (let attempt = 0; attempt < Math.ceil(timeoutMs / 100); attempt++) {
      // Evaluation only observes results. All application code runs from an external module under CSP.
      const state = await cdp('Runtime.evaluate', { expression: `window[${JSON.stringify(resultName)}]`, returnByValue: true });
      result = state.result.value;
      if (result && result.status !== 'running') break;
      if (exceptions.length) break;
      await delay(100);
    }
    assert.deepEqual(exceptions, [], JSON.stringify(exceptions));
    assert.equal(result?.status, 'passed', JSON.stringify(result));
    await inspect?.(cdp, result);
    assert.deepEqual(exceptions, [], JSON.stringify(exceptions));
    return result;
  } finally {
    socket?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await chrome?.close();
  }
}
