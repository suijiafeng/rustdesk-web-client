// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import { isValidGatewayToken } from '../../shared/connectionInput';
import { readErrorPayload, type ErrorPayload } from '../../shared/errors';
import { t, type Locale } from './i18n';

export interface GatewayAuthStatus {
  authRequired: boolean;
  authenticated: boolean;
  persistentSessionDays?: number;
}

export interface GatewayLoginOptions {
  remember?: boolean;
  signal?: AbortSignal;
}

export interface GatewayLoginResult {
  ok: boolean;
  authenticated: boolean;
  error?: ErrorPayload;
}

const gatewayPost = {
  method: 'POST',
  redirect: 'error',
  cache: 'no-store',
  credentials: 'same-origin',
} as const;

// A proxy can serve a cached GET even with no-store. Do not follow redirects that turn POST into GET.
export function fetchGatewayStatus(path: '/api/health' | '/api/auth/status', signal?: AbortSignal) {
  return fetch(path, { ...gatewayPost, signal });
}

export async function fetchGatewayAuthStatus(signal?: AbortSignal): Promise<GatewayAuthStatus | null> {
  const response = await fetchGatewayStatus('/api/auth/status', signal);
  if (!response.ok) return null;
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) return null;
  const data = await response.json() as { authRequired?: unknown; authenticated?: unknown; persistentSessionDays?: unknown };
  if (typeof data?.authRequired !== 'boolean' || typeof data.authenticated !== 'boolean') return null;
  const persistentSessionDays = typeof data.persistentSessionDays === 'number' &&
    Number.isInteger(data.persistentSessionDays) &&
    data.persistentSessionDays >= 0
    ? data.persistentSessionDays
    : undefined;
  return {
    authRequired: data.authRequired,
    authenticated: data.authenticated,
    ...(persistentSessionDays !== undefined ? { persistentSessionDays } : {}),
  };
}

export function supportsPersistentSession(days?: number): boolean {
  return typeof days === 'number' && Number.isInteger(days) && days > 0;
}

export async function loginGateway(token: string, options?: GatewayLoginOptions): Promise<GatewayLoginResult> {
  if (!isValidGatewayToken(token)) {
    return { ok: false, authenticated: false, error: { code: 'INVALID_REQUEST', stage: 'input', detail: '' } };
  }
  // Only include `remember` when explicitly enabled; legacy gateways reject unknown keys.
  const body = options?.remember === true
    ? JSON.stringify({ token, remember: true })
    : JSON.stringify({ token });
  const timeout = AbortSignal.timeout(15_000);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const response = await fetch('/api/auth/login', {
      ...gatewayPost,
      headers: { 'Content-Type': 'application/json' },
      body,
      signal,
    });
    const contentType = response.headers.get('content-type') ?? '';
    const data = contentType.includes('application/json') ? await response.json() : null;
    signal.throwIfAborted();
    if (response.ok) {
      if (data?.authenticated === true) return { ok: true, authenticated: true };
      return { ok: false, authenticated: false, error: { code: 'GATEWAY_UNAVAILABLE', stage: 'admission', detail: '' } };
    }
    const payload = readErrorPayload(data) ?? {
      code: response.status === 429 ? 'RATE_LIMITED'
        : response.status === 401 ? 'GATEWAY_TOKEN_INVALID' : 'GATEWAY_UNAVAILABLE',
      stage: 'admission',
      detail: typeof data?.error === 'string' ? data.error : '',
    };
    return { ok: false, authenticated: false, error: payload };
  } catch {
    return {
      ok: false,
      authenticated: false,
      error: { code: timeout.aborted ? 'TIMEOUT' : 'GATEWAY_UNAVAILABLE', stage: 'admission', detail: '' },
    };
  }
}

export function staySignedInLabel(locale: Locale, days?: number): string {
  return days && days > 0
    ? t(locale, 'staySignedInDays').replace('{days}', String(days))
    : t(locale, 'staySignedIn');
}

export async function logoutGateway(): Promise<boolean> {
  try {
    const response = await fetch('/api/auth/logout', {
      ...gatewayPost,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return false;
    const data = await response.json();
    return data?.ok === true && typeof data.authenticated === 'boolean';
  } catch {
    return false;
  }
}
