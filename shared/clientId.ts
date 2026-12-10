export function sanitizeClientId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return /^[a-zA-Z0-9_-]{4,64}$/.test(trimmed) ? trimmed : undefined;
}

export function sanitizeClientSeq(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) return undefined;
  return raw;
}

export function formatRustDeskClientId(clientId?: string): string {
  const valid = sanitizeClientId(clientId);
  return valid ? `web-${valid.slice(0, 8)}` : 'web-client';
}
