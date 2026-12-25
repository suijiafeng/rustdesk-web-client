import type { Request, RequestHandler, Response } from 'express';
import type { IncomingMessage } from 'node:http';
import { AppError } from '../shared/errors.ts';
import { GatewayAdmissionLimiter } from './admission.ts';
import { authenticateGateway } from './auth.ts';
import type { RuntimeConfig } from './config.ts';
import type { GatewayMetrics } from './gatewayMetrics.ts';
import { parseCookieHeader, type GatewaySessionStore } from './gatewaySession.ts';
import { originAllowed } from './security.ts';

// Older dist installations may still have Express 4, which ignores rejected handler promises.
export function asyncRoute(handle: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => handle(req, res).catch(next);
}

/** HTTP requests and WebSocket upgrades share the same origin, session and IP policies. */
export function createGatewayAccess(config: RuntimeConfig, sessions: Pick<GatewaySessionStore, 'verify'>, metrics: GatewayMetrics) {
  const limiter = new GatewayAdmissionLimiter(undefined, reason => metrics.reject(reason), config.admission);
  const protocol = (req: IncomingMessage) => config.requestProtocol(
    req.socket.remoteAddress, req.headers, Boolean((req.socket as { encrypted?: boolean }).encrypted),
  );
  const isSecureRequest = (req: IncomingMessage) => protocol(req) === 'https:';
  const allowsOrigin = (req: IncomingMessage) => originAllowed(
    req.headers.origin ?? '', req.headers.host ?? '', config.allowedOrigins, config.requireOrigin,
    { protocol: protocol(req), allowLoopback: !config.production },
  );
  const acquire = (req: IncomingMessage, kind: 'http' | 'ws') =>
    limiter.acquire(config.clientAddress(req.socket.remoteAddress, req.headers), kind);
  const sessionKey = (req: IncomingMessage) =>
    config.gatewayToken ? sessions.verify(parseCookieHeader(req.headers.cookie)) : null;
  const isAuthenticated = (req: IncomingMessage) => !config.gatewayToken || sessionKey(req) !== null;

  const checkOrigin: RequestHandler = (req, res, next) => {
    if (!allowsOrigin(req)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    next();
  };

  function withAuth(
    method: 'token' | 'token-or-session',
    handle: (req: Request, res: Response) => void | Promise<void>,
  ): RequestHandler {
    return asyncRoute(async (req, res) => {
      const admission = acquire(req, 'http');
      if (!admission) throw new AppError('RATE_LIMITED', 'admission', 'Too many requests');
      try {
        const cookieAuthenticated = method === 'token-or-session' && isAuthenticated(req);
        authenticateGateway(config.gatewayToken, req.body.token, admission, cookieAuthenticated);
        await handle(req, res);
      } finally {
        admission.release();
      }
    });
  }

  return { isSecureRequest, allowsOrigin, checkOrigin, acquire, sessionKey, isAuthenticated, withAuth };
}
