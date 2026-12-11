export const AUTO_RECONNECT_DELAYS_SEC = [2, 4, 8, 12, 16] as const;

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
  const nextAttempt = wasLive ? 1 : currentAttempt + 1;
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
  locale: 'en' | 'zh',
  params: {
    attempt: number;
    maxAttempts: number;
    secondsLeft?: number;
    dialing?: boolean;
  },
): string {
  const { attempt, maxAttempts, secondsLeft = 0, dialing = false } = params;
  if (dialing) {
    return locale === 'zh'
      ? `正在重连远程桌面… (${attempt}/${maxAttempts})`
      : `Reconnecting… (${attempt}/${maxAttempts})`;
  }
  return locale === 'zh'
    ? `${secondsLeft} 秒后自动重连 (${attempt}/${maxAttempts})`
    : `Reconnecting in ${secondsLeft}s (${attempt}/${maxAttempts})`;
}
