import { t, type Locale } from './i18n';

export const AUTO_RECONNECT_DELAYS_SEC = [2, 4, 8, 12, 16] as const;

export const FIRST_STABLE_RETRY_DELAY_MS = 400;

export const RECONNECT_STABLE_MS = 120_000;

export interface NextReconnectSchedule {
  attempt: number;
  maxAttempts: number;
  secondsLeft: number;
}

/**
 * Computes the next exponential-backoff reconnect round after a drop or failed retry.
 * Returns null if no live session preceded the failure or all attempts are exhausted.
 */
export function computeNextReconnectAttempt(
  wasLive: boolean,
  currentAttempt: number,
  delays: readonly number[] = AUTO_RECONNECT_DELAYS_SEC,
): NextReconnectSchedule | null {
  const nextAttempt = currentAttempt + 1;
  if (!wasLive && currentAttempt <= 0) return null;
  if (nextAttempt > delays.length) return null;
  return {
    attempt: nextAttempt,
    maxAttempts: delays.length,
    secondsLeft: delays[nextAttempt - 1],
  };
}

/**
 * Resets the retry attempt counter back to 1 when recovering from an actual offline drop,
 * while leaving synthetic or already-online triggers untouched.
 */
export function recoverAttemptAfterOffline(currentAttempt: number, recoveredFromOffline: boolean): number {
  if (!recoveredFromOffline || currentAttempt <= 1) return currentAttempt;
  return 1;
}

export function formatAutoReconnectStatus(
  locale: Locale,
  params: {
    attempt: number;
    maxAttempts: number;
    secondsLeft?: number;
    dialing?: boolean;
    waitingForFocus?: boolean;
  },
): string {
  if (params.waitingForFocus) return t(locale, 'waitingForFocus');
  const { attempt, maxAttempts, secondsLeft = 0, dialing = false } = params;
  const template = t(locale, dialing || secondsLeft <= 0 ? 'autoReconnectDialing' : 'autoReconnectCountdown');
  return template
    .replace('{seconds}', String(secondsLeft))
    .replace('{attempt}', String(attempt))
    .replace('{maxAttempts}', String(maxAttempts));
}
