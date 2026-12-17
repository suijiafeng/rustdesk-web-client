// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import { isValidGatewayToken } from '../../shared/connectionInput';
import { readErrorPayload, type ErrorPayload } from '../../shared/errors';

export interface GatewayAuthStatus {
  authRequired: boolean;
  authenticated: boolean;
}

export interface GatewayLoginResult {
  ok: boolean;
  authenticated: boolean;
  error?: ErrorPayload;
}

// A proxy can serve a cached GET even with no-store. Do not follow redirects that turn POST into GET.
export function fetchGatewayStatus(path: '/api/health' | '/api/auth/status', signal?: AbortSignal) {
  return fetch(path, {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  });
}

export async function fetchGatewayAuthStatus(signal?: AbortSignal): Promise<GatewayAuthStatus | null> {
  const response = await fetchGatewayStatus('/api/auth/status', signal);
  if (!response.ok) return null;
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) return null;
  const data = await response.json() as { authRequired?: unknown; authenticated?: unknown };
  if (typeof data?.authRequired !== 'boolean' || typeof data.authenticated !== 'boolean') return null;
  return { authRequired: data.authRequired, authenticated: data.authenticated };
}

export async function loginGateway(token: string, signal?: AbortSignal): Promise<GatewayLoginResult> {
  if (!isValidGatewayToken(token)) {
    return { ok: false, authenticated: false, error: { code: 'INVALID_REQUEST', stage: 'input', detail: '' } };
  }
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      signal,
    });
    const contentType = response.headers.get('content-type') ?? '';
    const data = contentType.includes('application/json') ? await response.json() : null;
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
      error: { code: 'GATEWAY_UNAVAILABLE', stage: 'admission', detail: '' },
    };
  }
}

export async function logoutGateway(): Promise<boolean> {
  try {
    const response = await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
    });
    return response.ok;
  } catch {
    return false;
  }
}
