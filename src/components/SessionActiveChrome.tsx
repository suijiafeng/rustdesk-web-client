import { useContext, useState } from 'react';
import { flushSync } from 'react-dom';
import type { useViewTransform } from '../hooks/useViewTransform';
import { formatPrimaryId, type ConnectionTarget } from '../lib/devices';
import { t } from '../lib/i18n';
import type { MobilePanel } from '../types';
import { DiagnosticOverlay } from './DiagnosticOverlay';
import { MobileDock } from './MobileDock';
import { PanelErrorBoundary } from './PanelErrorBoundary';
import { SessionContext, SessionUIContext } from './SessionContext';
import { SessionHandle } from './SessionHandle';
import { SessionMenu } from './SessionMenu';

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
    isTouchLayout, menuOpen, mobilePanel, closeChrome, openMobileMenu,
    diagnosticsOpen, setDiagnosticsOpen,
  } = useContext(SessionUIContext)!;
  const [handleX, setHandleX] = useState(0.5);
  const showMobileDock = visible && isTouchLayout;

  const openMobilePage = (page: MobilePanel) => {
    const current = menuOpen && !diagnosticsOpen ? mobilePanel : null;
    const next = page === current ? 'toolbar' : page;
    if (current === next) return;
    openMobileMenu(next);
    setDiagnosticsOpen(false);
  };
  const closeMonitor = (keyboard = false) => {
    if (keyboard && isTouchLayout && visible) {
      const stage = document.activeElement?.closest('.stage');
      flushSync(() => setDiagnosticsOpen(false));
      stage?.querySelector<HTMLButtonElement>('.mobile-link-badge:not([hidden]) button')?.focus({ preventScroll: true });
      return;
    }
    setDiagnosticsOpen(false);
    if (visible && !isTouchLayout && !menuOpen) closeChrome();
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
            onToggleViewMode={toggleViewMode}
          />
        </PanelErrorBoundary>
      )}

      {!locked && diagnosticsOpen && phase === 'live' && (
        <PanelErrorBoundary locale={locale} variant="inline" onClose={closeMonitor} resetKey={diagnosticsOpen}>
          <DiagnosticOverlay
            mobile={isTouchLayout}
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
