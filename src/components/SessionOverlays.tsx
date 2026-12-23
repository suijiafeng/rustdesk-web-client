import { useContext, type ReactNode } from 'react';
import type { useGatewaySession } from '../hooks/useGatewaySession';
import type { RestartState } from '../lib/sessionRestart';
import type { useViewTransform } from '../hooks/useViewTransform';
import { SessionContext } from './SessionContext';
import { PageZoomBanner, ReconnectBanner, RestartWaitingBanner } from './StageOverlays';

interface SessionOverlaysProps {
  reconnecting: boolean;
  awaitingFreshFrame: boolean;
  hasRenderedFrame: boolean;
  gateway: Pick<ReturnType<typeof useGatewaySession>,
    'autoReconnect' | 'autoReconnectAttempt' | 'autoReconnectMaxAttempts' | 'canAutoRetryPicture' |
    'reconnectLiveSession' | 'retryAutoReconnectNow' | 'cancelAutoReconnect'
  >;
  viewport: Pick<ReturnType<typeof useViewTransform>,
    'pageZoomed' | 'pageZoomDismissed' | 'pageZoomResetFailed' | 'resetPageZoom' | 'dismissPageZoomBanner'
  >;
  restartState: RestartState;
  children: ReactNode;
}

export function SessionOverlays({
  reconnecting, awaitingFreshFrame, hasRenderedFrame, gateway, viewport, restartState, children,
}: SessionOverlaysProps) {
  const { locale, locked, disconnect } = useContext(SessionContext)!;
  const { pageZoomed, pageZoomDismissed, pageZoomResetFailed, resetPageZoom, dismissPageZoomBanner } = viewport;

  const alerts = !locked && (
    <>
      {restartState && (
        <RestartWaitingBanner locale={locale} state={restartState} onDisconnect={disconnect} />
      )}
      {pageZoomed && !pageZoomDismissed && (
        <PageZoomBanner
          locale={locale}
          resetFailed={pageZoomResetFailed}
          onReset={() => resetPageZoom(true)}
          onDismiss={dismissPageZoomBanner}
        />
      )}
      {children}
    </>
  );

  if (!reconnecting) return <div className="stage-notices">{alerts}</div>;
  return (
    <ReconnectBanner
      key={awaitingFreshFrame ? 'picture' : 'connection'}
      locale={locale}
      hasRenderedFrame={hasRenderedFrame}
      awaitingFreshFrame={awaitingFreshFrame}
      retry={gateway.autoReconnect}
      attempt={gateway.autoReconnectAttempt}
      maxAttempts={gateway.autoReconnectMaxAttempts}
      onRetryNow={awaitingFreshFrame
        ? (restartState ? undefined : () => gateway.reconnectLiveSession(false))
        : gateway.retryAutoReconnectNow}
      onAutoRetry={awaitingFreshFrame && gateway.canAutoRetryPicture
        ? () => gateway.reconnectLiveSession(true)
        : undefined}
      onCancel={gateway.cancelAutoReconnect}
    >
      {alerts}
    </ReconnectBanner>
  );
}
