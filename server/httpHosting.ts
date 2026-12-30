import express, { type Express } from 'express';
import crypto from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import type { WebSocket, WebSocketServer } from 'ws';

const FINGERPRINTED_ASSET_RE = /-[A-Za-z0-9_-]{8,}\.[^.]+(?:\.(?:br|gz))?$/;
const VALID_BUILD_HASH_RE = /^[\w-]{8,64}$/;
const ASSET_MANIFEST = '.rd-web-assets.json';
const ASSET_MANIFEST_OWNER = 'rustdesk-web-client';
const ASSET_MANIFEST_VERSION = 1;
const SNAPSHOT_PREFIX = 'rd-web-assets-';
const SNAPSHOT_MARKER = '.rd-web-assets-snapshot';
const TMP_PREFIX = '.rd-web-assets-tmp-';

export interface ProductionFilesOptions {
  assetHistoryDir?: string;
  onError?: (error: unknown) => void;
}

function indexPrecompressedFiles(distDir: string): Set<string> {
  const index = new Set<string>();
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && (entry.name.endsWith('.br') || entry.name.endsWith('.gz'))) {
        index.add(fullPath);
      }
    }
  };
  walk(path.resolve(distDir));
  return index;
}

// Keep API misses out of both the production SPA and Vite's development fallback.
export function installApiNotFound(app: Express): void {
  app.use('/api', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({ error: 'API endpoint not found' });
  });
}

// The content hash also changes on rebuilds that keep the same package version.
export function clientEntryHash(distDir: string, requireClient = false): string | undefined {
  const index = path.join(distDir, 'index.html');
  if (!requireClient && !existsSync(index)) return;
  const html = readFileSync(index, 'utf8');
  const build = html.match(/<script\b[^>]*\bsrc="\/assets\/index-([\w-]{8,64})\.js"/)?.[1];
  // A source-only gateway can run without a client. Packaged deployments
  // must have their own complete entry before listening or rotating history.
  if (requireClient) {
    if (!build || !/^\s*<(?:!doctype html|html)\b/i.test(html)) throw new Error('Invalid client/index.html');
    const script = readFileSync(path.join(distDir, 'assets', `index-${build}.js`), 'utf8').trimStart();
    if (!script || script.startsWith('<')) throw new Error('Invalid client entry script');
  }
  return build;
}

// Never advertise metadata from another build during a rolling deployment.
export function clientReleaseHeaders(distDir: string, requireClient = false): Record<string, string> {
  const build = clientEntryHash(distDir, requireClient);
  if (!build) return {};
  const headers = { 'X-RustDesk-Client': build };
  try {
    const release = JSON.parse(readFileSync(path.join(distDir, 'version.json'), 'utf8'));
    // Some releases use a Latin-1 letter suffix. Keep the value safe for
    // Node's single-byte HTTP headers without losing the matching build time.
    if (release?.build === build && typeof release.version === 'string' &&
        /^[\w.+À-ÖØ-öø-ÿ-]{1,64}$/.test(release.version) && Number.isSafeInteger(release.builtAt)) {
      return {
        ...headers,
        'X-RustDesk-Client-Version': release.version,
        'X-RustDesk-Client-Time': String(release.builtAt),
      };
    }
  } catch {
    // Older deployments may only have the entry hash.
  }
  return headers;
}

type AssetManifestState = {
  status: 'missing' | 'owned' | 'foreign';
  currentHash?: string;
  previousHash?: string;
};

function readAssetManifest(manifestPath: string): AssetManifestState {
  try {
    const stat = lstatSync(manifestPath);
    if (!stat.isFile()) return { status: 'foreign' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    return { status: 'foreign' };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'foreign' };
    const record = parsed as Record<string, unknown>;
    if (record.owner !== ASSET_MANIFEST_OWNER || record.version !== ASSET_MANIFEST_VERSION) {
      return { status: 'foreign' };
    }
    return {
      status: 'owned',
      currentHash: typeof record.currentHash === 'string' && VALID_BUILD_HASH_RE.test(record.currentHash)
        ? record.currentHash : undefined,
      previousHash: typeof record.previousHash === 'string' && VALID_BUILD_HASH_RE.test(record.previousHash)
        ? record.previousHash : undefined,
    };
  } catch {
    return { status: 'foreign' };
  }
}

function isOwnedSnapshotDir(dirPath: string): boolean {
  try {
    return lstatSync(dirPath).isDirectory() && existsSync(path.join(dirPath, SNAPSHOT_MARKER));
  } catch {
    return false;
  }
}

function entryExists(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function preparePreviousAssetsDir(
  distDir: string,
  assetHistoryDir: string,
  onError?: (error: unknown) => void,
): string | null {
  const currentHash = clientEntryHash(distDir);
  const currentAssetsDir = path.join(distDir, 'assets');
  if (!currentHash || !VALID_BUILD_HASH_RE.test(currentHash) || !existsSync(currentAssetsDir)) {
    return null;
  }
  try {
    const resolvedHistory = path.resolve(assetHistoryDir);
    mkdirSync(resolvedHistory, { recursive: true, mode: 0o700 });
    const manifestPath = path.join(resolvedHistory, ASSET_MANIFEST);
    const manifest = readAssetManifest(manifestPath);
    if (manifest.status === 'foreign') {
      throw new Error('Refusing to replace a non-owned asset history manifest.');
    }
    const nextPreviousHash = manifest.currentHash && manifest.currentHash !== currentHash
      ? manifest.currentHash
      : manifest.previousHash && manifest.previousHash !== currentHash
        ? manifest.previousHash
        : undefined;

    const currentSnapshotName = `${SNAPSHOT_PREFIX}${currentHash}`;
    const currentSnapshotDir = path.join(resolvedHistory, currentSnapshotName);
    if (!isOwnedSnapshotDir(currentSnapshotDir)) {
      if (entryExists(currentSnapshotDir)) {
        throw new Error(`Refusing to overwrite non-owned entry ${currentSnapshotName} in asset history.`);
      }
      const tmpDir = path.join(resolvedHistory, `${TMP_PREFIX}${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      try {
        for (const entry of readdirSync(currentAssetsDir, { withFileTypes: true })) {
          if (!entry.isFile() || !FINGERPRINTED_ASSET_RE.test(entry.name)) continue;
          copyFileSync(path.join(currentAssetsDir, entry.name), path.join(tmpDir, entry.name));
        }
        writeFileSync(path.join(tmpDir, SNAPSHOT_MARKER), '', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        renameSync(tmpDir, currentSnapshotDir);
      } catch (error) {
        rmSync(tmpDir, { recursive: true, force: true });
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (!((code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EACCES') && isOwnedSnapshotDir(currentSnapshotDir))) {
          throw error;
        }
      }
    }

    const tmpManifest = path.join(resolvedHistory, `${TMP_PREFIX}manifest-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      const nextManifest = {
        owner: ASSET_MANIFEST_OWNER,
        version: ASSET_MANIFEST_VERSION,
        currentHash,
        ...(nextPreviousHash ? { previousHash: nextPreviousHash } : {}),
      };
      writeFileSync(tmpManifest, JSON.stringify(nextManifest), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      renameSync(tmpManifest, manifestPath);
    } catch (error) {
      rmSync(tmpManifest, { force: true });
      throw error;
    }

    const keepPreviousName = nextPreviousHash ? `${SNAPSHOT_PREFIX}${nextPreviousHash}` : null;
    for (const entry of readdirSync(resolvedHistory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(SNAPSHOT_PREFIX)) continue;
      const hashSuffix = entry.name.slice(SNAPSHOT_PREFIX.length);
      if (!VALID_BUILD_HASH_RE.test(hashSuffix)) continue;
      if (entry.name === currentSnapshotName || entry.name === keepPreviousName) continue;
      const fullPath = path.join(resolvedHistory, entry.name);
      if (existsSync(path.join(fullPath, SNAPSHOT_MARKER))) {
        rmSync(fullPath, { recursive: true, force: true });
      }
    }

    if (!keepPreviousName) return null;
    const prevDir = path.join(resolvedHistory, keepPreviousName);
    return isOwnedSnapshotDir(prevDir) ? prevDir : null;
  } catch (error) {
    onError?.(error);
    return null;
  }
}

export function serveProductionFiles(app: Express, distDir: string, options?: ProductionFilesOptions): void {
  const resolvedDistDir = path.resolve(distDir);
  const distPrefix = resolvedDistDir + path.sep;
  const precompressed = indexPrecompressedFiles(resolvedDistDir);
  const previousAssetsDir = options?.assetHistoryDir
    ? preparePreviousAssetsDir(resolvedDistDir, options.assetHistoryDir, options.onError)
    : null;
  const precompressedPrevious = previousAssetsDir ? indexPrecompressedFiles(previousAssetsDir) : new Set<string>();
  const previousPrefix = previousAssetsDir ? path.resolve(previousAssetsDir) + path.sep : '';
  const cacheHeaders = (filename: string): Record<string, string> => {
    const relative = path.relative(resolvedDistDir, filename);
    if (/\.html?$/.test(relative) || relative === 'sw.js' || relative === 'version.json' ||
        relative === 'theme-bootstrap.js' || relative.endsWith('.webmanifest')) {
      return { 'Cache-Control': 'no-store', 'CDN-Cache-Control': 'no-store' };
    }
    const versionedAsset = relative.startsWith(`assets${path.sep}`)
      && /-[A-Za-z0-9_-]{8,}\.[^.]+$/.test(path.basename(filename));
    return { 'Cache-Control': versionedAsset ? 'public, max-age=31536000, immutable' : 'no-cache' };
  };
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let pathname: string;
    try { pathname = decodeURIComponent(req.path); } catch { return next(); }
    if (pathname === '/') pathname = '/index.html';
    if (!/\.(?:js|css|html|svg|json|webmanifest)$/.test(pathname)) return next();
    const filename = path.resolve(resolvedDistDir, `.${pathname}`);
    if (!filename.startsWith(distPrefix)) return next();
    res.vary('Accept-Encoding');
    const weights = new Map<string, number>();
    for (const item of (req.headers['accept-encoding'] ?? '').toLowerCase().split(',')) {
      const [name, ...parameters] = item.trim().split(';');
      const quality = parameters.find(value => value.trim().startsWith('q='))?.trim().slice(2);
      const value = quality === undefined ? 1 : Number(quality);
      weights.set(name, Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0);
    }
    const variants = (['br', 'gzip'] as const).map(encoding => ({
      encoding, quality: weights.get(encoding) ?? weights.get('*') ?? 0,
    })).filter(variant => variant.quality > 0 && variant.quality >= (weights.get('identity') ?? 0))
      .sort((a, b) => b.quality - a.quality);
    for (const { encoding } of variants) {
      const compressed = `${filename}.${encoding === 'br' ? 'br' : 'gz'}`;
      if (!precompressed.has(compressed)) continue;
      res.type(path.extname(filename));
      // Express 5 checks all path segments for dotfiles. Keep deployment paths outside that check.
      res.sendFile(path.relative(resolvedDistDir, compressed), {
        root: resolvedDistDir,
        headers: { ...cacheHeaders(filename), 'Content-Encoding': encoding },
      }, error => {
        if (error) next(error);
      });
      return;
    }
    if (previousAssetsDir && pathname.startsWith('/assets/') && !existsSync(filename)) {
      const assetBase = pathname.slice('/assets/'.length);
      if (!assetBase.includes('/') && /-[A-Za-z0-9_-]{8,}\.[^.]+$/.test(assetBase)) {
        const prevFilename = path.resolve(previousAssetsDir, assetBase);
        if (prevFilename.startsWith(previousPrefix)) {
          for (const { encoding } of variants) {
            const compressed = `${prevFilename}.${encoding === 'br' ? 'br' : 'gz'}`;
            if (!precompressedPrevious.has(compressed)) continue;
            res.type(path.extname(prevFilename));
            res.sendFile(path.relative(previousAssetsDir, compressed), {
              root: previousAssetsDir,
              headers: { 'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Encoding': encoding },
            }, error => {
              if (error) next(error);
            });
            return;
          }
        }
      }
    }
    next();
  });
  app.use(express.static(distDir, {
    setHeaders: (res, filename) => {
      for (const [name, value] of Object.entries(cacheHeaders(filename))) res.setHeader(name, value);
    },
  }));
  if (previousAssetsDir) {
    app.use('/assets', express.static(previousAssetsDir, {
      setHeaders: res => {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }));
  }
  // A stale asset URL must not receive index.html with a successful status.
  app.use('/assets', (_req, res) => res.sendStatus(404));
  const index = path.join(resolvedDistDir, 'index.html');
  app.get('/{*splat}', (_req, res, next) => {
    res.sendFile('index.html', { root: resolvedDistDir, headers: cacheHeaders(index) }, error => {
      if (error) next(error);
    });
  });
}

interface ShutdownOptions {
  timeoutMs?: number;
  closeFrontend?: () => Promise<void>;
  onError: (error: unknown) => void;
}

export function createGatewayShutdown(httpServer: Server, wss: WebSocketServer, options: ShutdownOptions) {
  const sockets = new Set<Socket>();
  const sessions = new Map<WebSocket, () => void>();
  let stopping = false;
  let shutdown: Promise<void> | undefined;
  httpServer.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (stopping) socket.destroy();
  });

  const closeSession = (ws: WebSocket, cleanup: () => void) => {
    // Start the close handshake with a service-restart reason before the session
    // cleanup would otherwise use a normal-disconnect code.
    try {
      if (ws.readyState === ws.OPEN) ws.close(1001, 'Gateway shutting down');
    } catch (error) {
      options.onError(error);
      ws.terminate();
    } finally {
      try { cleanup(); } catch (error) { options.onError(error); }
    }
  };

  return {
    get stopping() { return stopping; },
    track(ws: WebSocket, cleanup: () => void): void {
      if (stopping) {
        closeSession(ws, cleanup);
        return;
      }
      sessions.set(ws, cleanup);
      ws.once('close', () => sessions.delete(ws));
    },
    close(): Promise<void> {
      if (shutdown) return shutdown;
      stopping = true;
      shutdown = new Promise<void>(resolve => {
        const deadline = setTimeout(() => {
          for (const ws of wss.clients) ws.terminate();
          for (const socket of sockets) socket.destroy();
          resolve();
        }, options.timeoutMs ?? 3_000);
        const httpClosed = new Promise<void>((done, reject) => httpServer.close(error => {
          if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else done();
        }));
        const wsClosed = new Promise<void>((done, reject) => wss.close(error => error ? reject(error) : done()));
        for (const [ws, cleanup] of sessions) closeSession(ws, cleanup);
        sessions.clear();
        // Also cover an upgraded connection not yet registered as a session.
        for (const ws of wss.clients) {
          if (ws.readyState === ws.OPEN) closeSession(ws, () => {});
        }
        const frontendClosed = Promise.resolve().then(() => options.closeFrontend?.());
        // Report each failure immediately, even if another task stalls until forced shutdown.
        const closing = [httpClosed, wsClosed, frontendClosed].map(task => task.catch(options.onError));
        void Promise.allSettled(closing).then(() => {
          clearTimeout(deadline);
          resolve();
        });
      });
      return shutdown;
    },
  };
}
