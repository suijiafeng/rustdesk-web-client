import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { hash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { WebSocket } from 'ws';

const host = '127.0.0.1';

test('a stale shell recovers once before or after mount without interrupting a session', async () => {
  const source = await readFile('dist/client/theme-bootstrap.js', 'utf8');
  const page = 'https://gateway.example/remote?diag=1#settings';
  const updated = 'https://gateway.example/remote?diag=1&_rd_build=Current-1#settings';
  const retry = updated.replace('#settings', '&_rd_retry=123#settings');
  async function startup(build, { href = page, state, dialog = false, edited = false, missing, interacting, entry = 'Previous', controlled } = {}) {
    const window = { __rd: state && { state } };
    const changes = [];
    let check;
    let input;
    let pointer;
    let entryError;
    runInNewContext(source, {
      URL, AbortController, AbortSignal, setTimeout, clearTimeout, window, Date: { now: () => 123 },
      navigator: { language: 'zh-CN', serviceWorker: { controller: controlled } },
      location: { href, replace: url => changes.push(['navigate', url.href]) },
      history: { replaceState: (_state, _title, url) => changes.push(['restore', url.href]) },
      document: {
        documentElement: { dataset: {} },
        querySelector(selector) {
          if (selector.startsWith('script')) return {
            getAttribute: () => `/assets/index-${entry}.js`,
            addEventListener(name, listener) { if (name === 'error') entryError = listener; },
          };
          if (selector === 'dialog[open]' && dialog) return {};
          return null;
        },
        getElementById(id) {
          assert.equal(id, 'app-splash');
          return {
            style: {}, removeAttribute() {},
            replaceChildren(message, button) { changes.push(['error', message.textContent, button.textContent]); },
            append(button) { changes.push(['manual', button.textContent]); },
          };
        },
        createElement() { return { setAttribute() {}, addEventListener() {} }; },
        addEventListener(name, listener) {
          if (name === 'readystatechange') check = listener;
          if (name === 'input') input = listener;
          if (name === 'pointerdown') pointer = listener;
        },
      },
      fetch: async (url, options) => {
        if (url.startsWith('/version.json?')) {
          changes.push(['version', options.cache]);
          return Response.json({ build: missing });
        }
        changes.push([options.method, url]);
        if (!build) throw new TypeError('offline');
        return new Response('{}', { headers: { 'X-RustDesk-Client': build } });
      },
    });
    check();
    if (edited) input();
    if (interacting) pointer();
    await window.__rdStartupHealth?.response;
    if (missing) await entryError?.();
    return changes;
  }
  const probe = ['POST', '/api/health'];
  assert.deepEqual(await startup('Current-1'), [probe, ['navigate', updated]]);
  assert.deepEqual(await startup('Current-2', { href: updated }), [['restore', page], ['navigate', retry]]);
  assert.deepEqual(await startup('Current-2', { href: retry }), [['restore', page], probe]);
  assert.deepEqual(await startup('Current-1', { href: updated, entry: 'Current-1' }), [['restore', page], probe]);
  assert.deepEqual(await startup('Current-1', { state: 'idle' }), [probe, ['navigate', updated]]);
  assert.deepEqual(await startup('Current-1', { controlled: true }), [probe],
    'gateway health must not redirect a retained PWA shell to the latest build');
  for (const options of [{ state: 'connecting' }, { state: 'live' }, { dialog: true }, { state: 'idle', edited: true }, { interacting: true }]) {
    assert.deepEqual(await startup('Current-1', options), [probe]);
  }
  for (const build of ['Previous', 'invalid/version', null]) assert.deepEqual(await startup(build), [probe]);
  const versionProbe = ['version', 'no-store'];
  assert.deepEqual(await startup(null, { missing: 'Current-1' }), [probe, versionProbe, ['navigate', updated]]);
  const error = ['error', '页面加载失败，请检查网络后重试。', '重新加载'];
  assert.deepEqual(await startup('Current-1', { controlled: true, missing: 'Current-1' }),
    [probe, error, ['manual', '立即更新']], 'a lost entry cannot approve an update');
  assert.deepEqual(await startup(null, { missing: 'Current-1', href: updated, entry: 'Current-1' }),
    [['restore', page], probe, ['navigate', retry]]);
  assert.deepEqual(await startup(null, { missing: 'Current-1', href: retry }), [['restore', page], probe, error]);
  assert.deepEqual(await startup(null, { missing: 'invalid/version' }), [probe, versionProbe, error]);
});

async function localPort() {
  const probe = net.createServer();
  probe.listen(0, host);
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

function launch(port, token, extraEnv = {}) {
  const child = spawn(process.execPath, ['dist/server.js'], {
    // Isolate the smoke test from user/default gateway credentials and flags.
    env: {
      PATH: process.env.PATH, NODE_ENV: 'production', HOST: host, PORT: String(port),
      RENDER: 'false', DOTENV_CONFIG_PATH: os.devNull, RUSTDESK_ENABLE_WEBRTC: 'false', RUSTDESK_GATEWAY_TOKEN: token,
      RUSTDESK_ALLOWED_ORIGINS: `http://${host}:${port},http://localhost:*`,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', value => { logs += value; });
  return { child, closed: once(child, 'close'), logs: () => logs };
}

async function waitForHealth(origin, child, logs) {
  let health;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      health = await fetch(new URL('/api/health', origin), { signal: AbortSignal.timeout(1500) });
      break;
    } catch {
      await delay(100);
    }
  }
  assert.ok(health, `production gateway did not start: ${logs()}`);
  return health;
}

async function stopChild(child, closed) {
  if (child.exitCode === null) child.kill('SIGTERM');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 4_000);
  try { await closed; } finally { clearTimeout(timeout); }
}

test('the built production gateway serves a valid browser shell and health response on loopback', { timeout: 15000 }, async () => {
  const port = await localPort();
  const origin = `http://${host}:${port}`;
  const gatewayToken = randomBytes(32).toString('hex');
  const { child, closed, logs } = launch(port, gatewayToken);
  const get = (route, headers) => fetch(new URL(route, origin), { headers, signal: AbortSignal.timeout(1500) });
  const postStatus = (route, cookie, source = origin) => fetch(new URL(route, origin), {
    method: 'POST', headers: { Origin: source, ...(cookie && { Cookie: cookie }) }, signal: AbortSignal.timeout(1500),
  });
  try {
    const health = await waitForHealth(origin, child, logs);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    const healthData = await health.json();
    assert.deepEqual(healthData, {
      ok: true, service: 'rustdesk-web-gateway', authRequired: true, webRtcEnabled: false,
      supportsRelayPreference: true,
      supportsFileBinary: true,
    });
    const unauthStatus = await get('/api/auth/status');
    assert.equal(unauthStatus.status, 200);
    assert.equal(unauthStatus.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await unauthStatus.json(), { authRequired: true, authenticated: false, persistentSessionDays: 30 });
    const disabledIce = await postStatus('/api/webrtc/ice');
    assert.equal(disabledIce.status, 403);
    assert.deepEqual(await disabledIce.json(), { error: 'WebRTC is disabled' });
    for (const [route, expected] of [
      ['/api/health', healthData],
      ['/api/auth/status', { authRequired: true, authenticated: false, persistentSessionDays: 30 }],
    ]) {
      const result = await postStatus(route);
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('cache-control'), 'no-store');
      assert.equal(result.headers.get('cdn-cache-control'), 'no-store');
      assert.equal(result.headers.get('set-cookie'), null);
      assert.deepEqual(await result.json(), expected);
      const rejected = await postStatus(route, undefined, 'https://other.example');
      assert.equal(rejected.status, 403);
      assert.deepEqual(await rejected.json(), { error: 'Forbidden origin' });
    }

    // SSH forwarding can change the browser's local port without restarting the gateway.
    for (const [source, status] of [
      ['http://localhost:16666', 200], ['http://localhost:21120', 200],
      ['https://localhost:16666', 403], ['http://localhost.example:16666', 403],
    ]) {
      const response = await fetch(new URL('/api/auth/logout', origin), {
        method: 'POST', headers: { Origin: source }, signal: AbortSignal.timeout(1500),
      });
      assert.equal(response.status, status, source);
      await response.body?.cancel();
    }

    const postLogin = (body, cookie, contentType = 'application/json') => fetch(new URL('/api/auth/login', origin), {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': contentType, ...(cookie && { Cookie: cookie }) },
      body,
      signal: AbortSignal.timeout(1500),
    });
    const login = (token, cookie) => postLogin(JSON.stringify({ token }), cookie);
    for (const [body, status, contentType] of [
      ['[]', 400],
      [JSON.stringify({ token: [gatewayToken] }), 400],
      [JSON.stringify({ token: gatewayToken, remember: 'yes' }), 400],
      [JSON.stringify({ token: gatewayToken, username: 'unused' }), 400],
      [JSON.stringify({ token: gatewayToken.repeat(17) }), 400],
      [JSON.stringify({ token: gatewayToken.repeat(65) }), 413],
      [JSON.stringify({ token: gatewayToken }).slice(0, -1), 400],
      [JSON.stringify({ token: gatewayToken }), 415, 'text/plain'],
    ]) {
      const rejected = await postLogin(body, undefined, contentType);
      assert.equal(rejected.status, status);
      assert.equal(rejected.headers.get('set-cookie'), null);
      assert.equal(rejected.headers.get('cache-control'), 'no-store');
      const payload = await rejected.json();
      assert.equal(payload.code, 'INVALID_REQUEST');
      assert.equal(payload.stage, 'input');
      assert.equal(JSON.stringify(payload).includes(gatewayToken), false);
    }
    assert.equal(logs().includes(gatewayToken), false);
    assert.equal((await login(undefined)).status, 401);
    const badLogin = await login('wrong-token');
    assert.equal(badLogin.status, 401);
    assert.equal(badLogin.headers.get('set-cookie'), null);

    const goodLogin = await login(gatewayToken);
    assert.equal(goodLogin.status, 200);
    assert.deepEqual(await goodLogin.json(), { ok: true, authenticated: true });
    const setCookie = goodLogin.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /^rd_gateway_session=[A-Za-z0-9_-]+;/);
    assert.match(setCookie, /\bHttpOnly\b/);
    assert.match(setCookie, /\bSameSite=Strict\b/);
    assert.doesNotMatch(setCookie, /\bMax-Age=/);
    assert.equal(setCookie.includes(gatewayToken), false, 'Session cookie must be opaque and never contain raw token');
    const cookieHeader = setCookie.split(';')[0];

    const upgradeHeaders = {
      Connection: 'Upgrade', Upgrade: 'websocket',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'), 'Sec-WebSocket-Version': '13',
    };
    for (const [method, route, body = '', headers = {}] of [
      ['GET', '/api/health?unused=value'],
      ['GET', '/api/health', gatewayToken],
      ['GET', '/api/auth/status?unused=value'],
      ['GET', '/api/auth/status', gatewayToken],
      ['POST', '/api/health?unused=value'],
      ['POST', '/api/health', '{}'],
      ['POST', '/api/auth/status?unused=value'],
      ['POST', '/api/auth/status', '{}'],
      ['POST', '/api/auth/login?unused=value', JSON.stringify({ token: gatewayToken })],
      ['POST', '/api/webrtc/ice?unused=value', '{}'],
      ['POST', '/api/auth/logout?unused=value'],
      ['POST', '/api/auth/logout', gatewayToken],
      ['GET', '/ws?unused=value', '', upgradeHeaders],
      ['GET', '/ws/webrtc?unused=value', '', upgradeHeaders],
      ['GET', '/ws', gatewayToken, upgradeHeaders],
    ]) {
      // The HTTP client can exercise GET and Upgrade requests with an unexpected body.
      const req = request(new URL(route, origin), {
        method, signal: AbortSignal.timeout(1500),
        headers: { Origin: origin, Cookie: cookieHeader, 'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body), ...headers },
      });
      req.once('upgrade', (_res, socket) => socket.destroy());
      const response = once(req, 'response', { signal: AbortSignal.timeout(1500) });
      req.end(body);
      const [rejected] = await response;
      assert.equal(rejected.statusCode, 400, route);
      assert.equal(rejected.headers['set-cookie'], undefined);
      assert.equal(rejected.headers['cache-control'], 'no-store');
      const payload = await json(rejected);
      assert.equal(payload.code, 'INVALID_REQUEST');
      assert.equal(payload.stage, 'input');
      assert.equal(JSON.stringify(payload).includes(gatewayToken), false);
    }
    assert.equal(logs().includes(gatewayToken), false);
    const authStatus = await get('/api/auth/status', { Cookie: cookieHeader });
    assert.equal(authStatus.status, 200);
    assert.deepEqual(await authStatus.json(), { authRequired: true, authenticated: true, persistentSessionDays: 30 });
    const signedIn = await postStatus('/api/auth/status', cookieHeader);
    assert.equal(signedIn.headers.get('vary'), 'Cookie');
    assert.deepEqual(await signedIn.json(), { authRequired: true, authenticated: true, persistentSessionDays: 30 });

    const socket = new WebSocket(`ws://${host}:${port}/ws`, { origin: 'http://localhost:16666', headers: { Cookie: cookieHeader } });
    const nextMessage = async () => {
      const [data] = await once(socket, 'message', { signal: AbortSignal.timeout(1500) });
      return JSON.parse(data.toString());
    };
    try {
      assert.equal((await nextMessage()).type, 'hello');
      const secondLogin = await login(gatewayToken, cookieHeader);
      assert.equal(secondLogin.status, 200);
      const rotated = secondLogin.headers.get('set-cookie')?.split(';')[0];
      assert.ok(rotated && rotated !== cookieHeader);
      const stale = await get('/api/auth/status', { Cookie: cookieHeader });
      assert.equal((await stale.json()).authenticated, false);
      const current = await get('/api/auth/status', { Cookie: rotated });
      assert.equal((await current.json()).authenticated, true);
      socket.send(JSON.stringify({ type: 'ping', seq: 1 }));
      assert.equal((await nextMessage()).type, 'pong', 'another login must leave the original socket usable');

      const [logout, [code]] = await Promise.all([
        fetch(new URL('/api/auth/logout', origin), {
          method: 'POST',
          headers: { Origin: origin, Cookie: rotated },
          signal: AbortSignal.timeout(1500),
        }),
        once(socket, 'close', { signal: AbortSignal.timeout(1500) }),
      ]);
      assert.equal(logout.status, 200);
      assert.match(logout.headers.get('set-cookie') ?? '', /\bMax-Age=0\b/);
      assert.equal(code, 4001, 'logout still revokes the original socket');
      const afterLogout = await get('/api/auth/status', { Cookie: rotated });
      assert.deepEqual(await afterLogout.json(), { authRequired: true, authenticated: false, persistentSessionDays: 30 });
      const signedOut = await postStatus('/api/auth/status', rotated);
      assert.deepEqual(await signedOut.json(), { authRequired: true, authenticated: false, persistentSessionDays: 30 });
    } finally {
      socket.terminate();
    }
    const index = await get('/', { 'X-Forwarded-Proto': 'https' });
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type') ?? '', /text\/html/i);
    const html = await index.text();
    assert.match(html, /id="root"/);
    assertShellPolicy(index, false);
    const bootstrapUrl = html.match(/<script src="(\/theme-bootstrap\.js\?v=\d+)"><\/script>/)?.[1];
    assert.ok(bootstrapUrl);
    const themeBootstrap = await get(bootstrapUrl);
    assert.equal(themeBootstrap.status, 200);
    assert.match(themeBootstrap.headers.get('content-type') ?? '', /javascript/i);
    assert.match(await themeBootstrap.text(), /rd_web_theme/);
    assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
    const manifest = await get('/manifest.webmanifest');
    assert.equal(manifest.status, 200);
    const webApp = await manifest.json();
    assert.equal(webApp.orientation, 'portrait-primary');
    const zhManifest = await get('/manifest.zh-CN.webmanifest');
    assert.equal(zhManifest.status, 200);
    assert.equal((await zhManifest.json()).orientation, 'portrait-primary');
    const worker = await get('/sw.js');
    assert.equal(worker.status, 200);
    const workerSource = await worker.text();
    assert.ok(workerSource.includes(hash('sha256', html)), 'the worker revision must match the deployed shell');
    assert.ok(workerSource.includes(`'${bootstrapUrl}'`), 'the offline shell must use the same bootstrap as the page');
    for (const size of [192, 512]) {
      const icon = webApp.icons.find(({ sizes, purpose }) => sizes === `${size}x${size}` && purpose === 'maskable');
      assert.equal(icon?.src, `/icon-maskable-${size}.png`);
      assert.equal(icon.type, 'image/png');
      assert.ok(webApp.icons.some(({ sizes, src, purpose }) =>
        sizes === icon.sizes && src !== icon.src && purpose === 'any'));
      assert.ok(workerSource.includes(`'${icon.src}'`), 'the shell precache must include the new icon');
      const response = await get(icon.src);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /image\/png/);
      const png = Buffer.from(await response.arrayBuffer());
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(png.readUInt32BE(16), size);
      assert.equal(png.readUInt32BE(20), size);
      assert.equal(png[25], 2, 'maskable artwork uses opaque RGB');
    }
    const entry = html.match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/)?.[1];
    assert.ok(entry, 'the HTML must reference a built JavaScript entry');
    const startup = await postStatus('/api/health');
    const clientHash = startup.headers.get('x-rustdesk-client');
    assert.match(clientHash ?? '', /^[\w-]{8,64}$/);
    assert.equal(entry, `/assets/index-${clientHash}.js`);
    const release = await get('/version.json?_rd_check=123');
    assert.equal(release.status, 200);
    assert.equal(release.headers.get('cache-control'), 'no-store');
    assert.equal(release.headers.get('cdn-cache-control'), 'no-store');
    const metadata = await release.json();
    assert.ok(Number.isSafeInteger(metadata.builtAt) && metadata.builtAt > 0);
    assert.deepEqual(metadata, {
      version: JSON.parse(await readFile('package.json', 'utf8')).version, build: clientHash,
      builtAt: Number(startup.headers.get('X-RustDesk-Client-Time')),
    });
    assert.equal(startup.headers.get('X-RustDesk-Client-Version'), metadata.version);
    assert.ok(workerSource.includes(`const CLIENT_RELEASE = ${JSON.stringify(metadata)}`));
    await startup.body?.cancel();
    const asset = await get(entry);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') ?? '', /javascript/i);
    assert.ok((await asset.arrayBuffer()).byteLength > 0);
    for (const missing of ['/assets/smoke-nonexistent.js', '/api/smoke-nonexistent']) {
      const response = await get(missing);
      assert.equal(response.status, 404);
      await response.body?.cancel();
    }
  } finally {
    await stopChild(child, closed);
  }
});

function assertShellPolicy(response, secure) {
  const directives = response.headers.get('content-security-policy')?.split(/;\s*/) ?? [];
  for (const directive of [
    "base-uri 'none'", "object-src 'none'", "form-action 'self'", "frame-ancestors 'self'",
    "script-src 'self'", "worker-src 'self' blob:",
    secure ? "connect-src 'self' wss:" : "connect-src 'self' ws: wss:",
  ]) assert.ok(directives.includes(directive), directive);
}

test('login and ICE share an HTTP quota independent of WebSockets and only ICE accepts a session cookie', { timeout: 15000 }, async () => {
  const port = await localPort();
  const origin = `http://${host}:${port}`;
  const token = randomBytes(32).toString('hex');
  const stun = 'stun:stun.example.org:3478';
  const { child, closed, logs } = launch(port, token, {
    RUSTDESK_ENABLE_WEBRTC: 'true', RUSTDESK_WEBRTC_ICE_SERVERS: stun,
    RUSTDESK_HTTP_PER_MINUTE_PER_IP: '7',
  });
  const sockets = [];
  const post = (path, body, cookie) => fetch(new URL(path, origin), {
    method: 'POST', signal: AbortSignal.timeout(1500),
    headers: { Origin: origin, ...(body && { 'Content-Type': 'application/json' }), ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify(body),
  });
  try {
    const health = await waitForHealth(origin, child, logs);
    await health.body?.cancel();
    const login = await post('/api/auth/login', { token });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    await login.body?.cancel();

    for (const [path, session] of [['/api/auth/login', cookie], ['/api/webrtc/ice', undefined]]) {
      const rejected = await post(path, undefined, session);
      assert.equal(rejected.status, 401);
      assert.equal(rejected.headers.get('set-cookie'), null);
      assert.equal((await rejected.json()).code, 'GATEWAY_TOKEN_INVALID');
    }
    for (const [body, session] of [[{ token }, undefined], [undefined, cookie]]) {
      const ice = await post('/api/webrtc/ice', body, session);
      assert.equal(ice.status, 200);
      assert.equal(ice.headers.get('vary'), 'Cookie');
      assert.deepEqual(await ice.json(), { iceServers: [{ urls: stun }] });
    }

    // The fifth upgrade is refused, but both HTTP endpoints still have capacity.
    for (let i = 0; i < 4; i++) {
      const socket = new WebSocket(`ws://${host}:${port}/ws`, { origin, headers: { Cookie: cookie } });
      sockets.push(socket);
      await once(socket, 'open', { signal: AbortSignal.timeout(1500) });
    }
    const fifth = new WebSocket(`ws://${host}:${port}/ws/webrtc`, { origin, headers: { Cookie: cookie } });
    sockets.push(fifth);
    await assert.rejects(once(fifth, 'open', { signal: AbortSignal.timeout(1500) }), /Unexpected server response: 429/);
    const ice = await post('/api/webrtc/ice', undefined, cookie);
    assert.equal(ice.status, 200);
    await ice.body?.cancel();
    const renewed = await post('/api/auth/login', { token }, cookie);
    assert.equal(renewed.status, 200);
    assert.ok(renewed.headers.get('set-cookie'));
    await renewed.body?.cancel();
    // Seven HTTP requests consumed the HTTP rate window, including both failed logins.
    for (const path of ['/api/auth/login', '/api/webrtc/ice']) {
      const limited = await post(path, { token }, cookie);
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('set-cookie'), null);
      assert.equal(limited.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await limited.json(), {
        error: 'Too many requests', code: 'RATE_LIMITED', stage: 'admission', detail: 'Too many requests',
      });
    }
    assert.equal(logs().includes(token), false);
  } finally {
    for (const socket of sockets) socket.terminate();
    await stopChild(child, closed);
  }
  const summary = logs().split('\n').find(line => line.includes('"event":"gateway.metrics"'));
  assert.ok(summary);
  assert.equal(JSON.parse(summary).rejected.concurrent, 1);
  assert.equal(JSON.parse(summary).rejected.rate, 2);
  assert.ok(!summary.includes(host) && !summary.includes(token));
});

test('trusted HTTPS forwarding selects the secure CSP and cookie policy', { timeout: 15000 }, async () => {
  const port = await localPort();
  const origin = `http://${host}:${port}`;
  const token = randomBytes(32).toString('hex');
  const { child, closed, logs } = launch(port, token, {
    RUSTDESK_TRUSTED_PROXIES: host, RUSTDESK_REQUIRE_ORIGIN: 'true', RUSTDESK_ALLOWED_ORIGINS: '',
  });
  try {
    const health = await waitForHealth(origin, child, logs);
    await health.body?.cancel();
    const headers = { 'X-Forwarded-Proto': 'https' };
    const page = await fetch(origin, { headers });
    assert.equal(page.status, 200);
    assertShellPolicy(page, true);
    await page.body?.cancel();
    const login = await fetch(new URL('/api/auth/login', origin), {
      method: 'POST', headers: { ...headers, Origin: `https://${host}:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(login.status, 200);
    assert.match(login.headers.get('set-cookie') ?? '', /; Secure\b/);
    await login.body?.cancel();
    const rejected = await fetch(new URL('/api/health', origin), {
      method: 'POST', headers: { ...headers, Origin: origin },
    });
    assert.equal(rejected.status, 403);
    assertShellPolicy(rejected, true);
    await rejected.body?.cancel();
  } finally {
    await stopChild(child, closed);
  }
});

test('persistent gateway sessions survive gateway restarts and invalidate on logout or token rotation', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rd-smoke-sessions-'));
  const storePath = path.join(dir, 'sessions.json');
  const gatewayToken = randomBytes(32).toString('hex');
  const startInstance = async token => {
    const port = await localPort();
    const origin = `http://${host}:${port}`;
    const proc = launch(port, token, { RUSTDESK_SESSION_STORE_PATH: storePath });
    try {
      const health = await waitForHealth(origin, proc.child, proc.logs);
      await health.body?.cancel();
      return { origin, ...proc };
    } catch (error) {
      await stopChild(proc.child, proc.closed);
      throw error;
    }
  };
  const postAuth = (origin, route, { body, cookie } = {}) => fetch(new URL(route, origin), {
    method: 'POST',
    headers: {
      Origin: origin,
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(cookie && { Cookie: cookie }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(1500),
  });

  try {
    let instance = await startInstance(gatewayToken);
    let persistentCookie = '';
    try {
      const loginRes = await postAuth(instance.origin, '/api/auth/login', { body: { token: gatewayToken, remember: true } });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /\bMax-Age=2592000\b/);
      persistentCookie = setCookie.split(';')[0];
    } finally {
      await stopChild(instance.child, instance.closed);
    }

    // Restart with the same token & storePath: persistent cookie stays authenticated,
    // logout fails with 503 without clearing cookie if persistence is blocked, then succeeds on retry.
    instance = await startInstance(gatewayToken);
    try {
      const statusRes = await postAuth(instance.origin, '/api/auth/status', { cookie: persistentCookie });
      assert.deepEqual(await statusRes.json(), { authRequired: true, authenticated: true, persistentSessionDays: 30 });

      const savedSnapshot = await readFile(storePath, 'utf8');
      await rm(storePath);
      await mkdir(path.join(storePath, 'blocker'), { recursive: true });
      for (const cookie of [undefined, persistentCookie]) {
        const failedLogin = await postAuth(instance.origin, '/api/auth/login', {
          cookie, body: { token: gatewayToken, remember: true },
        });
        assert.equal(failedLogin.status, 503);
        assert.equal(failedLogin.headers.get('set-cookie'), null);
        assert.deepEqual(await failedLogin.json(), { error: 'Failed to persist session.' });
      }
      const afterFailure = await postAuth(instance.origin, '/api/auth/status', { cookie: persistentCookie });
      assert.equal((await afterFailure.json()).authenticated, true, 'failed rotation preserves the existing login');
      const failedLogout = await postAuth(instance.origin, '/api/auth/logout', { cookie: persistentCookie });
      assert.equal(failedLogout.status, 503);
      assert.equal(failedLogout.headers.get('set-cookie'), null);

      await rm(storePath, { recursive: true, force: true });
      const { writeFile } = await import('node:fs/promises');
      await writeFile(storePath, savedSnapshot, 'utf8');
      const logoutRes = await postAuth(instance.origin, '/api/auth/logout', { cookie: persistentCookie });
      assert.equal(logoutRes.status, 200);
      assert.match(logoutRes.headers.get('set-cookie') ?? '', /\bMax-Age=0\b/);
    } finally {
      await stopChild(instance.child, instance.closed);
    }

    // Restart again: logged-out cookie stays unauthenticated; new persistent login is invalidated when token rotates.
    instance = await startInstance(gatewayToken);
    let secondCookie = '';
    try {
      const afterLogout = await postAuth(instance.origin, '/api/auth/status', { cookie: persistentCookie });
      assert.deepEqual(await afterLogout.json(), { authRequired: true, authenticated: false, persistentSessionDays: 30 });
      const loginRes = await postAuth(instance.origin, '/api/auth/login', { body: { token: gatewayToken, remember: true } });
      assert.equal(loginRes.status, 200);
      secondCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
    } finally {
      await stopChild(instance.child, instance.closed);
    }

    const rotatedToken = randomBytes(32).toString('hex');
    instance = await startInstance(rotatedToken);
    try {
      const statusRes = await postAuth(instance.origin, '/api/auth/status', { cookie: secondCookie });
      assert.deepEqual(await statusRes.json(), { authRequired: true, authenticated: false, persistentSessionDays: 30 });
    } finally {
      await stopChild(instance.child, instance.closed);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('service worker keeps a complete offline shell when the next build goes online', async () => {
  const source = await readFile('dist/client/sw.js', 'utf8');
  const html = await readFile('dist/client/index.html', 'utf8');
  const startup = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(match => match[1]);
  const entry = startup.find(path => path.startsWith('/assets/index-') && path.endsWith('.js'));
  const { build } = JSON.parse(await readFile('dist/client/version.json', 'utf8'));
  const freshPage = '/?_rd_build=' + build;
  assert.ok(entry && startup.some(path => path.endsWith('.css')) && startup.some(path => path.includes('react-vendor')));
  const assets = (await readdir('dist/client/assets', { recursive: true, withFileTypes: true }))
    .filter(file => file.isFile() && !/\.(?:br|gz)$/.test(file.name))
    .map(file => '/' + path.relative('dist/client', path.join(file.parentPath, file.name)).split(path.sep).join('/'));
  for (const name of ['spring-meadow', 'windows-wallpaper', 'sunlit-dunes', 'blue-coast', 'violet-dusk']) {
    assert.ok(assets.some(url => url.startsWith('/assets/' + name + '-') && url.endsWith('.webp')), name);
  }
  const deferred = assets.filter(url => url.endsWith('.js') && !startup.includes(url));
  for (const name of ['i18n', 'remote-input']) {
    assert.ok(startup.some(url => url.startsWith('/assets/' + name + '-')),
      name + ' must remain an eagerly preloaded startup chunk');
  }
  for (const asset of assets.filter(url => url.endsWith('.js'))) {
    assert.ok((await readFile('dist/client' + asset)).byteLength <= 500_000,
      asset + ' must stay within the build chunk warning budget');
  }
  const integrity = JSON.parse(source.match(/const INTEGRITY = (.*);/)[1]);
  assert.ok(integrity[entry]);
  for (const [asset, digest] of Object.entries(integrity)) {
    assert.equal(digest, 'sha256-' + hash('sha256', await readFile('dist/client' + asset), 'base64'), asset);
  }
  assert.ok(deferred.some(url => url.startsWith('/assets/SessionFiles-')), 'file transfer should load on demand');
  for (const name of ['control', 'connect', 'session', 'relay', 'signaling']) {
    const chunk = deferred.find(url => url.startsWith('/assets/' + name + '-'));
    assert.ok(chunk, name + ' should load on demand');
    const code = await readFile('dist/client' + chunk, 'utf8');
    assert.ok(!code.includes(path.basename(entry)), name + ' should remain cacheable when the entry changes');
  }
  for (const panel of ['DesktopHomeView', 'SettingsView', 'IdServerModal', 'SessionHandle', 'MobileDock', 'SessionMenu', 'DiagnosticOverlay']) {
    assert.ok(!deferred.some(url => url.startsWith('/assets/' + panel + '-')), panel + ' should load at startup');
  }
  const nextHtml = html.replace(entry, '/assets/index-nextBuild.js');
  const listeners = new Map();
  const origin = 'https://desk.example';
  const stores = new Map([['rd-web-shell-v7', new Map()], ['other-app-v1', new Map()]]);
  const url = key => new URL(key.url ?? key, origin).href;
  const fetched = [];
  let onlinePage = html;
  let missing;
  let claimed = false;
  let activated = false;
  async function fetch(request, options) {
    if (!onlinePage) throw new TypeError('Offline');
    const path = url(request).slice(origin.length);
    fetched.push(path);
    if (path.startsWith(freshPage)) assert.equal(options?.cache ?? request.cache, 'no-store');
    if (path === '/' || path.startsWith('/?') || path === missing) {
      return new Response(onlinePage, { headers: { 'Content-Type': 'text/html' } });
    }
    const type = /\.js(?:\?|$)/.test(path) ? 'text/javascript; charset=utf-8' :
      path.endsWith('.css') ? 'text/css' : 'application/octet-stream';
    return new Response(path, { headers: { 'Content-Type': type } });
  }
  const windows = new Set();
  const worker = {};
  const navigator = { language: 'en-US' };
  const registration = { active: null, waiting: worker };
  const runWorker = code => runInNewContext(code, {
    URL, Response, fetch, AbortSignal,
    Request: class extends Request {
      constructor(path, options) { super(url(path), options); }
    },
    self: {
      location: { origin },
      serviceWorker: worker,
      registration,
      navigator,
      clients: {
        claim: async () => { claimed = true; },
        matchAll: async () => [...windows].map(id => ({ id })),
      },
      skipWaiting: async () => { activated = true; },
      addEventListener: (type, handler) => listeners.set(type, handler),
    },
    caches: {
      open: async name => {
        if (!stores.has(name)) stores.set(name, new Map());
        assert.ok([...stores.keys()].filter(key => key.startsWith('rd-web-shell-')).length <= 2,
          'the current and latest builds are the only offline slots, even while installing');
        const store = stores.get(name);
        return {
          addAll: async requests => {
            for (const request of requests) {
              if (url(request) === url(entry)) assert.equal(request.integrity, integrity[entry]);
              store.set(url(request), await fetch(request));
            }
          },
          match: async key => store.get(url(key))?.clone(),
          put: async (key, response) => store.set(url(key), response),
          keys: async () => [...store.keys()].map(key => new Request(key)),
          delete: async key => store.delete(url(key)),
        };
      },
      match: async (key, { cacheName }) => stores.get(cacheName)?.get(url(key))?.clone(),
      has: async name => stores.has(name),
      keys: async () => [...stores.keys()],
      delete: async key => stores.delete(key),
    },
  });
  runWorker(source);
  async function dispatch(type, path, clientId) {
    const tasks = [];
    let response;
    listeners.get(type)({
      clientId,
      request: path && { method: 'GET', url: url(path), mode: path === '/' || path.startsWith('/?') ? 'navigate' : 'same-origin',
        destination: path.endsWith('.webmanifest') ? 'manifest' : '' },
      waitUntil: promise => tasks.push(promise),
      respondWith: promise => { response = promise; },
    });
    await Promise.all(tasks);
    if (path) return (await response).text();
  }

  onlinePage = nextHtml;
  await assert.rejects(dispatch('install'), /different builds/);
  assert.equal(fetched.filter(path => path.startsWith(freshPage + '&_rd_retry=')).length, 1);
  assert.deepEqual([...stores.keys()], ['rd-web-shell-v7', 'other-app-v1']);
  onlinePage = html;
  for (missing of [entry, startup.find(path => path.endsWith('.css')), '/theme-bootstrap.js?v=3']) {
    await assert.rejects(dispatch('install'), /Invalid offline asset/);
    assert.deepEqual([...stores.keys()], ['rd-web-shell-v7', 'other-app-v1']);
  }
  // A new entry, a corrupt cached stylesheet and an unrelated cache with the same URL.
  const previous = new Map();
  const css = startup.find(path => path.endsWith('.css'));
  missing = css;
  for (const path of assets) {
    if (path !== entry) previous.set(url(path), await fetch(path));
  }
  previous.set(url('/'), new Response(nextHtml));
  previous.set(url('/theme-bootstrap.js?v=3'), new Response('old', { headers: { 'Content-Type': 'text/javascript' } }));
  stores.set('rd-web-shell-' + 'a'.repeat(64), previous);
  stores.get('other-app-v1').set(url(entry), new Response('unrelated', { headers: { 'Content-Type': 'text/javascript' } }));
  await assert.rejects(dispatch('install'), /Invalid offline asset/);
  assert.deepEqual([...stores.keys()], ['other-app-v1', 'rd-web-shell-' + 'a'.repeat(64)]);
  assert.equal(await previous.get(url('/')).clone().text(), nextHtml);

  missing = undefined;
  fetched.length = 0;
  await dispatch('install');
  assert.deepEqual(fetched.filter(path => path.startsWith('/assets/')).sort(), [entry, css].sort());
  assert.ok(fetched.includes(freshPage) && !fetched.includes('/') && fetched.includes('/theme-bootstrap.js?v=3'));
  listeners.get('fetch')({
    request: { method: 'GET', url: url('/version.json?_rd_check=1'), mode: 'same-origin' },
    respondWith: () => assert.fail('version probes must bypass the service worker'),
  });
  const activate = target => listeners.get('message')({
    data: { type: 'SKIP_WAITING', build: target }, waitUntil: task => task,
  });
  let workerRelease;
  listeners.get('message')({
    data: { type: 'PAGE_BUILD', build: 'Older123' },
    source: { postMessage: data => { workerRelease = data.release; } },
  });
  assert.equal(workerRelease.build, build);
  const identity = await message({ type: 'GET_RELEASE' }, 'legacy');
  assert.equal(identity.type, 'CLIENT_RELEASE');
  assert.equal(identity.release.build, build);
  activate('Older123');
  assert.equal(activated, false, 'an older waiting worker must not take over a newer update');
  activate(build);
  assert.equal(activated, true);
  const installed = [...stores.keys()].at(-1);
  assert.match(installed, /^rd-web-shell-[a-f0-9]{64}$/);
  assert.ok(!stores.has('rd-web-shell-v7'));
  const icons = [...stores.get(installed).keys()].filter(path => /\.(png|svg)$/.test(path));
  assert.equal(icons.length, 7);

  onlinePage = null;
  registration.active = worker;
  registration.waiting = null;
  await dispatch('activate');
  assert.deepEqual([...stores.keys()], ['other-app-v1', installed]);
  assert.equal(claimed, true);
  assert.equal(await dispatch('fetch', '/'), html);
  for (const path of ['/theme-bootstrap.js?v=3', '/manifest.webmanifest', ...icons, ...assets]) {
    assert.equal(await dispatch('fetch', path), url(path).slice(origin.length));
  }
  onlinePage = nextHtml;
  assert.equal(await dispatch('fetch', '/?keep=1&_rd_build=' + build), html,
    'an explicit update uses the already verified shell even if a CDN returns stale HTML');
  assert.equal(await dispatch('fetch', freshPage + '&_rd_retry=123'), html);
  assert.equal(await dispatch('fetch', '/?_rd_build=Another1'), html);
  assert.equal(await dispatch('fetch', '/'), html, 'controlled refresh retains the verified shell');
  onlinePage = null;
  assert.equal(await dispatch('fetch', '/'), html);
  assert.equal(await dispatch('fetch', entry), entry);

  // An installed app can be closed with an update waiting. The browser then
  // activates that worker without a user gesture, even if the app chose Later.
  async function message(data, id) {
    const tasks = [];
    let answer;
    listeners.get('message')({
      data, source: id && { id, postMessage: value => { answer = value; } },
      ports: [{ postMessage: value => { answer = value; } }],
      waitUntil: task => tasks.push(task),
    });
    await Promise.all(tasks);
    return answer;
  }
  const revision = installed.slice('rd-web-shell-'.length);
  const nextWorker = source.replaceAll(build, 'nextBuild').replace(revision, 'b'.repeat(64));
  const oldChunk = deferred.find(path => path.startsWith('/assets/SessionFiles-'));
  const nextCache = 'rd-web-shell-' + 'b'.repeat(64);
  windows.add('session');
  await message({ type: 'GET_RELEASE', keepBuild: build, pageBuild: build }, 'session');
  // Leave an intermediate download waiting, then supersede it without
  // closing the window or activating either of the two waiting workers.
  registration.active = {};
  registration.waiting = worker;
  onlinePage = html.replaceAll(build, 'interim1');
  runWorker(source.replaceAll(build, 'interim1').replace(revision, 'c'.repeat(64)));
  await dispatch('install');
  onlinePage = nextHtml;
  runWorker(nextWorker.replaceAll(oldChunk, '/assets/SessionFiles-nextBuild.js'));
  await dispatch('install');
  assert.ok(!stores.has('rd-web-shell-' + 'c'.repeat(64)));
  await message({ type: 'GET_RELEASE', pageBuild: build }, 'session');
  assert.deepEqual([...stores.keys()].filter(key => key.startsWith('rd-web-shell-')), [installed, nextCache]);
  registration.active = worker;
  registration.waiting = null;
  await dispatch('activate');
  assert.ok(stores.has(installed), 'activation must keep the selected cache');
  assert.equal(await dispatch('fetch', '/'), html);
  for (const query of ['?_rd_retry=1', '?_rd_build=nextBuild', '?_rd_build=nextBuild&_rd_retry=2']) {
    assert.equal(await dispatch('fetch', '/' + query, 'session'), html, 'navigation cannot select a new build');
  }
  const originalPage = stores.get(installed).get(url('/'));
  stores.get(installed).delete(url('/'));
  assert.match(await dispatch('fetch', '/?_rd_retry=3'), /data-recovery/,
    'retry must not substitute the active worker for a different selected build');
  assert.ok(!stores.get(installed).has(url('/')));
  stores.get(installed).set(url('/'), originalPage);
  await message({ type: 'GET_RELEASE', keepBuild: 'nextBuild' });
  assert.equal(await dispatch('fetch', '/?keep=1'), html, 'a background handshake cannot replace a choice');
  onlinePage = null;
  assert.equal(await dispatch('fetch', entry), entry, 'the previous entry must work offline after activation');
  const sharedScript = startup.find(path => path.includes('react-vendor'));
  const sharedKey = url(sharedScript);
  const sharedResponse = stores.get(nextCache).get(sharedKey);
  stores.get(nextCache).delete(sharedKey);
  assert.equal(await dispatch('fetch', sharedScript, 'session'), sharedScript,
    'an offline window still has its own copy of a shared chunk');
  stores.get(nextCache).set(sharedKey, new Response(nextHtml, { headers: { 'Content-Type': 'text/html' } }));
  assert.equal(await dispatch('fetch', sharedScript), sharedScript,
    'an invalid new chunk cannot hide a good copy in the selected cache');
  stores.get(nextCache).set(sharedKey, sharedResponse);
  assert.equal(await message({ type: 'USE_RELEASE', build: 'Other123' }), undefined);
  assert.equal(await dispatch('fetch', '/'), html);
  // The entry disappeared after install. Offline approval must not commit
  // a broken choice. On retry, repair just the missing resource.
  const nextEntry = '/assets/index-nextBuild.js';
  assert.ok(stores.get(nextCache).delete(url(nextEntry)));
  const incomplete = await message({ type: 'GET_RELEASE', pageBuild: build }, 'session');
  assert.equal(incomplete.type, 'RELEASE_INCOMPLETE', 'do not advertise a damaged offline update');
  const rejected = await message({ type: 'USE_RELEASE', build: 'nextBuild', standalone: true });
  assert.equal(rejected.error, true);
  assert.equal(await dispatch('fetch', '/'), html);
  onlinePage = nextHtml;
  fetched.length = 0;
  const expired = await message({ type: 'USE_RELEASE', build: 'nextBuild', standalone: true, expiresAt: Date.now() - 1 });
  assert.equal(expired.error, true, 'An expired approval cannot change the selected cache');
  assert.equal(await dispatch('fetch', '/'), html);
  const selected = await message({ type: 'USE_RELEASE', build: 'nextBuild', standalone: true });
  assert.equal(selected.build, 'nextBuild');
  assert.deepEqual(fetched, [nextEntry]);
  onlinePage = null;
  assert.equal(await dispatch('fetch', '/'), nextHtml, 'the accepted version must survive an offline reopen');
  windows.add('new');
  await message({ type: 'GET_RELEASE', pageBuild: 'nextBuild' }, 'new');
  assert.equal(await dispatch('fetch', oldChunk, 'session'), oldChunk, 'another tab still needs its old lazy panel');
  windows.delete('session');
  await message({ type: 'GET_RELEASE', pageBuild: 'nextBuild' }, 'new');
  assert.ok(!stores.has(installed), 'retire the previous version once no window needs it');
  assert.ok(stores.has('other-app-v1'));

  // Reload repairs only the selected build, even when a stale URL requests another.
  onlinePage = html;
  assert.ok(stores.get(nextCache).delete(url(nextEntry)));
  fetched.length = 0;
  assert.equal(await dispatch('fetch', freshPage + '&_rd_retry=123'), nextHtml);
  assert.deepEqual(fetched, [nextEntry]);

  // Keep the selection but lose the entire cache, including the recovery script.
  assert.ok(stores.delete(nextCache));
  onlinePage = null;
  const offline = await dispatch('fetch', '/?diag=1&view=mobile');
  assert.match(offline, /data-recovery/);
  assert.match(offline, /role="alert">Unable to load/);
  const reload = offline.match(/<a href="([^"]+)">Reload<\/a>/);
  assert.ok(reload, 'offline retry must work without JavaScript');
  const retry = '/' + reload[1].replaceAll('&amp;', '&');
  assert.match(retry, /^\/\?diag=1&view=mobile&_rd_retry=\d+$/);
  navigator.language = 'zh-CN';
  assert.match(await dispatch('fetch', retry), />重新加载<\/a>/, 'a failed retry must remain usable offline');
  onlinePage = html;
  assert.match(await dispatch('fetch', retry), /data-recovery/, 'reject HTML from a different build');
  assert.ok(!stores.get(nextCache)?.has(url('/')));
  onlinePage = nextHtml;
  missing = nextEntry;
  assert.match(await dispatch('fetch', retry), /data-recovery/);
  assert.ok(!stores.get(nextCache).has(url('/')), 'do not publish a page with a broken entry script');
  missing = undefined;
  assert.equal(await dispatch('fetch', retry), nextHtml);
  onlinePage = null;
  assert.equal(await dispatch('fetch', '/'), nextHtml, 'the repaired selection must reopen offline');
  assert.equal(await dispatch('fetch', nextEntry), nextEntry);
  assert.equal(await dispatch('fetch', '/theme-bootstrap.js?v=3'), '/theme-bootstrap.js?v=3');

  // Simulate an existing 2.1.3 installation without selection metadata.
  // A build-specific URL must be preceded by a click in the same window.
  stores.delete('rd-web-selection');
  const legacy = stores.get(nextCache);
  legacy.delete(url('/.rd-shell-state'));
  legacy.set(url('/theme-bootstrap.js?v=3'), new Response('legacy bootstrap'));
  windows.add('legacy-session');
  onlinePage = html;
  runWorker(source);
  await dispatch('install');
  assert.equal(await legacy.get(url('/theme-bootstrap.js?v=3')).clone().text(), '/theme-bootstrap.js?v=3',
    'a retained 2.1.3 page must not depend on the next download to suppress automatic redirects');
  await dispatch('activate');
  assert.equal(await dispatch('fetch', '/'), nextHtml, 'closing a legacy app must not imply acceptance');
  assert.equal(await dispatch('fetch', '/theme-bootstrap.js?v=3'), '/theme-bootstrap.js?v=3');
  onlinePage = null;
  assert.equal(await dispatch('fetch', freshPage, 'legacy-session'), nextHtml);
  await message({ type: 'SKIP_WAITING', build, automatic: true }, 'legacy-session');
  assert.equal(await dispatch('fetch', freshPage, 'legacy-session'), nextHtml);
  await message({ type: 'LEGACY_UPDATE_CLICK' }, 'legacy-session');
  assert.equal(await dispatch('fetch', freshPage, 'another-window'), nextHtml);
  assert.equal(await dispatch('fetch', freshPage, 'legacy-session'), html);
  assert.equal(await dispatch('fetch', '/'), html, 'legacy approval must persist');
  await message({ type: 'GET_RELEASE', pageBuild: build, keepBuild: build }, 'new');
  assert.equal(await dispatch('fetch', '/assets/SessionFiles-nextBuild.js', 'legacy-session'),
    '/assets/SessionFiles-nextBuild.js', 'legacy tabs cannot announce their own build during upgrade');

  // A is still open, B is selected, C is downloaded and activates after
  // closing the PWA. D must replace C, even though C is the active worker.
  const installBuild = async (id, hashDigit) => {
    const code = source.replaceAll(build, id).replace(revision, hashDigit.repeat(64));
    onlinePage = html.replaceAll(build, id);
    runWorker(code);
    await dispatch('install');
    return code;
  };
  await assert.rejects(installBuild('thirdBuild', 'c'), /Update deferred/);
  assert.ok(stores.has(nextCache), 'a live older window must retain its lazy assets');
  assert.equal(await dispatch('fetch', '/assets/SessionFiles-nextBuild.js', 'legacy-session'), '/assets/SessionFiles-nextBuild.js');
  windows.delete('legacy-session');
  const third = await installBuild('thirdBuild', 'c');
  assert.ok(!stores.has(nextCache), 'a closed older window releases its cache slot');
  await dispatch('activate');
  assert.equal(await dispatch('fetch', '/'), html, 'automatic activation must not switch the selected build');
  missing = '/assets/index-fourthBuild.js';
  await assert.rejects(installBuild('fourthBuild', 'd'), /Invalid offline asset/);
  assert.deepEqual([...stores.keys()].filter(key => key.startsWith('rd-web-shell-')), [installed]);
  missing = undefined;
  onlinePage = html.replaceAll(build, 'thirdBuild');
  runWorker(third);
  assert.equal((await message({ type: 'GET_RELEASE', pageBuild: build }, 'new')).type, 'CLIENT_RELEASE',
    'the previous worker can recover after the server withdraws a failed replacement');
  assert.equal(await dispatch('fetch', '/'), html);
  const fourth = await installBuild('fourthBuild', 'd');
  runWorker(third);
  registration.waiting = {};
  assert.equal((await message({ type: 'GET_RELEASE', pageBuild: build }, 'new')).type, 'RELEASE_INCOMPLETE');
  assert.equal((await message({ type: 'USE_RELEASE', build: 'thirdBuild', standalone: true })).error, true);
  // Even if the registration changes before a late repair sees it,
  // the two occupied slots are sufficient to prevent a third cache.
  registration.waiting = null;
  assert.equal((await message({ type: 'RECOVER_RELEASE' })).error, true);
  assert.deepEqual([...stores.keys()].filter(key => key.startsWith('rd-web-shell-')),
    [installed, 'rd-web-shell-' + 'd'.repeat(64)], 'a superseded worker must never recreate its cache');
  runWorker(fourth);
  registration.waiting = null;
  await dispatch('activate');
  onlinePage = null;
  assert.equal(await dispatch('fetch', '/'), html);
  assert.equal((await message({ type: 'USE_RELEASE', build: 'fourthBuild', standalone: true })).build, 'fourthBuild');
  assert.equal(await dispatch('fetch', '/'), html.replaceAll(build, 'fourthBuild'));

  // A worker from before the two-build limit can recreate its unselected
  // cache while another window is opening. Replace it before filling the slot.
  stores.get(installed).set(url('/.rd-shell-state'), new Response('active'));
  registration.active = {};
  registration.installing = worker;
  activated = false;
  await assert.rejects(installBuild('fifthBuild', 'e'), /Update deferred/);
  assert.equal(activated, false, 'legacy worker replacement cannot evict an open window');
  runWorker(fourth);
  await message({ type: 'GET_RELEASE', pageBuild: 'fourthBuild' }, 'new');
  await installBuild('fifthBuild', 'e');
  assert.equal(activated, true);
  assert.ok(stores.has(installed));
  assert.ok(!stores.has('rd-web-shell-' + 'e'.repeat(64)));
  registration.installing = null;
  registration.active = worker;
  await dispatch('activate');
  assert.ok(!stores.has(installed));
  assert.equal((await message({ type: 'GET_RELEASE', pageBuild: 'fourthBuild' }, 'new')).type, 'CLIENT_RELEASE');
  assert.equal(await dispatch('fetch', '/'), html.replaceAll(build, 'fourthBuild'));
  assert.deepEqual([...stores.keys()].filter(key => key.startsWith('rd-web-shell-')),
    ['rd-web-shell-' + 'd'.repeat(64), 'rd-web-shell-' + 'e'.repeat(64)]);
});
