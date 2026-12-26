import { lazy, Suspense, useContext, useState } from 'react';
import type { useFileTransferDialogs } from '../hooks/useFileTransferDialogs';
import type { GatewayLoginOptions, GatewayLoginResult } from '../lib/gatewayAuth';
import { defaultHomeStyle, type HomeStyle } from '../lib/homeStyles';
import { HomeStyleContext } from './HomeStyleContext';
import { PanelErrorBoundary } from './PanelErrorBoundary';
import { SessionContext } from './SessionContext';

function hasStyles(link: HTMLLinkElement) {
  // Chromium can expose a sheet with inaccessible rules after a failed request.
  try { return !!link.sheet?.cssRules.length; }
  catch { return false; }
}

async function retryFilePanel(attempt: number): Promise<typeof import('./SessionFiles')> {
  // Reuse only this build's same-origin Vite preload links. A fragment gives
  // the module a fresh identity without changing the service worker cache key.
  const links = Array.from(document.head.querySelectorAll<HTMLLinkElement>('link[href]'))
    .filter(link => link.href.startsWith(location.origin + '/assets/SessionFiles-'));
  const style = links.find(link => link.rel === 'stylesheet');
  if (style && !hasStyles(style)) {
    // Vite considers even a failed stylesheet already preloaded.
    await new Promise<void>((resolve, reject) => {
      const replacement = style.cloneNode() as HTMLLinkElement;
      replacement.onload = () => resolve();
      replacement.onerror = () => reject(new Error('Could not load file panel styles'));
      style.replaceWith(replacement);
    });
    // A CSS failure stops Vite before import(), even if the script was ready.
    try { return await import('./SessionFiles'); }
    catch { /* The module preload also failed. Use a fresh identity below. */ }
  }
  const script = links.find(link => link.as === 'script');
  if (!script) return import('./SessionFiles');
  const url = script.href + '#retry-' + attempt;
  return import(/* @vite-ignore */ url);
}

async function loadFilePanel(attempt = 0) {
  try {
    return await (attempt ? retryFilePanel(attempt) : import('./SessionFiles'));
  } catch (error) {
    // React.lazy remembers rejections. Prepare a replacement for the next
    // opening, but let the current boundary display the original failure.
    nextFilePanel = lazy(() => loadFilePanel(attempt + 1));
    throw error;
  }
}
let nextFilePanel = lazy(() => loadFilePanel());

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
  const [SessionFiles, setSessionFiles] = useState(() => nextFilePanel);
  const closeError = (close: () => void) => () => {
    setSessionFiles(() => nextFilePanel);
    close();
  };
  return (
    <>
      {/* A vault lock can unmount the home form while a transfer is running. */}
      {homeSession && (
        <PanelErrorBoundary locale={locale} hideDialog={locked} onClose={closeError(files.closeHome)}>
          <Suspense fallback={null}>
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
          </Suspense>
        </PanelErrorBoundary>
      )}

      {desktopConnection && (
        <PanelErrorBoundary locale={locale} hideDialog={locked} onClose={closeError(files.closeDesktop)}>
          <Suspense fallback={null}>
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
          </Suspense>
        </PanelErrorBoundary>
      )}
    </>
  );
}
