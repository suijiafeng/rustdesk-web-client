import { lazy, useContext } from 'react';
import type { useFileTransferDialogs } from '../hooks/useFileTransferDialogs';
import type { GatewayLoginOptions, GatewayLoginResult } from '../lib/gatewayAuth';
import { defaultHomeStyle, type HomeStyle } from '../lib/homeStyles';
import { HomeStyleContext } from './HomeStyleContext';
import { LazyBoundary } from './LazyBoundary';
import { SessionContext } from './SessionContext';

const SessionFiles = lazy(() => import('./SessionFiles'));

interface SessionFileDialogsProps {
  files: ReturnType<typeof useFileTransferDialogs>;
  homeStyle: HomeStyle;
  persistentSessionDays?: number;
  onAuthenticateGateway: (token: string, options?: GatewayLoginOptions) => Promise<GatewayLoginResult>;
}

export function SessionFileDialogs({ files, homeStyle, persistentSessionDays, onAuthenticateGateway }: SessionFileDialogsProps) {
  const { locale, phase, locked, displayPrefs, peer } = useContext(SessionContext)!;
  const isLive = phase === 'live';
  const accessBlocked = displayPrefs.viewOnly || peer?.fileTransferAllowed === false;
  const { homeSession, desktopConnection, pendingDrop } = files;
  return (
    <>
      {/* A vault lock can unmount the home form while a transfer is running. */}
      {homeSession && (
        <LazyBoundary locale={locale} variant="dialog" onClose={files.closeHome} resetKey={Boolean(homeSession)}>
          <HomeStyleContext.Provider value={isLive ? defaultHomeStyle : homeStyle}>
            <SessionFiles
              locale={locale}
              open={homeSession}
              onAuthenticateGateway={onAuthenticateGateway}
              persistentSessionDays={persistentSessionDays}
              locked={locked}
              onBusyChange={(active) => files.reportActivity('home', active)}
              onClose={files.closeHome}
            />
          </HomeStyleContext.Provider>
        </LazyBoundary>
      )}

      {desktopConnection && (
        <LazyBoundary
          locale={locale}
          variant="dialog"
          resetKey={Boolean(desktopConnection)}
          onClose={files.closeDesktop}
        >
          <SessionFiles
            locale={locale}
            open={desktopConnection}
            desktopDisconnected={!isLive}
            locked={locked}
            onBusyChange={(active) => files.reportActivity('desktop', active)}
            onAuthenticateGateway={onAuthenticateGateway}
            persistentSessionDays={persistentSessionDays}
            initialUploads={pendingDrop?.files}
            skippedDirectories={pendingDrop?.skippedDirectories}
            minimized={files.minimized}
            onActivity={files.setActivityLabel}
            switchRequested={files.switchRequested}
            enqueueFilesRef={files.enqueueRef}
            onMinimize={files.canMinimize ? files.minimizeDesktop : undefined}
            accessBlocked={accessBlocked}
            onClose={files.closeDesktop}
          />
        </LazyBoundary>
      )}
    </>
  );
}
