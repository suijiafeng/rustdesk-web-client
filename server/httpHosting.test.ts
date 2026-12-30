import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gzipSync, gunzipSync } from 'node:zlib';
import test from 'node:test';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { EncryptedFramedStream } from './bytesCodec.ts';
import { clientReleaseHeaders, createGatewayShutdown, installApiNotFound, serveProductionFiles } from './httpHosting.ts';
import { encodeMessage } from '../shared/protos.ts';
import { encodeEndpoint } from '../shared/webrtc.ts';
import { serveSocket } from './session.ts';
import { serveWebRtcSignal } from './webrtcSignal.ts';

const timeout = () => ({ signal: AbortSignal.timeout(3_000) });
const portOf = (server: http.Server | net.Server) => (server.address() as net.AddressInfo).port;
const closeServer = (server: http.Server | net.Server) => new Promise<void>(resolve => server.close(() => resolve()));

function request(server: http.Server, pathname: string, method = 'GET', headers: http.OutgoingHttpHeaders = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; bytes: Buffer }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: portOf(server), path: pathname, method, headers, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString(), bytes: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

test('only packaged deployments require a readable client page and its own entry script', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-bundle-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const page = path.join(dir, 'index.html');
  const entry = path.join(dir, 'assets', 'index-ABcd1234.js');
  const packaged = () => clientReleaseHeaders(dir, true);
  assert.deepEqual(clientReleaseHeaders(dir), {});
  assert.throws(packaged, /index\.html/);
  await fs.mkdir(path.dirname(entry));
  for (const body of ['', '<!doctype html><p>Missing client</p>']) {
    await fs.writeFile(page, body);
    assert.throws(packaged, /index\.html/);
  }
  await fs.writeFile(page, '<!doctype html><script type="module" src="/assets/index-ABcd1234.js"></script>');
  assert.throws(packaged, /index-ABcd1234\.js/);
  for (const body of ['', '  ', '  <!doctype html><p>Missing script</p>']) {
    await fs.writeFile(entry, body);
    assert.throws(packaged, /entry script/);
  }
  await fs.writeFile(entry, 'export const client = true;');
  assert.deepEqual(packaged(), { 'X-RustDesk-Client': 'ABcd1234' });
  const release = { build: 'ABcd1234', version: '3.1.0ß', builtAt: 123 };
  const versionFile = path.join(dir, 'version.json');
  await fs.writeFile(versionFile, JSON.stringify(release));
  assert.equal(packaged()['X-RustDesk-Client-Version'], release.version);
  assert.equal(packaged()['X-RustDesk-Client-Time'], '123');
  for (const version of ['1.0\r\nInvalid: true', '1.0\0', '1.0β', 'x'.repeat(65)]) {
    await fs.writeFile(versionFile, JSON.stringify({ ...release, version }));
    assert.deepEqual(packaged(), { 'X-RustDesk-Client': release.build });
  }
});

test('API misses stay JSON before either SPA fallback and only fingerprinted assets are immutable', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-http-'));
  await fs.mkdir(path.join(dir, 'assets'));
  await Promise.all([
    fs.writeFile(path.join(dir, 'index.html'), '<!doctype html><title>client</title>'),
    fs.writeFile(path.join(dir, 'sw.js'), '/* worker */'),
    fs.writeFile(path.join(dir, 'version.json'), '{}'),
    fs.writeFile(path.join(dir, 'theme-bootstrap.js'), '/* bootstrap */'),
    fs.writeFile(path.join(dir, 'manifest.webmanifest'), '{}'),
    fs.writeFile(path.join(dir, 'assets', 'index-ABcd1234.js'), 'export const version = 1;'),
    fs.writeFile(path.join(dir, 'assets', 'logo.svg'), '<svg/>'),
  ]);
  try {
    for (const production of [false, true]) {
      const app = express();
      app.get('/api/health', (_req, res) => res.json({ ok: true }));
      installApiNotFound(app);
      if (production) serveProductionFiles(app, dir);
      else app.use((_req, res) => res.send('development SPA'));
      const server = http.createServer(app).listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        assert.equal((await request(server, '/api/health')).status, 200);
        for (const method of ['GET', 'POST', 'DELETE']) {
          const missed = await request(server, '/api/missing', method);
          assert.equal(missed.status, 404);
          assert.equal(missed.headers['cache-control'], 'no-store');
          assert.match(missed.headers['content-type']!, /^application\/json/);
          assert.deepEqual(JSON.parse(missed.body), { error: 'API endpoint not found' });
        }
        if (!production) continue;
        for (const pathname of ['/', '/index.html', '/settings/network', '/?_rd_build=ABCd1234']) {
          const page = await request(server, pathname);
          assert.equal(page.status, 200);
          assert.equal(page.headers['cache-control'], 'no-store');
          assert.equal(page.headers['cdn-cache-control'], 'no-store');
          assert.match(page.body, /<!doctype html>/);
        }
        for (const pathname of ['/sw.js', '/version.json?_rd_check=1', '/theme-bootstrap.js', '/manifest.webmanifest']) {
          const headers = (await request(server, pathname, 'HEAD')).headers;
          assert.equal(headers['cache-control'], 'no-store');
          assert.equal(headers['cdn-cache-control'], 'no-store');
        }
        const asset = await request(server, '/assets/index-ABcd1234.js');
        assert.equal(asset.status, 200);
        assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
        assert.equal((await request(server, '/assets/logo.svg')).headers['cache-control'], 'no-cache');
        assert.equal((await request(server, '/assets/missing-ABcd1234.js')).status, 404);
      } finally { await closeServer(server); }
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('shutdown closes live host TCP immediately and bounds unresponsive WebSocket and HTTP clients', async () => {
  const hostSockets = new Set<net.Socket>();
  let resolveHostClosed: () => void;
  const hostClosed = new Promise<void>(resolve => { resolveHostClosed = resolve; });
  const host = net.createServer(socket => {
    hostSockets.add(socket);
    socket.once('close', () => { hostSockets.delete(socket); resolveHostClosed(); });
    const stream = new EncryptedFramedStream(socket);
    void (async () => {
      await stream.sendRaw(encodeMessage({ hash: { salt: 'salt', challenge: 'challenge' } }));
      await stream.next(2_000);
      await stream.sendRaw(encodeMessage({ login_response: { peer_info: {
        hostname: 'shutdown-test', platform: 'Linux', version: '1.5.3', displays: [],
      } } }));
    })().catch(() => stream.close());
  }).listen(0, '127.0.0.1');
  await once(host, 'listening');
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const errors: unknown[] = [];
  let frontendClosed = false;
  const shutdown = createGatewayShutdown(server, wss, {
    timeoutMs: 150, onError: error => errors.push(error),
    closeFrontend: async () => { frontendClosed = true; },
  });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => shutdown.track(ws, serveSocket(ws, { token: 'test-token' })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new WebSocket(`ws://127.0.0.1:${portOf(server)}`);
  const live = new Promise<void>(resolve => client.on('message', raw => {
    if (JSON.parse(raw.toString()).state === 'live') resolve();
  }));
  const slowHttp = net.connect(portOf(server), '127.0.0.1');
  try {
    await Promise.all([once(client, 'open', timeout()), once(slowHttp, 'connect', timeout())]);
    slowHttp.write('GET / HTTP/1.1\r\nHost: localhost\r\n');
    client.send(JSON.stringify({ type: 'connect', mode: 'direct', token: 'test-token',
      host: '127.0.0.1', port: portOf(host), password: 'password', codecs: { vp8: true } }));
    await live;
    client.pause();
    const finished = shutdown.close();
    assert.equal(shutdown.close(), finished);
    assert.equal(shutdown.stopping, true);
    await hostClosed;
    assert.equal(client.readyState, WebSocket.OPEN, 'host cleanup must not wait for browser close acknowledgement');
    await finished;
    assert.equal(frontendClosed, true);
    assert.deepEqual(errors, []);
    client.resume();
    await once(client, 'close', timeout());
  } finally {
    client.terminate();
    slowHttp.destroy();
    for (const ws of wss.clients) ws.terminate();
    for (const socket of hostSockets) socket.destroy();
    await shutdown.close();
    await closeServer(host);
  }
});

test('shutdown reports listener failures and waits for the remaining cleanup exactly once', async t => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const httpFailure = new Error('HTTP listener failed to close');
  const wsFailure = new Error('WebSocket listener failed to close');
  t.mock.method(server, 'close', () => { throw httpFailure; });
  t.mock.method(wss, 'close', (callback: (error: Error) => void) => callback(wsFailure));
  const errors: unknown[] = [];
  const closeFrontend = t.mock.fn(async () => { await new Promise(resolve => setImmediate(resolve)); });
  const shutdown = createGatewayShutdown(server, wss, { onError: error => errors.push(error), closeFrontend });
  const closing = shutdown.close();
  assert.equal(shutdown.close(), closing);
  await closing;
  assert.equal(closeFrontend.mock.callCount(), 1);
  assert.deepEqual(errors, [httpFailure, wsFailure]);
});

test('shutdown reports failures even when another task stalls until the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const failure = new Error('listener failed');
  t.mock.method(server, 'close', (done: (error: Error) => void) => done(failure));
  t.mock.method(wss, 'close', () => {});
  const errors: unknown[] = [];
  const shutdown = createGatewayShutdown(server, wss, { timeoutMs: 100, onError: error => errors.push(error) });
  const closing = shutdown.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, [failure]);
  t.mock.timers.tick(100);
  await closing;
  assert.equal(errors.length, 1);
});

test('shutdown closes signaling sessions cleanly, cancels a pending dial and reports frontend errors', async () => {
  let resolveAccepted: () => void;
  const accepted = new Promise<void>(resolve => { resolveAccepted = resolve; });
  let resolveClosed: () => void;
  const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
  const upstreamSockets = new Set<net.Socket>();
  const upstream = net.createServer(socket => {
    upstreamSockets.add(socket);
    socket.on('data', () => {});
    socket.once('close', () => { upstreamSockets.delete(socket); resolveClosed(); });
    resolveAccepted();
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const errors: unknown[] = [];
  const expected = new Error('frontend close failed');
  const shutdown = createGatewayShutdown(server, wss, {
    onError: error => errors.push(error), closeFrontend: async () => { throw expected; },
  });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => shutdown.track(ws, serveWebRtcSignal(ws, 'test-token')));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new WebSocket(`ws://127.0.0.1:${portOf(server)}`);
  try {
    await once(client, 'open', timeout());
    const offer = encodeEndpoint({ type: 'offer',
      sdp: `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 ${Array(32).fill('AA').join(':')}\r\n` });
    client.send(JSON.stringify({ type: 'offer', token: 'test-token', peerId: '123456789',
      idServer: `127.0.0.1:${portOf(upstream)}`, key: '', offer }));
    await accepted;
    const clientClosed = once(client, 'close', timeout());
    await shutdown.close();
    const [code] = await clientClosed;
    assert.equal(code, 1001);
    await closed;
    assert.deepEqual(errors, [expected]);
  } finally {
    client.terminate();
    for (const socket of upstreamSockets) socket.destroy();
    await shutdown.close();
    await closeServer(upstream);
  }
});

test('server entry point enforces proxy-aware and Render origins and exits on both termination signals', { timeout: 15_000 }, async () => {
  for (const { signal, trusted, render } of [
    { signal: 'SIGTERM', trusted: false, render: false },
    { signal: 'SIGINT', trusted: true, render: false },
    { signal: 'SIGTERM', trusted: false, render: true },
  ] as const) {
    const reservation = net.createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = portOf(reservation);
    await closeServer(reservation);
    const publicOrigin = 'https://rustdesk-web-client.onrender.com';
    const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), RENDER: String(render),
        RENDER_EXTERNAL_URL: render ? publicOrigin : '',
        RUSTDESK_GATEWAY_TOKEN: 'test-shutdown-token', RUSTDESK_ENABLE_WEBRTC: 'true',
        RUSTDESK_ALLOWED_ORIGINS: '', RUSTDESK_REQUIRE_ORIGIN: 'true',
        RUSTDESK_TRUSTED_PROXIES: trusted ? '127.0.0.1' : '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    const exited = once(child, 'exit', timeout());
    const clients: WebSocket[] = [];
    const connect = (origin: string, headers: Record<string, string> = {}, route = '/ws') => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`, { origin, headers: { Host: `LOCALHOST:${port}`, ...headers } });
      clients.push(ws);
      return ws;
    };
    try {
      const listening = new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error(`Gateway did not start: ${output}`)), 3_000);
        child.stdout.on('data', () => {
          if (output.includes('Gateway listening')) { clearTimeout(deadline); resolve(); }
        });
        child.once('exit', () => { clearTimeout(deadline); reject(new Error(`Gateway exited before startup: ${output}`)); });
      });
      await listening;
      for (const [origin, headers] of [
        [`http://localhost:${port + 1}`, {}],
        [`https://localhost:${port}`, {}],
        [`https://localhost:${port}`, { 'X-Forwarded-Proto': 'https,http' }],
        ...(!trusted ? [[`https://localhost:${port}`, { 'X-Forwarded-Proto': 'https' }]] : []),
        ...(render ? [
          ['http://rustdesk-web-client.onrender.com', {}],
          ['https://attacker.onrender.com', { Host: 'attacker.onrender.com', 'X-Forwarded-Proto': 'https' }],
        ] : []),
      ] as Array<[string, Record<string, string>]>) {
        const ws = connect(origin, headers);
        await assert.rejects(once(ws, 'open', timeout()), /socket hang up/);
      }
      const desktop = connect(render ? publicOrigin : `http://localhost:${port}`);
      const signaling = connect(render ? publicOrigin : `${trusted ? 'https' : 'http'}://localhost:${port}`,
        trusted ? { 'X-Forwarded-Proto': 'https' } : {}, '/ws/webrtc');
      await Promise.all([once(desktop, 'open', timeout()), once(signaling, 'open', timeout())]);
      const closed = [once(desktop, 'close', timeout()), once(signaling, 'close', timeout())];
      child.kill(signal);
      for (const [code] of await Promise.all(closed)) assert.equal(code, 1001);
      const [code, exitSignal] = await exited;
      assert.equal(code, 0, output);
      assert.equal(exitSignal, null, output);
    } finally {
      for (const client of clients) client.terminate();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
  }
});

test('precompressed assets negotiate encodings, preserve content types and support conditional requests', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-encoding-'));
  const source = Buffer.from('export const desktop = "remote";'.repeat(200));
  await fs.mkdir(path.join(dir, 'assets'));
  const html = Buffer.from('<!doctype html><title>rustdesk</title>' + ' '.repeat(1200));
  const indexFile = path.join(dir, 'index.html');
  const file = path.join(dir, 'assets/app-ABcd1234.js');
  await Promise.all([
    fs.writeFile(indexFile, html),
    fs.writeFile(indexFile + '.br', brotliCompressSync(html)),
    fs.writeFile(file, source),
    fs.writeFile(file + '.br', brotliCompressSync(source)),
    fs.writeFile(file + '.gz', gzipSync(source)),
  ]);
  const app = express();
  serveProductionFiles(app, dir);
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await closeServer(server); await fs.rm(dir, { recursive: true, force: true }); });
  const rootRes = await request(server, '/', 'GET', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers['content-encoding'], 'br');
  assert.match(rootRes.headers['content-type']!, /text\/html/);
  assert.equal(rootRes.headers['cache-control'], 'no-store');
  assert.equal(rootRes.headers['cdn-cache-control'], 'no-store');
  assert.deepEqual(brotliDecompressSync(rootRes.bytes), html);
  for (const [accepted, expected] of [['br, gzip', 'br'], ['br;q=0.1, gzip;q=0.9', 'gzip'], ['gzip;q=0, br;q=0', undefined], ['br;q=0.5, identity;q=1', undefined]] as const) {
    const result = await request(server, '/assets/app-ABcd1234.js', 'GET', { 'Accept-Encoding': accepted });
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-encoding'], expected);
    assert.match(result.headers['content-type']!, /javascript/);
    assert.match(result.headers.vary!, /Accept-Encoding/);
    assert.match(result.headers['cache-control']!, /immutable/);
    const plain = expected === 'br' ? brotliDecompressSync(result.bytes) : expected === 'gzip' ? gunzipSync(result.bytes) : result.bytes;
    assert.deepEqual(plain, source);
  }
  const encoded = await request(server, '/assets/app-ABcd1234.js', 'GET', { 'Accept-Encoding': 'br' });
  const head = await request(server, '/assets/app-ABcd1234.js', 'HEAD', { 'Accept-Encoding': 'br' });
  assert.equal(head.bytes.length, 0);
  assert.equal(head.headers['content-length'], String(encoded.bytes.length));
  const cached = await request(server, '/assets/app-ABcd1234.js', 'GET', { 'Accept-Encoding': 'br', 'If-None-Match': encoded.headers.etag });
  assert.equal(cached.status, 304);
  assert.equal(cached.bytes.length, 0);
  assert.equal((await request(server, '/assets/missing-ABcd1234.js', 'GET', { 'Accept-Encoding': 'br' })).status, 404);
});

test('precompressAssets writes Brotli and gzip copies of finalized dynamic-import bundles', async t => {
  const { build } = await import('vite');
  const { precompressAssets } = await import('../build/precompress.ts');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-precompress-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const outDir = path.join(root, 'dist');
  await fs.writeFile(path.join(root, 'lazy.js'), `export const payload = ${JSON.stringify('audio-worklet-'.repeat(120))};\n`);
  await fs.writeFile(path.join(root, 'entry.js'),
    `const pad = ${JSON.stringify('rustdesk-web-'.repeat(120))};\nglobalThis.__load = async () => pad + (await import('./lazy.js')).payload;\n`);
  await fs.writeFile(path.join(root, 'index.html'), '<!doctype html><script type="module" src="/entry.js"></script>\n');
  await build({
    root,
    logLevel: 'silent',
    plugins: [precompressAssets()],
    build: { outDir, emptyOutDir: true },
  });
  const assetsDir = path.join(outDir, 'assets');
  const entries = await fs.readdir(assetsDir);
  const brFiles = entries.filter(name => name.endsWith('.br'));
  assert.ok(brFiles.length >= 2, `Expected precompressed assets, found: ${entries.join(', ')}`);
  for (const name of entries) {
    if (!name.endsWith('.br') && !name.endsWith('.gz')) continue;
    const raw = await fs.readFile(path.join(assetsDir, name.slice(0, -3)));
    const compressed = await fs.readFile(path.join(assetsDir, name));
    const decoded = name.endsWith('.br') ? brotliDecompressSync(compressed) : gunzipSync(compressed);
    assert.deepEqual(decoded, raw, `${name} must match its finalized uncompressed asset byte-for-byte`);
    assert.ok(!decoded.toString('utf8').includes('__VITE_PRELOAD__'), `${name} must not contain unreplaced __VITE_PRELOAD__`);
  }
});

test('serveProductionFiles retains one previous build of fingerprinted assets and prunes older builds', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-asset-history-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // Hidden deployment directories are outside the public URL path.
  const distDir = path.join(root, '.deploy', 'dist');
  const historyDir = path.join(root, '.data', 'history');

  const writeBuild = async (buildHash: string, chunkName: string, bodyText: string) => {
    await fs.rm(distDir, { recursive: true, force: true });
    await fs.mkdir(path.join(distDir, 'assets'), { recursive: true });
    const entrySrc = Buffer.from(`console.log("${buildHash}");`);
    const chunkSrc = Buffer.from(bodyText);
    await Promise.all([
      fs.writeFile(path.join(distDir, 'index.html'), `<!doctype html><script type="module" src="/assets/index-${buildHash}.js"></script>`),
      fs.writeFile(path.join(distDir, 'assets', `index-${buildHash}.js`), entrySrc),
      fs.writeFile(path.join(distDir, 'assets', chunkName), chunkSrc),
      fs.writeFile(path.join(distDir, 'assets', `${chunkName}.br`), brotliCompressSync(chunkSrc)),
      fs.writeFile(path.join(distDir, 'assets', `${chunkName}.gz`), gzipSync(chunkSrc)),
    ]);
  };

  // Build A
  await writeBuild('buildAAAA', 'Settings-AAAA1111.js', 'export const v = "A";');
  {
    const app = express();
    serveProductionFiles(app, distDir, { assetHistoryDir: historyDir });
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const res = await request(server, '/assets/Settings-AAAA1111.js');
      assert.equal(res.status, 200);
      assert.equal(res.body, 'export const v = "A";');
    } finally {
      await closeServer(server);
    }
  }

  // Build B: serves both Build B and Build A (plain + compressed)
  await writeBuild('buildBBBB', 'Settings-BBBB2222.js', 'export const v = "B";');
  {
    const app = express();
    serveProductionFiles(app, distDir, { assetHistoryDir: historyDir });
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const curr = await request(server, '/assets/Settings-BBBB2222.js');
      assert.equal(curr.status, 200);
      assert.equal(curr.body, 'export const v = "B";');

      const page = await request(server, '/settings/network');
      assert.equal(page.status, 200);
      assert.match(page.body, /index-buildBBBB\.js/);

      const currBr = await request(server, '/assets/Settings-BBBB2222.js', 'GET', { 'Accept-Encoding': 'br' });
      assert.equal(currBr.status, 200);
      assert.equal(brotliDecompressSync(currBr.bytes).toString('utf8'), curr.body);

      const prevPlain = await request(server, '/assets/Settings-AAAA1111.js');
      assert.equal(prevPlain.status, 200);
      assert.match(prevPlain.headers['cache-control']!, /immutable/);
      assert.equal(prevPlain.body, 'export const v = "A";');

      const prevBr = await request(server, '/assets/Settings-AAAA1111.js', 'GET', { 'Accept-Encoding': 'br' });
      assert.equal(prevBr.status, 200);
      assert.equal(prevBr.headers['content-encoding'], 'br');
      assert.match(prevBr.headers['cache-control']!, /immutable/);
      assert.equal(brotliDecompressSync(prevBr.bytes).toString('utf8'), 'export const v = "A";');

      const missing = await request(server, '/assets/Missing-CCCC9999.js');
      assert.equal(missing.status, 404);
    } finally {
      await closeServer(server);
    }
  }

  // Build C: serves Build C and Build B, prunes Build A
  await writeBuild('buildCCCC', 'Settings-CCCC3333.js', 'export const v = "C";');
  {
    const app = express();
    serveProductionFiles(app, distDir, { assetHistoryDir: historyDir });
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      assert.equal((await request(server, '/assets/Settings-CCCC3333.js')).status, 200);
      assert.equal((await request(server, '/assets/Settings-BBBB2222.js')).status, 200);
      assert.equal((await request(server, '/assets/Settings-AAAA1111.js')).status, 404);
    } finally {
      await closeServer(server);
    }
  }
});

test('asset history pruning leaves foreign files, directories, unmarked prefix dirs, and symlinks untouched', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-asset-foreign-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const distDir = path.join(root, 'dist');
  const historyDir = path.join(root, 'history');
  await fs.mkdir(path.join(historyDir, 'other-app'), { recursive: true });
  await fs.mkdir(path.join(historyDir, 'rd-web-assets-ZZZZ9999'), { recursive: true });
  await fs.mkdir(path.join(historyDir, '.rd-web-assets-tmp-99999-abcd'), { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(historyDir, 'sessions.json'), '{"keep":true}', 'utf8'),
    fs.writeFile(path.join(historyDir, 'manifest.json'), 'foreign', 'utf8'),
    fs.writeFile(path.join(historyDir, 'other-app', 'data.txt'), 'keep-dir', 'utf8'),
    fs.writeFile(path.join(historyDir, '.rd-web-assets-tmp-99999-abcd', 'partial.js'), 'other-proc', 'utf8'),
  ]);
  if (process.platform !== 'win32') {
    await fs.symlink(path.join(historyDir, 'other-app'), path.join(historyDir, 'rd-web-assets-LINK1234'));
  }

  const deploy = async (buildHash: string, chunkName: string) => {
    await fs.rm(distDir, { recursive: true, force: true });
    await fs.mkdir(path.join(distDir, 'assets'), { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(distDir, 'index.html'), `<!doctype html><script type="module" src="/assets/index-${buildHash}.js"></script>`),
      fs.writeFile(path.join(distDir, 'assets', `index-${buildHash}.js`), `console.log("${buildHash}");`),
      fs.writeFile(path.join(distDir, 'assets', chunkName), `export const v = "${buildHash}";`),
    ]);
    const app = express();
    serveProductionFiles(app, distDir, { assetHistoryDir: historyDir });
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server;
  };

  for (const [hash, chunk] of [
    ['buildAAAA', 'App-AAAA1111.js'],
    ['buildBBBB', 'App-BBBB2222.js'],
  ] as const) {
    const server = await deploy(hash, chunk);
    await closeServer(server);
  }

  const serverC = await deploy('buildCCCC', 'App-CCCC3333.js');
  try {
    assert.equal((await request(serverC, '/assets/App-BBBB2222.js')).status, 200);
    assert.equal((await request(serverC, '/assets/App-AAAA1111.js')).status, 404);
  } finally {
    await closeServer(serverC);
  }

  assert.equal(await fs.readFile(path.join(historyDir, 'sessions.json'), 'utf8'), '{"keep":true}');
  assert.equal(await fs.readFile(path.join(historyDir, 'manifest.json'), 'utf8'), 'foreign');
  assert.equal(await fs.readFile(path.join(historyDir, 'other-app', 'data.txt'), 'utf8'), 'keep-dir');
  assert.equal(await fs.readFile(path.join(historyDir, '.rd-web-assets-tmp-99999-abcd', 'partial.js'), 'utf8'), 'other-proc');
  assert.equal((await fs.stat(path.join(historyDir, 'rd-web-assets-ZZZZ9999'))).isDirectory(), true);
  if (process.platform !== 'win32') {
    assert.equal((await fs.lstat(path.join(historyDir, 'rd-web-assets-LINK1234'))).isSymbolicLink(), true);
  }

  const entries = (await fs.readdir(historyDir)).filter(name => name.startsWith('rd-web-assets-'));
  assert.deepEqual(entries.sort(), [
    'rd-web-assets-LINK1234',
    'rd-web-assets-ZZZZ9999',
    'rd-web-assets-buildBBBB',
    'rd-web-assets-buildCCCC',
  ].filter(name => process.platform !== 'win32' || name !== 'rd-web-assets-LINK1234'));
});

test('asset history refuses to replace foreign or unreadable manifest files', async t => {
  for (const manifestContent of ['{"foo":1}', 'not json']) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-asset-manifest-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const distDir = path.join(root, 'dist');
    const historyDir = path.join(root, 'history');
    await fs.mkdir(path.join(distDir, 'assets'), { recursive: true });
    await fs.mkdir(historyDir, { recursive: true });
    const manifestPath = path.join(historyDir, '.rd-web-assets.json');
    await Promise.all([
      fs.writeFile(path.join(distDir, 'index.html'), '<!doctype html><script type="module" src="/assets/index-buildAAAA.js"></script>'),
      fs.writeFile(path.join(distDir, 'assets', 'index-buildAAAA.js'), 'console.log("A");'),
      fs.writeFile(path.join(distDir, 'assets', 'App-AAAA1111.js'), 'export const a = 1;'),
      fs.writeFile(manifestPath, manifestContent, 'utf8'),
    ]);

    const errors: unknown[] = [];
    const app = express();
    serveProductionFiles(app, distDir, {
      assetHistoryDir: historyDir,
      onError: error => errors.push(error),
    });
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      assert.equal(errors.length, 1);
      assert.equal(await fs.readFile(manifestPath, 'utf8'), manifestContent);
      const snapshotDirs = (await fs.readdir(historyDir)).filter(name => name.startsWith('rd-web-assets-'));
      assert.deepEqual(snapshotDirs, []);
      const res = await request(server, '/assets/App-AAAA1111.js');
      assert.equal(res.status, 200);
      assert.equal(res.body, 'export const a = 1;');
    } finally {
      await closeServer(server);
    }
  }
});

test('asset history tolerates an existing owned snapshot created concurrently', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-asset-race-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const distDir = path.join(root, 'dist');
  const historyDir = path.join(root, 'history');
  const nextSnapshotDir = path.join(historyDir, 'rd-web-assets-buildNEXT');
  await fs.mkdir(path.join(distDir, 'assets'), { recursive: true });
  await fs.mkdir(path.join(historyDir, 'rd-web-assets-buildPREV'), { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(historyDir, 'rd-web-assets-buildPREV', '.rd-web-assets-snapshot'), ''),
    fs.writeFile(path.join(historyDir, 'rd-web-assets-buildPREV', 'App-PREV1111.js'), 'export const prev = 1;'),
    fs.writeFile(path.join(historyDir, '.rd-web-assets.json'), JSON.stringify({
      owner: 'rustdesk-web-client',
      version: 1,
      currentHash: 'buildPREV',
    })),
    fs.writeFile(path.join(distDir, 'index.html'), '<!doctype html><script type="module" src="/assets/index-buildNEXT.js"></script>'),
    fs.writeFile(path.join(distDir, 'assets', 'index-buildNEXT.js'), 'console.log("NEXT");'),
    fs.writeFile(path.join(distDir, 'assets', 'App-NEXT2222.js'), 'export const next = 2;'),
  ]);

  const realRenameSync = fsSync.renameSync;
  let injectedRace = false;
  t.mock.method(fsSync, 'renameSync', (oldPath: fsSync.PathLike, newPath: fsSync.PathLike) => {
    if (!injectedRace && path.resolve(String(newPath)) === path.resolve(nextSnapshotDir)) {
      injectedRace = true;
      fsSync.mkdirSync(nextSnapshotDir, { recursive: true });
      fsSync.writeFileSync(path.join(nextSnapshotDir, '.rd-web-assets-snapshot'), '');
      fsSync.writeFileSync(path.join(nextSnapshotDir, 'App-NEXT2222.js'), 'export const next = 2;');
    }
    return realRenameSync(oldPath, newPath);
  });

  const errors: unknown[] = [];
  const app = express();
  serveProductionFiles(app, distDir, { assetHistoryDir: historyDir, onError: error => errors.push(error) });
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    assert.equal(injectedRace, true, 'test must hit the renameSync collision path');
    assert.deepEqual(errors, [], 'concurrent owned snapshot creation must be absorbed');
    const entries = await fs.readdir(historyDir);
    assert.equal(entries.some(name => name.startsWith('.rd-web-assets-tmp-')), false, 'temp dir must be cleaned up');
    assert.equal((await request(server, '/assets/App-NEXT2222.js')).status, 200);
    assert.equal((await request(server, '/assets/App-PREV1111.js')).status, 200);
  } finally {
    await closeServer(server);
  }
});
