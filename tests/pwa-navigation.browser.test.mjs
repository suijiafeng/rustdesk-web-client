import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
test('refresh loads a complete newer timestamp, retains live windows and falls back offline', { timeout: 60_000 }, async t => {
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
        html: html.replaceAll(initial.build, release.build).replaceAll(String(initial.builtAt), String(release.builtAt)),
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
    let stalled;
    let finishStalled;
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
        if (route === '/sw.js') workerDownloads++;
        if ([files[0].entry, files[0].panel].includes(route) && route !== file.entry && route !== file.panel) {
          res.writeHead(404);
          return res.end('Old asset removed');
        }
        if (missing && route === file.entry) {
          if (missing === 'body') {
            const body = Buffer.from(file.entryBody);
            res.writeHead(200, { 'Content-Type': 'text/javascript', 'Content-Length': body.length });
            res.flushHeaders();
            res.write(body.subarray(0, 128));
            stalled = res;
            finishStalled = () => res.end(body.subarray(128));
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
        async refresh(i) {
          await cdp('Page.bringToFront');
          const before = await evaluate('window.__refreshNavigation');
          await cdp('Page.reload', { ignoreCache: false });
          await until(`window.__refreshNavigation !== ${before} && (${isBuild(i)})`);
        },
        async manualRefresh(i, expected, screenshot) {
          await cdp('Page.bringToFront');
          const before = await evaluate('window.__refreshNavigation');
          const click = async id => {
            const selector = `document.querySelector('[data-testid="${id}"]')`;
            await until(`${selector} && !${selector}.disabled`);
            const point = await evaluate(`(() => {
              const element = ${selector}; element.scrollIntoView({ block: 'center' });
              const r = element.getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            })()`);
            await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
            await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
          };
          await click('mobile-open-settings');
          await click('settings-tab-about');
          await click('about-pwa-refresh-btn');
          await until(`window.__refreshNavigation !== ${before} && (${isBuild(i)})`);
          const tip = "document.querySelector('[data-testid=refresh-tip]')";
          await until(`${tip}?.textContent === '${expected}'`);
          assert.equal(await evaluate("sessionStorage.getItem('rd_web_manual_refresh')"), null, 'Manual feedback is consumed by the final document');
          const geometry = await evaluate(`(() => {
            const tip = ${tip}, region = tip.closest('.stage-notices'), panel = document.querySelector('[data-testid=connection-panel]');
            const r = tip.getBoundingClientRect();
            return { x:r.x,right:r.right, width:innerWidth, bottom:r.bottom, height:innerHeight,
              safeBottom:parseFloat(getComputedStyle(document.querySelector('.stage')).getPropertyValue('--view-bottom')) || 0,
              position:getComputedStyle(region).position,
              pointer:getComputedStyle(region).pointerEvents, body:JSON.stringify(panel.getBoundingClientRect()) };
          })()`);
          assert.equal(geometry.position, 'absolute');
          assert.equal(geometry.pointer, 'none');
          assert.ok(geometry.x >= 0 && geometry.right <= geometry.width);
          assert.ok(geometry.bottom <= geometry.height - geometry.safeBottom - 16, 'The feedback respects the bottom safe area');
          if (screenshot && process.env.RUSTDESK_UX_SCREENSHOT_DIR) {
            await until("!document.getElementById('app-splash')");
            await mkdir(process.env.RUSTDESK_UX_SCREENSHOT_DIR, { recursive: true });
            const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
            await writeFile(path.join(process.env.RUSTDESK_UX_SCREENSHOT_DIR, screenshot), Buffer.from(data, 'base64'));
          }
          await until(`!${tip}`, 3500);
          assert.equal(await evaluate("JSON.stringify(document.querySelector('[data-testid=connection-panel]').getBoundingClientRect())"), geometry.body,
            'The floating tip must not reserve or shift page space');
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
    await tab.manualRefresh(0, 'Page refreshed', 'refresh-tip-desktop-light.png');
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
    await tab.manualRefresh(1, '版本已更新', 'refresh-tip-mobile-dark.png');
    assert.equal(await old.evaluate('window.__refreshNavigation'), oldNavigation, 'new worker must not reload another window');
    assert.ok(await old.evaluate(old.isBuild(0)));
    assert.ok(await old.evaluate(`fetch('${files[0].panel}').then(r => r.ok && /javascript/.test(r.headers.get('content-type')))`),
      'old lazy panel remains available despite the origin replacing its filename');
    // Both cache slots are in use; a third build cannot evict the old window.
    current = 2;
    await tab.refresh(1);
    assert.ok(await old.evaluate(old.isBuild(0)));
    assert.ok(await old.evaluate(`fetch('${files[0].panel}').then(r => r.ok)`));
    await old.close();
    missing = true;
    await tab.manualRefresh(1, '页面已刷新');
    missing = 'body';
    const stalledAt = Date.now();
    await tab.refresh(1);
    assert.ok(stalled, 'The actual HTTP response body must have stalled during installation');
    assert.ok(Date.now() - stalledAt < 16_000, 'A hung new resource must not hang startup');
    missing = false;
    const fallbackNavigation = await tab.evaluate('window.__refreshNavigation');
    finishStalled();
    await tab.until('navigator.serviceWorker.getRegistration().then(r => !r?.installing)');
    await delay(500);
    assert.equal(await tab.evaluate('window.__refreshNavigation'), fallbackNavigation,
      'a successful late download must never reload the already-mounted fallback');
    assert.ok(await tab.evaluate(tab.isBuild(1)));
    manifestOnly = true;
    await tab.refresh(2);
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
    const priorDownloads = workerDownloads;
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
