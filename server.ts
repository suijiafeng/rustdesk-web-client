import { logGatewayIssue } from './server/errorLog.ts';
import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { buildWebRtcIceServers, BUNDLED, CLIENT_DIR, getRuntimeConfig } from './server/config.ts';
import { GatewayMetrics, startMetricsReporting } from './server/gatewayMetrics.ts';
import { buildSessionCookie, GatewaySessionStore, parseCookieHeader } from './server/gatewaySession.ts';
import { cleanupGatewayWebRtc } from './server/gatewayWebRtc.ts';
import { asyncRoute, createGatewayAccess } from './server/httpAccess.ts';
import { clientReleaseHeaders, createGatewayShutdown, installApiNotFound, serveProductionFiles } from './server/httpHosting.ts';
import { serveWebRtcSignal } from './server/webrtcSignal.ts';
import { redactLog } from './server/security.ts';
import { serveSocket } from './server/session.ts';
import { GatewaySessionRegistry } from './server/sessionRegistry.ts';
import { devFsDeny } from './build/devFsDeny.ts';
import { AppError, errorPayload } from './shared/errors.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function contentSecurityPolicy(secure: boolean): string {
  return [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    // Direct WSS endpoints are user-configurable. Local HTTP also needs plain WebSocket.
    secure ? "connect-src 'self' wss:" : "connect-src 'self' ws: wss:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
  ].join('; ');
}

const httpPolicy = contentSecurityPolicy(false);
const httpsPolicy = contentSecurityPolicy(true);

function invalidRequest(detail: string) {
  return { error: detail, code: 'INVALID_REQUEST', stage: 'input', detail };
}

function hasRequestBody(req: http.IncomingMessage): boolean {
  return req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) !== 0;
}

const emptyRequest: express.RequestHandler = (req, res, next) => {
  if (/[?#]/.test(req.originalUrl) || hasRequestBody(req)) {
    res.status(400).json(invalidRequest('This endpoint accepts no parameters or request body.'));
    return;
  }
  next();
};

const parseJson = express.json({ limit: '4kb' });
function createTokenRequest(allowRemember: boolean): express.RequestHandler {
  return (req, res, next) => {
    res.setHeader('Vary', 'Cookie');
    const reject = (status: number) => {
      const detail = status === 413
        ? 'Request body too large.'
        : allowRemember
          ? 'Expected a JSON object with an optional token and remember flag.'
          : 'Expected a JSON object with an optional token.';
      res.status(status).json(invalidRequest(detail));
    };
    if (/[?#]/.test(req.originalUrl)) {
      res.status(400).json(invalidRequest('Query parameters are not allowed.'));
      return;
    }
    if (hasRequestBody(req) && !req.is('application/json')) return reject(415);
    parseJson(req, res, error => {
      // JSON parser errors may include the raw credential in their message or body.
      if (error) {
        if (error.status >= 400 && error.status < 500) return reject(error.status);
        return next(error);
      }
      // Express 5 leaves req.body undefined when no body was sent.
      if (req.body === undefined && !hasRequestBody(req)) req.body = {};
      const body: unknown = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(400);
      const record = body as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        if (key !== 'token' && !(allowRemember && key === 'remember')) return reject(400);
      }
      if (allowRemember && 'remember' in record && typeof record.remember !== 'boolean') {
        return reject(400);
      }
      next();
    });
  };
}
const tokenRequest = createTokenRequest(false);
const loginRequest = createTokenRequest(true);

const authErrorStatus: Partial<Record<AppError['code'], number>> = {
  INVALID_REQUEST: 400,
  GATEWAY_TOKEN_INVALID: 401,
  RATE_LIMITED: 429,
};

const handleHttpError: express.ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  if (!res.headersSent && error instanceof AppError) {
    const status = authErrorStatus[error.code];
    if (status !== undefined) {
      res.status(status).json({ error: error.detail, ...errorPayload(error) });
      return;
    }
  }
  logGatewayIssue('http.exception', error);
  // Express's default handler would log the original error, which may contain credentials.
  if (res.headersSent) {
    if (!res.writableEnded) res.destroy();
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(500).json({ error: 'Internal server error' });
};

function rejectUpgrade(socket: Duplex, status: string, inputError?: string): void {
  const deadline = setTimeout(() => socket.destroy(), 1_000);
  deadline.unref();
  socket.once('error', () => socket.destroy());
  socket.once('close', () => clearTimeout(deadline));
  const body = inputError ? JSON.stringify(invalidRequest(inputError)) : '';
  const headers = body ? 'Content-Type: application/json\r\nCache-Control: no-store\r\n' : '';
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${headers}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    () => socket.destroy());
}

async function startServer() {
  const config = getRuntimeConfig();
  const { host, port, gatewayToken, webRtcEnabled } = config;
  const releaseHeaders = config.production ? clientReleaseHeaders(CLIENT_DIR, BUNDLED) : {};
  const app = express();
  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 4 * 1024 * 1024,
    perMessageDeflate: false,
  });
  const sessionRegistry = new GatewaySessionRegistry();
  const metrics = new GatewayMetrics();
  const gatewaySessions = await GatewaySessionStore.open({
    persistentAbsoluteTtlMs: config.sessionTtlDays * 24 * 60 * 60 * 1000,
    persistentIdleTtlMs: config.sessionIdleDays * 24 * 60 * 60 * 1000,
    storePath: gatewayToken && config.sessionStorePath ? config.sessionStorePath : undefined,
    tokenScope: gatewayToken,
    onError: error => logGatewayIssue('session.store', error),
  });
  const stopMetrics = startMetricsReporting(metrics);
  let closeFrontend: (() => Promise<void>) | undefined;
  const shutdown = createGatewayShutdown(httpServer, wss, {
    closeFrontend: async () => {
      const flushed = gatewaySessions.close();
      try {
        cleanupGatewayWebRtc();
        await closeFrontend?.();
      } finally {
        await flushed;
      }
    },
    onError: error => logGatewayIssue('shutdown', error),
  });

  const access = createGatewayAccess(config, gatewaySessions, metrics);
  const { checkOrigin, isSecureRequest, withAuth } = access;

  const requireWebRtc: express.RequestHandler = (_req, res, next) => {
    if (!webRtcEnabled) {
      res.status(403).json({ error: 'WebRTC is disabled' });
      return;
    }
    next();
  };

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.once('finish', () => {
      if (res.statusCode >= 400) {
        const event = req.path === '/api/webrtc/ice' ? 'http.ice'
          : req.path === '/api/health' ? 'http.health'
          : req.path.startsWith('/api/auth/') ? 'http.auth'
          : 'http.request';
        logGatewayIssue(event, undefined, res.statusCode);
      }
    });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', isSecureRequest(req) ? httpsPolicy : httpPolicy);
    if (shutdown.stopping) {
      res.setHeader('Connection', 'close');
      res.setHeader('Cache-Control', 'no-store');
      res.status(503).json({ error: 'Gateway shutting down' });
      return;
    }
    next();
  });

  const fallbackFaviconSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0b6bcb"/><rect x="6" y="8" width="20" height="13" rx="2.5" fill="none" stroke="#ffffff" stroke-width="2.2"/><path d="M12 24h8M16 21v3" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round"/></svg>';
  let faviconSvg = fallbackFaviconSvg;
  for (const candidate of [path.join(CLIENT_DIR, 'favicon.svg'), path.join(__dirname, 'public', 'favicon.svg')]) {
    try {
      faviconSvg = readFileSync(candidate, 'utf8');
      break;
    } catch {
      // Try next favicon location.
    }
  }

  app.get('/favicon.ico', (_req, res) => {
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(200).send(faviconSvg);
  });

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('CDN-Cache-Control', 'no-store');
    next();
  });

  // Keep GET for monitors and older clients. Browser checks use POST to avoid cached GET responses.
  const statusRoute = (path: string, handler: express.RequestHandler) => {
    app.route(path).get(emptyRequest, handler).post(emptyRequest, checkOrigin, handler);
  };

  statusRoute('/api/health', (_req, res) => {
    res.set(releaseHeaders);
    res.json({
      ok: true,
      service: 'rustdesk-web-gateway',
      authRequired: gatewayToken.length > 0,
      webRtcEnabled,
      supportsRelayPreference: true,
      supportsFileBinary: true,
    });
  });

  statusRoute('/api/auth/status', (req, res) => {
    res.setHeader('Vary', 'Cookie');
    const authRequired = gatewayToken.length > 0;
    res.json({
      authRequired,
      authenticated: access.isAuthenticated(req),
      persistentSessionDays: authRequired ? config.sessionTtlDays : 0,
    });
  });

  app.post('/api/auth/login', loginRequest, checkOrigin, withAuth('token', async (req, res) => {
    // Shutdown may have started while Express was reading the request body.
    if (shutdown.stopping) {
      res.status(503).json({ error: 'Gateway shutting down' });
      return;
    }
    if (gatewayToken.length > 0) {
      const now = Date.now();
      const persistent = req.body.remember === true && config.sessionTtlDays > 0;
      let sessionId: string;
      try {
        sessionId = await gatewaySessions.create(now, parseCookieHeader(req.headers.cookie), { persistent });
      } catch (error) {
        logGatewayIssue('http.auth', error, 503);
        res.status(503).json({ error: 'Failed to persist session.' });
        return;
      }
      res.setHeader('Set-Cookie', buildSessionCookie(sessionId, {
        secure: isSecureRequest(req),
        maxAgeSeconds: gatewaySessions.cookieMaxAgeSeconds(sessionId, now),
      }));
    }
    res.json({ ok: true, authenticated: true });
  }));

  app.post('/api/auth/logout', emptyRequest, checkOrigin, asyncRoute(async (req, res) => {
    res.setHeader('Vary', 'Cookie');
    const cookieId = parseCookieHeader(req.headers.cookie);
    if (cookieId) {
      try {
        await gatewaySessions.revoke(cookieId);
      } catch (error) {
        logGatewayIssue('http.auth', error, 503);
        res.status(503).json({ error: 'Failed to persist session revocation.' });
        return;
      }
    }
    res.setHeader('Set-Cookie', buildSessionCookie('', { secure: isSecureRequest(req), clear: true }));
    res.json({ ok: true, authenticated: gatewayToken.length === 0 });
  }));

  app.post('/api/webrtc/ice', tokenRequest, checkOrigin, requireWebRtc, withAuth('token-or-session', (_req, res) => {
    res.json({ iceServers: buildWebRtcIceServers(config.webRtcIce) });
  }));

  wss.on('error', (err) => {
    logGatewayIssue('websocket.server', err);
  });

  httpServer.on('clientError', (err, socket) => {
    logGatewayIssue('http.client', err, 400);
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  httpServer.on('upgrade', (request, socket, head) => {
    if (shutdown.stopping) {
      logGatewayIssue('upgrade.shutdown', undefined, 503);
      rejectUpgrade(socket, '503 Service Unavailable');
      return;
    }
    const pathname = request.url ?? '';
    if (!URL.canParse(`http://${request.headers.host ?? 'localhost'}`) || /[?#]/.test(pathname) || hasRequestBody(request)) {
      logGatewayIssue('upgrade.url', undefined, 400);
      rejectUpgrade(socket, '400 Bad Request', 'Invalid WebSocket upgrade request.');
      return;
    }

    if (!access.allowsOrigin(request)) {
      logGatewayIssue('upgrade.origin', undefined, 403);
      socket.destroy();
      return;
    }

    if (pathname !== '/ws' && pathname !== '/ws/webrtc') {
      logGatewayIssue('upgrade.path', undefined, 404);
      socket.destroy();
      return;
    }
    if (pathname === '/ws/webrtc' && !webRtcEnabled) {
      logGatewayIssue('upgrade.webrtc_disabled', undefined, 403);
      rejectUpgrade(socket, '403 Forbidden');
      return;
    }

    const admission = access.acquire(request, 'ws');
    if (!admission) {
      logGatewayIssue('upgrade.rate_limit', undefined, 429);
      rejectUpgrade(socket, '429 Too Many Requests');
      return;
    }
    socket.once('close', admission.release);
    if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }
    const sessionKey = access.sessionKey(request);
    const cookieAuthenticated = sessionKey !== null;
    wss.handleUpgrade(request, socket, head, (ws) => {
      if (pathname === '/ws/webrtc') ws.once('close', metrics.openSignaling());
      const cleanup = pathname === '/ws/webrtc'
        ? serveWebRtcSignal(ws, gatewayToken, admission, cookieAuthenticated)
        : serveSocket(ws, {
            token: gatewayToken,
            cookieAuthenticated,
            admission,
            sessionRegistry,
            metrics,
            mediaWebRtc: getRuntimeConfig().gatewayMediaWebRtc,
            buildMediaIceServers: () => buildWebRtcIceServers(getRuntimeConfig().webRtcIce),
          });
      if (sessionKey) {
        const untrack = gatewaySessions.trackSocket(sessionKey, () => {
          try {
            if (ws.readyState === ws.OPEN) ws.close(4001, 'Gateway session revoked');
          } catch {
            ws.terminate();
          }
          cleanup();
        }, ws);
        ws.once('close', untrack);
      }
      shutdown.track(ws, cleanup);
    });
  });

  installApiNotFound(app);
  if (!config.production) {
    const devDenyList = devFsDeny(
      config.sessionStorePath ? [config.sessionStorePath, `${config.sessionStorePath}.*`] : [],
    );
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, fs: { deny: devDenyList } },
      appType: 'spa',
    });
    closeFrontend = () => vite.close();
    const storePrefix = config.sessionStorePath && path.isAbsolute(config.sessionStorePath)
      ? config.sessionStorePath
      : '';
    app.use((req, res, next) => {
      let decoded = req.path;
      try {
        decoded = decodeURIComponent(req.path);
      } catch {
        // Let Vite/Express handle malformed URLs.
      }
      if (/(?:^|\/)\.data(?:\/|$)/i.test(decoded)) {
        res.sendStatus(404);
        return;
      }
      if (storePrefix) {
        const normalized = decoded.startsWith('/') ? decoded : `/${decoded}`;
        const resolved = path.resolve(__dirname, `.${normalized}`);
        const fsTarget = decoded.startsWith('/@fs/') ? decoded.slice(4) : '';
        if (
          resolved === storePrefix ||
          resolved.startsWith(`${storePrefix}.`) ||
          fsTarget === storePrefix ||
          fsTarget.startsWith(`${storePrefix}.`)
        ) {
          res.sendStatus(404);
          return;
        }
      }
      next();
    });
    app.use(vite.middlewares);
  } else {
    serveProductionFiles(app, CLIENT_DIR, {
      assetHistoryDir: config.assetHistoryDir || undefined,
      onError: error => logGatewayIssue('http.assets', error),
    });
  }

  app.use(handleHttpError);

  const stop = () => {
    void shutdown.close().then(() => {
      stopMetrics();
      process.exit(0);
    }, error => {
      logGatewayIssue('shutdown', error);
      stopMetrics();
      process.exit(1);
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  httpServer.listen(port, host, () => {
    console.log(redactLog(`RustDesk Web Gateway listening on http://${host}:${port}`));
  });
}

process.on('uncaughtExceptionMonitor', (error, origin) => logGatewayIssue(origin, error));

startServer().catch((err) => {
  logGatewayIssue('startup', err);
  const message = err instanceof Error ? err.message : String(err);
  console.error(redactLog(`Failed to start server: ${message}`));
  process.exit(1);
});
