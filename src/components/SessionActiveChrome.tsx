import { useContext, useState } from 'react';
import type { useViewTransform } from '../hooks/useViewTransform';
import { formatPrimaryId, type ConnectionTarget } from '../lib/devices';
import { switchedToPage, t } from '../lib/i18n';
import type { MobilePanel } from '../types';
import { DiagnosticOverlay } from './DiagnosticOverlay';
import { MobileDock } from './MobileDock';
import { PanelErrorBoundary } from './PanelErrorBoundary';
import { SessionContext, SessionUIContext } from './SessionContext';
import { SessionHandle } from './SessionHandle';
import { SessionMenu } from './SessionMenu';

const mobilePageLabels = {
  toolbar: 'sessionToolbar',
  display: 'screens',
  actions: 'moreActions',
  monitor: 'dockMonitor',
} as const;

interface SessionActiveChromeProps {
  visible: boolean;
  liveTarget?: ConnectionTarget;
  viewport: Pick<ReturnType<typeof useViewTransform>, 'box' | 'zoom' | 'viewMode'>;
  toggleViewMode: () => 'fit' | 'original';
}

export function SessionActiveChrome({
  visible, liveTarget, viewport, toggleViewMode,
}: SessionActiveChromeProps) {
  const { locale, phase, peer, locked, displayPrefs, telemetryStore } = useContext(SessionContext)!;
  const {
    isTouchLayout, softKeys, menuOpen, mobilePanel, showSessionTip, closeChrome, openMobileMenu,
    diagnosticsOpen, setDiagnosticsOpen,
  } = useContext(SessionUIContext)!;
  const [handleX, setHandleX] = useState(0.5);
  const showMobileDock = visible && !softKeys && isTouchLayout;

  const openMobilePage = (page: MobilePanel | 'monitor') => {
    const current = diagnosticsOpen ? 'monitor' : menuOpen ? mobilePanel : null;
    const next = page === current ? 'toolbar' : page;
    if (current === next) return;
    openMobileMenu(next === 'monitor' ? 'toolbar' : next);
    setDiagnosticsOpen(next === 'monitor');
    showSessionTip(switchedToPage(mobilePageLabels[next]));
  };
  const closeMonitor = () => {
    setDiagnosticsOpen(false);
    showSessionTip(showMobileDock && menuOpen ? switchedToPage(mobilePageLabels[mobilePanel]) : 'monitorClosed');
  };

  return (
    <>
      {visible && !menuOpen && !isTouchLayout && (
        <PanelErrorBoundary locale={locale} variant="inline" resetKey={phase}>
          <SessionHandle
            handleX={handleX}
            onMoveHandle={setHandleX}
            stageWidth={viewport.box.w}
            hostTitle={peer?.hostname || peer?.username || (liveTarget && formatPrimaryId(liveTarget)) || t(locale, 'remoteDevice')}
            viewMode={viewport.viewMode}
            zoom={viewport.zoom}
            onToggleViewMode={() => {
              showSessionTip(toggleViewMode() === 'original' ? 'viewStyleOriginal' : 'viewStyleFit');
            }}
          />
        </PanelErrorBoundary>
      )}

      {!locked && diagnosticsOpen && phase === 'live' && (
        <PanelErrorBoundary locale={locale} variant="inline" onClose={closeMonitor} resetKey={diagnosticsOpen}>
          <DiagnosticOverlay
            locale={locale}
            statsStore={telemetryStore.statsStore}
            telemetryStore={telemetryStore}
            route={peer?.route}
            gatewayFamily={peer?.gatewayFamily}
            gatewayTransport={peer?.gatewayTransport}
            encrypted={peer?.encrypted}
            preferredCodec={displayPrefs.codec}
            onClose={closeMonitor}
          />
        </PanelErrorBoundary>
      )}

      {showMobileDock && (
        <PanelErrorBoundary locale={locale} variant="inline" resetKey={phase}>
          <MobileDock onOpenMenu={openMobilePage} />
        </PanelErrorBoundary>
      )}

      {menuOpen && phase === 'live' && !locked && (
        <PanelErrorBoundary locale={locale} variant="dialog" onClose={closeChrome} resetKey={menuOpen}>
          <SessionMenu visible={visible} />
        </PanelErrorBoundary>
      )}
    </>
  );
}
