import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Eye, LoaderCircle, MonitorPause, WifiOff } from 'lucide-react';
import { formatAutoReconnectStatus } from '../lib/autoReconnect';
import { t, type Locale } from '../lib/i18n';
import type { AutoReconnectState } from '../hooks/useAutoReconnect';

const PICTURE_RETRY_DELAY_MS = 5_000;
const PICTURE_AUTO_RETRY_DELAY_MS = 3_000;

export function PageZoomBanner({
  locale,
  resetFailed,
  onReset,
  onDismiss,
}: {
  locale: Locale;
  resetFailed: boolean;
  onReset: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      className="page-zoom-banner"
      data-testid="page-zoom-banner"
      data-input-scope="local"
      role="status"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <span>{t(locale, resetFailed ? 'pageZoomedBlocked' : 'pageZoomedBanner')}</span>
      <button
        type="button"
        className="rd-text-action"
        data-testid="page-zoom-reset"
        onClick={resetFailed ? () => window.location.reload() : onReset}
      >
        {t(locale, resetFailed ? 'reload' : 'reset')}
      </button>
      <button
        type="button"
        className="rd-text-action secondary"
        onClick={onDismiss}
      >
        {t(locale, 'close')}
      </button>
    </div>
  );
}

export function RestartWaitingBanner({
  locale,
  state,
  onDisconnect,
}: {
  locale: Locale;
  state: 'requested' | 'waiting';
  onDisconnect: () => void;
}) {
  return (
    <div
      className="restart-notice"
      role="status"
      data-session-notice
      data-input-scope="local"
      onPointerDown={(event) => event.stopPropagation()}
    >
      {t(locale, state === 'requested' ? 'restartWaiting' : 'retryWaiting')}
      <button type="button" className="rd-text-action" onClick={onDisconnect}>
        {t(locale, state === 'requested' ? 'stopWaitingDisconnect' : 'stopWaiting')}
      </button>
    </div>
  );
}

export function ViewOnlyBanner({
  locale,
  onResumeControl,
  hostDenied = false,
}: {
  locale: Locale;
  onResumeControl?: () => void;
  hostDenied?: boolean;
}) {
  return (
    <div
      className="session-view-only"
      data-testid={hostDenied ? "host-control-denied" : "view-only-banner"}
      data-session-notice
      data-input-scope="local"
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
    >
      <span role="status">
        <Eye size={15} aria-hidden="true" />
        {t(locale, hostDenied ? 'hostControlDenied' : 'viewOnlyActive')}
      </span>
      {!hostDenied && <button type="button" className="rd-text-action" data-testid="resume-control" onClick={onResumeControl}>
        {t(locale, 'resumeControl')}
      </button>}
    </div>
  );
}

export function ReconnectBanner({
  children,
  locale,
  hasRenderedFrame,
  awaitingFreshFrame,
  retry,
  attempt,
  maxAttempts,
  onRetryNow,
  onAutoRetry,
  onCancel,
}: {
  children: ReactNode;
  locale: Locale;
  hasRenderedFrame: boolean;
  awaitingFreshFrame: boolean;
  retry: AutoReconnectState | null;
  attempt: number;
  maxAttempts: number;
  onRetryNow?: () => void;
  onAutoRetry?: () => void;
  onCancel: () => void;
}) {
  const [delayed, setDelayed] = useState(false);
  const autoRetry = Boolean(onAutoRetry);
  const onAutoRetryRef = useRef(onAutoRetry);
  onAutoRetryRef.current = onAutoRetry;
  useEffect(() => {
    if (!awaitingFreshFrame) return;
    const timer = window.setTimeout(() => setDelayed(true), PICTURE_RETRY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [awaitingFreshFrame]);
  useEffect(() => {
    if (!awaitingFreshFrame || !delayed || !autoRetry) return;
    const timer = window.setTimeout(() => {
      if (navigator.onLine === false || document.visibilityState === 'hidden') return;
      onAutoRetryRef.current?.();
    }, PICTURE_AUTO_RETRY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [awaitingFreshFrame, delayed, autoRetry]);
  const hideCard = awaitingFreshFrame && hasRenderedFrame && !delayed;
  const canRetry = awaitingFreshFrame
    ? delayed
    : retry && !retry.waitingForNetwork && !retry.waitingForFocus && retry.secondsLeft > 0;

  const reconnecting = !awaitingFreshFrame && (!retry || (!retry.waitingForFocus &&
    !retry.waitingForNetwork && retry.secondsLeft <= 0));
  const waitingForPicture = awaitingFreshFrame && (!delayed || !onRetryNow);
  const title = t(locale, awaitingFreshFrame
    ? waitingForPicture ? 'restoringPicture' : 'pictureDelayedTitle'
    : reconnecting ? 'reconnectingTitle' : 'connectionInterrupted');
  const detail = awaitingFreshFrame
    ? delayed && onRetryNow ? t(locale, autoRetry ? 'pictureDelayedAuto' : 'pictureDelayed') : ''
    : reconnecting
      ? t(locale, 'autoReconnectAttemptProgress')
        .replace('{attempt}', String(Math.max(1, retry?.attempt ?? attempt)))
        .replace('{maxAttempts}', String(retry?.maxAttempts ?? maxAttempts))
      : retry?.waitingForNetwork
        ? t(locale, 'waitingForNetwork')
        : retry ? formatAutoReconnectStatus(locale, retry) : '';

  if (hideCard) {
    return <div className="stage-notices">{children}</div>;
  }

  return (
    <div
      className="stage-notices stage-reconnect-overlay"
      data-has-frame={hasRenderedFrame}
      data-testid="stage-reconnect-banner"
      data-input-scope="local"
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
    >
      <div className="stage-reconnect-card" data-tone={reconnecting || waitingForPicture ? 'progress' : 'warning'}>
        {reconnecting || waitingForPicture ? (
          <LoaderCircle size={19} className="motion-safe:animate-spin" aria-hidden="true" />
        ) : awaitingFreshFrame ? (
          <MonitorPause size={19} aria-hidden="true" />
        ) : (
          <WifiOff size={19} aria-hidden="true" />
        )}
        <div role="status" className="stage-reconnect-status" data-testid="auto-reconnect-status">
          <strong className="stage-reconnect-title">{title}</strong>
          {detail && <span className="stage-reconnect-detail">{detail}</span>}
        </div>
        <div className="stage-reconnect-actions">
          {canRetry && onRetryNow && (
            <button
              type="button"
              className="rd-text-action stage-reconnect-btn"
              data-testid="auto-reconnect-now"
              onClick={onRetryNow}
            >
              {t(locale, 'reconnectNow')}
            </button>
          )}
          <button
            type="button"
            className="rd-text-action secondary stage-reconnect-btn"
            data-testid="auto-reconnect-cancel"
            onClick={onCancel}
          >
            {t(locale, awaitingFreshFrame ? 'disconnect' : 'cancel')}
          </button>
        </div>
      </div>
      {children}
    </div>
  );
}
