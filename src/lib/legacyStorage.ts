// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

const PREFS_KEY = 'rd_web_prefs';

export class LegacyStorageError extends Error {
  constructor(readonly code: 'UNAVAILABLE' | 'INVALID_DATA' | 'KEY_UNAVAILABLE' | 'DECRYPT_FAILED' | 'CHANGED') {
    super(`Legacy storage: ${code}`);
    this.name = 'LegacyStorageError';
  }
}

function accessStorage<T>(operation: (local: Storage) => T): T {
  try {
    return operation(window.localStorage);
  } catch (error) {
    if (error instanceof LegacyStorageError) throw error;
    throw new LegacyStorageError('UNAVAILABLE');
  }
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new LegacyStorageError('INVALID_DATA');
  }
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new LegacyStorageError('INVALID_DATA');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readPrefs(local: Storage) {
  const prefs = parse(local.getItem(PREFS_KEY) ?? '{}');
  requireValid(isRecord(prefs));
  return prefs;
}

/** UI changes must not overwrite an older connection profile before its owner migrates it. */
export function persistUiPreferences(prefs: object): void {
  accessStorage(local => local.setItem(PREFS_KEY, JSON.stringify({ ...readPrefs(local), ...prefs })));
}
