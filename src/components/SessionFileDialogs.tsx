import { lazy, type RefObject } from 'react';
import type { FileDrop } from '../lib/fileTransferDrop';
import type { OpenFileConnection } from '../lib/fileTransferSession';
import type { GatewayLoginOptions, GatewayLoginResult } from '../lib/gatewayAuth';
import { defaultHomeStyle, type HomeStyle } from '../lib/homeStyles';
import type { Locale } from '../lib/i18n';
import { HomeStyleContext } from './HomeStyleContext';
import { LazyBoundary } from './LazyBoundary';

const SessionFiles = lazy(() => import('./SessionFiles'));

export interface SessionFileDialogsProps {
  locale: Locale;
  isLive: boolean;
  homeStyle: HomeStyle;
  locked: boolean;
  persistentSessionDays?: number;
  homeFileSession: OpenFileConnection | null;
  fileConnection: OpenFileConnection | null;
  pendingDrop?: FileDrop | null;
  filesMinimized: boolean;
  switchRequested: boolean;
  fileEnqueueRef?: RefObject<((files: readonly File[], skippedDirectories: number) => boolean) | null>;
  canMinimize: boolean;
  accessBlocked: boolean;
  onAuthenticateGateway: (token: string, options?: GatewayLoginOptions) => Promise<GatewayLoginResult>;
  onReportActivity: (source: 'home' | 'desktop', active: boolean) => void;
  onActivity: (label: string) => void;
  onCloseHome: () => void;
  onMinimizeDesktop: () => void;
  onCloseDesktop: () => void;
}

export function SessionFileDialogs({
  locale,
  isLive,
  homeStyle,
  locked,
  persistentSessionDays,
  homeFileSession,
  fileConnection,
  pendingDrop,
  filesMinimized,
  switchRequested,
  fileEnqueueRef,
  canMinimize,
  accessBlocked,
  onAuthenticateGateway,
  onReportActivity,
  onActivity,
  onCloseHome,
  onMinimizeDesktop,
  onCloseDesktop,
}: SessionFileDialogsProps) {
  return (
    <>
      {/* A vault lock can unmount the home form while a transfer is running. */}
      {homeFileSession && (
        <LazyBoundary locale={locale} variant="dialog" onClose={onCloseHome} resetKey={Boolean(homeFileSession)}>
          <HomeStyleContext.Provider value={isLive ? defaultHomeStyle : homeStyle}>
            <SessionFiles
              locale={locale}
              open={homeFileSession}
              onAuthenticateGateway={onAuthenticateGateway}
              persistentSessionDays={persistentSessionDays}
              locked={locked}
              onBusyChange={(active) => onReportActivity('home', active)}
              onClose={onCloseHome}
            />
          </HomeStyleContext.Provider>
        </LazyBoundary>
      )}

      {fileConnection && (
        <LazyBoundary
          locale={locale}
          variant="dialog"
          resetKey={Boolean(fileConnection)}
          onClose={onCloseDesktop}
        >
          <SessionFiles
            locale={locale}
            open={fileConnection}
            desktopDisconnected={!isLive}
            locked={locked}
            onBusyChange={(active) => onReportActivity('desktop', active)}
            onAuthenticateGateway={onAuthenticateGateway}
            persistentSessionDays={persistentSessionDays}
            initialUploads={pendingDrop?.files}
            skippedDirectories={pendingDrop?.skippedDirectories}
            minimized={filesMinimized}
            onActivity={onActivity}
            switchRequested={switchRequested}
            enqueueFilesRef={fileEnqueueRef}
            onMinimize={canMinimize ? onMinimizeDesktop : undefined}
            accessBlocked={accessBlocked}
            onClose={onCloseDesktop}
          />
        </LazyBoundary>
      )}
    </>
  );
}
