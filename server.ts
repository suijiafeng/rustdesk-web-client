import { logGatewayIssue } from './server/errorLog.ts';
import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { GatewayAdmissionLimiter } from './server/admission.ts';
import { authenticateGateway } from './server/auth.ts';
import { buildWebRtcIceServers, getRuntimeConfig } from './server/config.ts';
import { buildSessionCookie, GatewaySessionStore, parseCookieHeader } from './server/gatewaySession.ts';
import { cleanupGatewayWebRtc } from './server/gatewayWebRtc.ts';
import { clientEntryHash, createGatewayShutdown, installApiNotFound, serveProductionFiles } from './server/httpHosting.ts';
import { serveWebRtcSignal } from './server/webrtcSignal.ts';
import { originAllowed, redactLog } from './server/security.ts';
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

function sendAuthError(res: express.Response, error: unknown): void {
  if (!(error instanceof AppError)) throw error;
  const status = error.code === 'RATE_LIMITED' ? 429 : error.code === 'INVALID_REQUEST' ? 400 : 401;
  res.status(status).json({ error: error.detail, ...errorPayload(error) });
}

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
  const { host, port, gatewayToken, webRtcEnabled, requireOrigin, clientAddress, requestProtocol } = config;
  const distDir = path.basename(__dirname) === 'dist'
    ? path.resolve(__dirname, 'client')
    : path.resolve(__dirname, 'dist/client');
  const clientHash = config.production ? clientEntryHash(distDir) : undefined;
  const app = express();
  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 4 * 1024 * 1024,
    perMessageDeflate: false,
  });
  const admissionLimiter = new GatewayAdmissionLimiter();
  const sessionRegistry = new GatewaySessionRegistry();
  const gatewaySessions = new GatewaySessionStore({
    persistentAbsoluteTtlMs: config.sessionTtlDays * 24 * 60 * 60 * 1000,
    persistentIdleTtlMs: config.sessionIdleDays * 24 * 60 * 60 * 1000,
    storePath: gatewayToken && config.sessionStorePath ? config.sessionStorePath : undefined,
    tokenScope: gatewayToken,
    onError: error => logGatewayIssue('session.store', error),
  });
  let closeFrontend: (() => Promise<void>) | undefined;
  const shutdown = createGatewayShutdown(httpServer, wss, {
    closeFrontend: () => {
      gatewaySessions.close();
      cleanupGatewayWebRtc();
      return closeFrontend?.() ?? Promise.resolve();
    },
    onError: error => logGatewayIssue('shutdown', error),
  });

  const isSecureRequest = (req: http.IncomingMessage): boolean =>
    requestProtocol(
      req.socket.remoteAddress,
      req.headers,
      Boolean((req.socket as { encrypted?: boolean }).encrypted),
    ) === 'https:';

  const checkOrigin: express.RequestHandler = (req, res, next) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const allowed = originAllowed(origin, req.headers.host ?? '', config.allowedOrigins, requireOrigin, {
      protocol: requestProtocol(
        req.socket.remoteAddress,
        req.headers,
        Boolean((req.socket as { encrypted?: boolean }).encrypted),
      ),
      allowLoopback: !config.production,
    });
    if (!allowed) {
      res.status(403).json({ error: 'Forbidden origin' });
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

  const faviconSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0b6bcb"/><rect x="6" y="8" width="20" height="13" rx="2.5" fill="none" stroke="#ffffff" stroke-width="2.2"/><path d="M12 24h8M16 21v3" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round"/></svg>';

  app.get(['/favicon.ico', '/favicon.svg'], (_req, res) => {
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
    if (clientHash) res.setHeader('X-RustDesk-Client', clientHash);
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
    const cookieId = parseCookieHeader(req.headers.cookie);
    const authenticated = !authRequired || gatewaySessions.verify(cookieId) !== null;
    res.json({
      authRequired,
      authenticated,
      persistentSessionDays: authRequired ? config.sessionTtlDays : 0,
    });
  });

  app.post('/api/auth/login', loginRequest, checkOrigin, (req, res) => {
    const admission = admissionLimiter.acquire(clientAddress(req.socket.remoteAddress, req.headers));
    if (!admission) {
      res.status(429).json({ error: 'Too many requests', code: 'RATE_LIMITED', stage: 'admission' });
      return;
    }
    try {
      authenticateGateway(gatewayToken, req.body.token, admission);
      if (gatewayToken.length > 0) {
        const now = Date.now();
        const persistent = req.body.remember === true && config.sessionTtlDays > 0;
        const sessionId = gatewaySessions.create(now, parseCookieHeader(req.headers.cookie), { persistent });
        const maxAgeSeconds = gatewaySessions.cookieMaxAgeSeconds(sessionId, now);
        res.setHeader('Set-Cookie', buildSessionCookie(sessionId, {
          secure: isSecureRequest(req),
          maxAgeSeconds,
        }));
      }
      res.json({ ok: true, authenticated: true });
    } catch (error) {
      sendAuthError(res, error);
    } finally {
      admission.release();
    }
  });

  app.post('/api/auth/logout', emptyRequest, checkOrigin, (req, res) => {
    res.setHeader('Vary', 'Cookie');
    const cookieId = parseCookieHeader(req.headers.cookie);
    if (cookieId) {
      try {
        gatewaySessions.revoke(cookieId);
      } catch (error) {
        logGatewayIssue('http.auth', error, 503);
        res.status(503).json({ error: 'Failed to persist session revocation.' });
        return;
      }
    }
    res.setHeader('Set-Cookie', buildSessionCookie('', { secure: isSecureRequest(req), clear: true }));
    res.json({ ok: true, authenticated: gatewayToken.length === 0 });
  });

  app.post('/api/webrtc/ice', tokenRequest, checkOrigin, (req, res) => {
    if (!webRtcEnabled) {
      res.status(403).json({ error: 'WebRTC is disabled' });
      return;
    }
    const admission = admissionLimiter.acquire(clientAddress(req.socket.remoteAddress, req.headers));
    if (!admission) {
      res.status(429).json({ error: 'Too many requests' });
      return;
    }
    try {
      const cookieId = parseCookieHeader(req.headers.cookie);
      const cookieAuthenticated = gatewayToken.length === 0 || gatewaySessions.verify(cookieId) !== null;
      authenticateGateway(gatewayToken, req.body.token, admission, cookieAuthenticated);
      res.json({ iceServers: buildWebRtcIceServers(config.webRtcIce) });
    } catch (error) {
      sendAuthError(res, error);
    } finally {
      admission.release();
    }
  });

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

    const origin = typeof request.headers.origin === 'string' ? request.headers.origin : '';
    if (!originAllowed(origin, request.headers.host ?? '', config.allowedOrigins, requireOrigin, {
      protocol: requestProtocol(request.socket.remoteAddress, request.headers),
      allowLoopback: !config.production,
    })) {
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

    const admission = admissionLimiter.acquire(clientAddress(request.socket.remoteAddress, request.headers));
    if (!admission) {
      logGatewayIssue('upgrade.rate_limit', undefined, 429);
      rejectUpgrade(socket, '429 Too Many Requests');
      return;
    }
    socket.once('close', admission.release);
    if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }
    const sessionKey = gatewayToken.length > 0
      ? gatewaySessions.verify(parseCookieHeader(request.headers.cookie))
      : null;
    const cookieAuthenticated = sessionKey !== null;
    wss.handleUpgrade(request, socket, head, (ws) => {
      const cleanup = pathname === '/ws/webrtc'
        ? serveWebRtcSignal(ws, gatewayToken, admission, cookieAuthenticated)
        : serveSocket(ws, {
            token: gatewayToken,
            cookieAuthenticated,
            admission,
            sessionRegistry,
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
    serveProductionFiles(app, distDir, {
      assetHistoryDir: config.assetHistoryDir || undefined,
      onError: error => logGatewayIssue('http.assets', error),
    });
  }

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    logGatewayIssue('http.exception', err);
    if (res.headersSent) return;
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ error: 'Internal server error' });
  });

  const stop = () => {
    void shutdown.close().then(() => process.exit(0));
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
