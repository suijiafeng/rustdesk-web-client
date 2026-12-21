import type { ErrorPayload } from '../../shared/errors';
import type { AutoReconnectState } from '../hooks/useAutoReconnect';
import { useEffect, useRef, useState } from 'react';
import { AlertCircle, KeyRound, RotateCw, X } from 'lucide-react';
import { formatAutoReconnectStatus } from '../lib/autoReconnect';
import { formatConnectionError, type FormattedError } from '../lib/errors';
import { t, type Locale } from '../lib/i18n';

interface ErrorBannerProps {
  locale: Locale;
  message: string;
  error?: ErrorPayload;
  autoReconnect?: AutoReconnectState | null;
  onCancelAutoReconnect?: () => void;
  onDismiss: () => void;
  onRetry?: () => void;
  onOpenNetworkSettings?: () => void;
  onRetryPassword?: () => void;
}

export function ErrorBanner({
  locale,
  message,
  error,
  autoReconnect,
  onCancelAutoReconnect,
  onDismiss,
  onRetry,
  onRetryPassword,
}: ErrorBannerProps) {
  const formatted: FormattedError = error ? formatConnectionError(locale, error) : {
    kind: 'generic',
    title: t(locale, 'errTitleGeneric'),
    message: message || t(locale, 'errMsgUnexpected'),
  };
  const [detailsOpen, setDetailsOpen] = useState(false);
  const infoRef = useRef<HTMLDivElement>(null);

  const technicalDetail = error?.detail ?? '';
  const repeatedSummary = error && ['PASSWORD_INVALID', 'PASSWORD_REQUIRED', 'GATEWAY_TOKEN_INVALID', 'RATE_LIMITED', 'PEER_NOT_FOUND', 'PEER_OFFLINE', 'TWO_FACTOR_REQUIRED'].includes(error.code) && !technicalDetail.includes('[stage=');
  const showRawDetail = Boolean(technicalDetail.trim() && technicalDetail.trim() !== formatted.message && !repeatedSummary);

  useEffect(() => {
    setDetailsOpen(false);
  }, [message, error]);

  useEffect(() => {
    if (!detailsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!infoRef.current?.contains(event.target as Node)) {
        setDetailsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDetailsOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [detailsOpen]);

  const autoReconnectText = autoReconnect
    ? formatAutoReconnectStatus(locale, {
        attempt: autoReconnect.attempt,
        maxAttempts: autoReconnect.maxAttempts,
        secondsLeft: autoReconnect.secondsLeft,
        waitingForFocus: autoReconnect.waitingForFocus,
      })
    : null;

  const handleRetryClick = () => {
    onCancelAutoReconnect?.();
    onRetry?.();
  };

  return (
    <div className="rd-err-banner" data-testid="error-banner" data-input-scope="local" role="alert">
      {error ? (
        <div
          className="rd-err-info-wrap"
          ref={infoRef}
          onMouseEnter={() => {
            if (window.matchMedia?.('(hover: hover)').matches) {
              setDetailsOpen(true);
            }
          }}
          onMouseLeave={() => {
            setDetailsOpen(false);
          }}
        >
          <button
            type="button"
            className="rd-err-info-btn"
            data-testid="error-info-toggle"
            aria-label={t(locale, 'technicalDetails')}
            aria-describedby={detailsOpen ? 'error-technical-details' : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              if (!window.matchMedia?.('(hover: hover)').matches || e.detail === 0) {
                setDetailsOpen((prev) => !prev);
              }
            }}
          >
            <AlertCircle size={17} aria-hidden="true" />
          </button>
          {detailsOpen && (
            <div
              id="error-technical-details"
              className="rd-err-tooltip"
              role="tooltip"
              data-testid="error-technical-details"
            >
              <p className="m-0 break-words font-mono">{error.code} · {error.stage}</p>
              {showRawDetail && (
                <p className="m-0 mt-1 break-words whitespace-pre-wrap">{technicalDetail}</p>
              )}
            </div>
          )}
        </div>
      ) : (
        <AlertCircle size={17} className="text-[var(--bad)] shrink-0" aria-hidden="true" />
      )}

      <div className="min-w-0 flex-1">
        <div className="rd-err-row">
          <div className="text-[13px] font-semibold text-[var(--bad)] leading-snug truncate" data-testid="error-title">
            {formatted.title}
          </div>
          {onRetry && formatted.kind !== 'auth' && (
            <button
              type="button"
              className="rd-err-action-btn shrink-0"
              data-testid="error-action-retry"
              onClick={handleRetryClick}
            >
              <RotateCw size={13} />
              <span>{t(locale, 'actionRetryConnection')}</span>
            </button>
          )}
          {formatted.kind === 'auth' && onRetryPassword && (
            <button
              type="button"
              className="rd-err-action-btn shrink-0"
              data-testid="error-action-password"
              onClick={onRetryPassword}
            >
              <KeyRound size={13} />
              <span>{t(locale, error?.code === 'GATEWAY_TOKEN_INVALID' ? 'actionRetryGatewayToken' : 'actionRetryPassword')}</span>
            </button>
          )}
        </div>
        {autoReconnectText && (
          <div className="mt-0.5 flex items-center gap-2 text-xs text-[var(--ink-soft)]" data-testid="auto-reconnect-status">
            <span className="font-mono-tabular">
              {autoReconnect?.waitingForNetwork ? t(locale, 'waitingForNetwork') : autoReconnectText}
            </span>
            {onCancelAutoReconnect && (
              <button
                type="button"
                className="rd-err-action-btn"
                data-testid="auto-reconnect-cancel"
                onClick={onCancelAutoReconnect}
              >
                {t(locale, 'cancel')}
              </button>
            )}
          </div>
        )}
        {formatted.message && (
          <p
            className="m-0 mt-0.5 text-xs text-[var(--ink)] leading-relaxed break-words"
            data-testid="detail"
          >
            {formatted.message}
          </p>
        )}
      </div>

      <button
        type="button"
        className="rd-err-dismiss-btn"
        data-testid="error-dismiss"
        aria-label={t(locale, 'dismissError')}
        onClick={onDismiss}
      >
        <X size={15} />
      </button>
    </div>
  );
}
