import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { build } from 'vite';
import { launchChrome } from './chromeReady.mjs';
import { connectCdp } from './browserHarness.mjs';

// Use real production HTML, service workers, CacheStorage and Chromium
// navigation. The fixture changes build metadata and entry/lazy URLs without
// needing three expensive deployments in the browser suite.
test('refresh prefers the live page, retains open windows and falls back to a complete offline build', { timeout: 60_000 }, async t => {
  // The earlier shared Vite dev-server suites can leave this environment set
  // to development. This fixture must build the production PWA entry.
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rd-refresh-'));
  let chrome;
  let server;
  try {
    await build({ logLevel: 'error', build: { outDir: dir, emptyOutDir: true } });
    const initial = JSON.parse(await readFile(path.join(dir, 'version.json'), 'utf8'));
    const html = await readFile(path.join(dir, 'index.html'), 'utf8');
    const sw = await readFile(path.join(dir, 'sw.js'), 'utf8');
    const revision = sw.match(/const CACHE_NAME = .*?([a-f0-9]{64})/)[1];
    const entrySource = await readFile(path.join(dir, '/assets/index-' + initial.build + '.js'), 'utf8');
    const originalTime = new Date(initial.builtAt).toISOString();
    assert.ok(entrySource.includes(originalTime), 'The entry embeds its actual build time');
    const integrity = source => 'sha256-' + createHash('sha256').update(source).digest('base64');
    const lazy = sw.match(/\/assets\/SessionFiles-[\w-]+\.js/)[0];
    const releases = [
      initial,
      { ...initial, build: 'RebuildB', builtAt: initial.builtAt + 1 },
      { ...initial, build: 'RebuildC', version: '0.1.0', builtAt: initial.builtAt + 2 },
    ];
    const files = releases.map((release, i) => {
      const entry = '/assets/index-' + release.build + '.js';
      const panel = i ? '/assets/SessionFiles-' + release.build + '.js' : lazy;
      const entryBody = entrySource.replaceAll(originalTime, new Date(release.builtAt).toISOString());
      return {
        entry, panel, entryBody,
        html: html.replaceAll(initial.build, release.build).replaceAll(String(initial.builtAt), String(release.builtAt))
          .replace(integrity(entrySource), integrity(entryBody)),
        sw: sw.replace(JSON.stringify(initial), JSON.stringify(release)).replaceAll(initial.build, release.build)
          .replaceAll(lazy, panel).replace(revision, i ? createHash('sha256').update(release.build).digest('hex') : revision)
          .replace(integrity(entrySource), integrity(entryBody)),
      };
    });
    const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
      '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp' };
    let current = 0;
    let staleMetadata = false;
    let missing = false;
    const throwingEntry = 'throw new Error("Startup failed")';
    const stalled = [];
    let pageError = false;
    let missingStyle = false;
    let manifestOnly = false;
    let workerDownloads = 0;
    const requests = [];
    server = createServer(async (req, res) => {
      const route = new URL(req.url, 'http://localhost').pathname;
      requests.push([current, route]);
      const release = releases[staleMetadata ? 0 : current];
      const file = files[current];
      try {
        if (route === '/api/health') {
          // A static deployment serves version.json instead of gateway headers.
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
            ...(!manifestOnly && { 'X-RustDesk-Client': release.build, 'X-RustDesk-Client-Time': String(release.builtAt),
              'X-RustDesk-Client-Version': release.version }) });
          return res.end(JSON.stringify({ authRequired: false, webRtcEnabled: false }));
        }
        if (route === '/' && missing === 'execution') {
          res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
          return res.end(file.html.replace(integrity(file.entryBody), integrity(throwingEntry)));
        }
        if (route === '/' && missingStyle) {
          res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
          return res.end(file.html.replace(/href="\/assets\/[^"]+\.css"/, 'href="/assets/unavailable.css"'));
        }
        if (route === '/' && pageError) {
          res.writeHead(503);
          return res.end('Unavailable');
        }
        if (route === '/sw.js') workerDownloads++;
        if ([files[0].entry, files[0].panel].includes(route) && route !== file.entry && route !== file.panel) {
          res.writeHead(404);
          return res.end('Old asset removed');
        }
        if (missing && route === file.entry) {
          if (missing === 'truncated' || missing === 'execution') {
            res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
            return res.end(missing === 'truncated' ? 'const broken = ' : throwingEntry);
          }
          if (missing === 'body') {
            const body = Buffer.from(file.entryBody);
            res.writeHead(200, { 'Content-Type': 'text/javascript', 'Content-Length': body.length });
            res.flushHeaders();
            res.write(body.subarray(0, 128));
            stalled.push(() => res.end(body.subarray(128)));
            return;
          }
          res.writeHead(503);
          return res.end('Unavailable');
        }
        const body = route === '/' ? file.html : route === '/version.json' ? JSON.stringify(release) :
          route === '/sw.js' ? file.sw : route === file.entry ? file.entryBody : await readFile(path.join(dir,
            route === file.panel ? lazy : route));
        res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': mime[path.extname(route)] ??
          (route === '/' ? 'text/html' : 'application/octet-stream') });
        res.end(body);
      } catch {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    chrome = await launchChrome();
    const open = async () => {
      const tab = await (await fetch('http://127.0.0.1:' + chrome.port + '/json/new?about:blank', { method: 'PUT' })).json();
      const socket = new WebSocket(tab.webSocketDebuggerUrl);
      const { cdp } = await connectCdp(socket);
      async function evaluate(expression) {
        const value = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (value.exceptionDetails) throw new Error(value.exceptionDetails.text);
        return value.result.value;
      }
      async function until(expression, ms = 16_000) {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          try { if (await evaluate(expression)) return; } catch { /* During navigation. */ }
          await delay(100);
        }
        assert.fail('Navigation did not settle: ' + expression + '; ' + JSON.stringify(await evaluate(`(async()=>({
          body: document.body.innerText.slice(0,200), entry:document.querySelector('script[type=module]')?.getAttribute('src'),
          shells:await caches.keys(), installing:(await navigator.serviceWorker.getRegistration())?.installing?.state,
          selected:await (await caches.match('/selected-shell',{cacheName:'rd-web-selection'}))?.text(),
        }))()`)) + '; requests=' + JSON.stringify(requests.slice(-60)));
      }
      const isBuild = i => `document.querySelector('script[type=module]')?.getAttribute('src') === '${files[i].entry}' && !!document.querySelector('[data-testid=connection-panel]')`;
      await cdp('Page.enable');
      await cdp('Network.enable');
      await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
        Object.defineProperty(navigator,'standalone',{value:true});
        window.__refreshNavigation = Math.random();
      ` });
      await cdp('Page.navigate', { url: origin + '/' });
      await until('!!document.querySelector("[data-testid=connection-panel]") && !!navigator.serviceWorker.controller');
      return {
        evaluate, until, cdp, isBuild,
        async waitForOfflineBuild(i) {
          await until(`caches.keys().then(async names => {
            for (const cacheName of names.filter(name => name.startsWith('rd-web-shell-'))) {
              const marker = await caches.match('/.rd-shell-state', { cacheName });
              if (marker?.headers.get('X-RD-Release-Build') === '${releases[i].build}' && await marker.text() === 'active') return true;
            }
          })`);
        },
        async refresh(i) {
          await cdp('Page.bringToFront');
          const before = await evaluate('window.__refreshNavigation');
          await cdp('Page.reload', { ignoreCache: false });
          await until(`window.__refreshNavigation !== ${before} && (${isBuild(i)})`);
        },
        async close() {
          socket.close();
          await fetch('http://127.0.0.1:' + chrome.port + '/json/close/' + tab.id);
        },
      };
    };
    const tab = await open();
    await tab.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await tab.evaluate("localStorage.setItem('rd_web_locale','en'); localStorage.setItem('rd_web_theme','light')");
    await tab.refresh(0);
    assert.equal(await tab.evaluate("document.querySelector('[data-testid=refresh-tip]')"), null, 'Ordinary refresh does not show a tip');
    const old = await open();
    assert.ok(await old.evaluate(old.isBuild(0)));
    const oldNavigation = await old.evaluate('window.__refreshNavigation');
    await old.evaluate("localStorage.setItem('rd-refresh-test-retained','sentinel')");
    current = 1;
    await tab.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 740, deviceScaleFactor: 1, mobile: true });
    await tab.cdp('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } });
    await tab.evaluate("localStorage.setItem('rd_web_locale','zh'); localStorage.setItem('rd_web_theme','dark')");
    staleMetadata = true;
    await tab.refresh(1);
    staleMetadata = false;
    await tab.waitForOfflineBuild(1);
    assert.equal(await old.evaluate('window.__refreshNavigation'), oldNavigation, 'new worker must not reload another window');
    assert.ok(await old.evaluate(old.isBuild(0)));
    assert.ok(await old.evaluate(`fetch('${files[0].panel}').then(r => r.ok && /javascript/.test(r.headers.get('content-type')))`),
      'old lazy panel remains available despite the origin replacing its filename');
    // Even with both cache slots occupied, the live page can open immediately.
    current = 2;
    await tab.refresh(2);
    assert.ok(await old.evaluate(old.isBuild(0)));
    assert.ok(await old.evaluate(`fetch('${files[0].panel}').then(r => r.ok)`));
    pageError = true;
    await tab.refresh(1);
    pageError = false;
    missingStyle = true;
    await tab.refresh(1);
    missingStyle = false;
    for (missing of ['truncated', 'execution']) {
      const start = requests.length;
      await tab.refresh(1);
      assert.ok(requests.slice(start).some(([, route]) => route === files[2].entry), missing);
      assert.equal(await old.evaluate('window.__refreshNavigation'), oldNavigation, 'fallback leaves other windows alone');
    }
    missing = true;
    await old.close();
    await tab.refresh(1);
    missing = 'body';
    const stalledAt = Date.now();
    await tab.refresh(1);
    assert.ok(stalled.length, 'The entry body must stall after the headers');
    assert.ok(Date.now() - stalledAt < 16_000, 'A hung new resource must not hang startup');
    missing = false;
    const fallbackNavigation = await tab.evaluate('window.__refreshNavigation');
    for (const finish of stalled) finish();
    await tab.until('navigator.serviceWorker.getRegistration().then(r => !r?.installing)');
    await delay(500);
    assert.equal(await tab.evaluate('window.__refreshNavigation'), fallbackNavigation,
      'a successful late download must never reload the already-mounted fallback');
    assert.ok(await tab.evaluate(tab.isBuild(1)));
    manifestOnly = true;
    await tab.refresh(2);
    await tab.waitForOfflineBuild(2);
    assert.equal(await tab.evaluate("document.querySelector('[data-testid=refresh-tip]')"), null, 'A normal newer-build refresh has no tip');
    assert.equal(await tab.evaluate("localStorage.getItem('rd-refresh-test-retained')"), 'sentinel');
    staleMetadata = true;
    const before = Date.now();
    await tab.refresh(2);
    assert.ok(Date.now() - before < 8_000, 'already-current navigation must not wait for the install deadline');
    staleMetadata = false;
    const latestAt = Date.now();
    await tab.refresh(2);
    assert.ok(Date.now() - latestAt < 8_000, 'Current build should open without a startup wait');
    await tab.close();
    const reopened = await open();
    assert.ok(await reopened.evaluate(reopened.isBuild(2)));
    assert.ok(!requests.some(([, route]) => route === '/version.json'), 'Navigation does not need a separate version probe');
    const priorDownloads = workerDownloads;
    pageError = true;
    await reopened.cdp('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await reopened.until('!navigator.onLine');
    await reopened.refresh(2);
    assert.ok(await reopened.evaluate("localStorage.getItem('rd-refresh-test-retained') === 'sentinel'"));
    assert.equal(workerDownloads, priorDownloads, 'offline navigation must not poll the server');
    await reopened.close();
  } finally {
    await chrome?.close();
    server?.closeAllConnections();
    server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
