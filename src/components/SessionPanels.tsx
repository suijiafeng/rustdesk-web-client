import type { ErrorPayload } from '../../shared/errors';
import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { SoftKeyboardMode } from '../hooks/useKeyboardViewport';
import type { DisplayPrefs } from '../lib/displayPrefs';
import { sessionWarningMessage, type SessionWarning } from '../lib/errors';
import type { FileDrop } from '../lib/fileTransferDrop';
import type { OpenFileConnection } from '../lib/fileTransferSession';
import type { SoftChordPart } from '../lib/keys';
import type { ViewMode } from '../lib/mapping';
import type { CodecSupport, PeerMessage } from '../lib/protocol';
import type { SessionStatsStore, TelemetryStore } from '../lib/sessionStats';
import type { ConnectionPhase } from '../types';
import { homeViews } from './home/homeViews';
import type { KeyboardPosition } from './KeyboardDragHandle';
import type { MouseControls } from './MousePanel';
import { SessionActiveChrome, type ActiveChromeControls, type ActiveChromeState } from './SessionActiveChrome';
import { SessionFileDialogs } from './SessionFileDialogs';
import { SessionNotices, type SessionNoticeClipboard, type SessionTip } from './SessionNotices';
import {
  SessionShellDialog,
  type ShellGateway,
  type ShellPreferences,
  type ShellSavedDevices,
} from './SessionShellDialog';
import { SoftKeyboardBar } from './SoftKeyboardBar';
import { PageZoomBanner, ReconnectBanner, RestartWaitingBanner, ViewOnlyBanner } from './StageOverlays';

type Setter<T> = Dispatch<SetStateAction<T>>;

export interface SessionPanelPreferences extends ShellPreferences {
  touchMode: boolean;
  setTouchMode: Setter<boolean>;
}

export interface SessionPanelViewport {
  pageZoomed: boolean;
  pageZoomResetFailed: boolean;
  pageZoomDismissed: boolean;
  resetPageZoom: (manual?: boolean) => void;
  dismissPageZoomBanner: () => void;
  box: { w: number; h: number };
  viewMode: ViewMode;
  zoom: number;
  keyboardLayout: {
    viewport: { width: number; height: number } | null;
    singleRow: boolean;
    reservedSpace: number;
    waitingForIme: boolean;
  };
  visibleViewport: { width: number; height: number } | null;
}

export interface SessionPanelVideo {
  statsStore: SessionStatsStore;
  sessionWarning: SessionWarning | null;
  hasRenderedFrame: boolean;
  awaitingFreshFrame: boolean;
}

export interface SessionPanelKeyboard {
  sendText: (text: string) => void;
  sendChord: (parts: SoftChordPart[], virtualPlatform?: string) => void;
  handleQuickKey: (name: 'Esc' | 'Tab' | 'Ctrl+C' | 'Ctrl+V' | 'Ctrl+Alt+Del' | 'Lock') => void;
}

export interface SessionPanelPointer {
  touchMode: boolean;
  handleToggleTouchMode: () => void;
  mousePanel: Omit<MouseControls, 'prefs' | 'save'>;
  softKeyboardComposingRef: RefObject<boolean>;
}

export interface SessionPanelGateway extends ShellGateway {
  codecSupport: CodecSupport | null;
  autoReconnectAttempt: number;
  autoReconnectMaxAttempts: number;
  canAutoRetryPicture: boolean;
  reconnectLiveSession: (automatic?: boolean) => void;
  retryAutoReconnectNow: () => void;
}

export interface SessionPanelClipboard extends SessionNoticeClipboard {
  sendLocal: (text: string, skipUnchanged?: boolean) => boolean;
}

export interface SessionPanelFiles {
  homeSession: OpenFileConnection | null;
  setHomeSession: Setter<OpenFileConnection | null>;
  desktopConnection: OpenFileConnection | null;
  pendingDrop: FileDrop | null;
  minimized: boolean;
  canMinimize: boolean;
  activityLabel: string;
  setActivityLabel: (label: string) => void;
  switchRequested: boolean;
  enqueueRef: RefObject<((files: readonly File[], skippedDirectories: number) => boolean) | null>;
  reportActivity: (source: 'home' | 'desktop', active: boolean) => void;
  openDesktop?: () => void;
  requestSwitch: () => void;
  closeHome: () => void;
  minimizeDesktop: () => void;
  closeDesktop: () => void;
}

interface SessionPanelsProps {
  preferences: SessionPanelPreferences;
  savedDevices: ShellSavedDevices;
  viewport: SessionPanelViewport;
  video: SessionPanelVideo;
  keyboard: SessionPanelKeyboard;
  pointer: SessionPanelPointer;
  gateway: SessionPanelGateway;
  clipboard: SessionPanelClipboard;
  files: SessionPanelFiles;
  connection: {
    phase: ConnectionPhase;
    detail: string;
    connectionError?: ErrorPayload;
    peer: PeerMessage | null;
    authRequired: boolean;
    gatewayTokenNeedsInput: boolean;
    effectiveDisplayPrefs: DisplayPrefs;
    handleUpdateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
    onUpdateGlobalDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
    handleResetDefaults: () => void;
  };
  controls: ActiveChromeControls;
  chrome: ActiveChromeState & {
    connectDialog: boolean;
    softKeyboardMode: SoftKeyboardMode;
    softKeyboardInputRef: RefObject<HTMLInputElement | null>;
    switchSoftKeyboard: (mode: SoftKeyboardMode) => void;
    hideSoftKeyboard: () => void;
    isMobileViewport: boolean;
    remoteInput: boolean;
  };
  notices: {
    desktopPaused: boolean;
    restartState: 'requested' | 'waiting' | null;
    onRestart: () => void;
    sessionTip: SessionTip | null;
    showSessionTip: (message: SessionTip['message'], error?: boolean) => void;
  };
  diagnostics: {
    diagnosticsOpen: boolean;
    setDiagnosticsOpen: Setter<boolean>;
    telemetryStore: TelemetryStore;
  };
}

export function SessionPanels({
  preferences, savedDevices, viewport, video, keyboard, pointer, gateway, clipboard, files,
  connection, controls, chrome, notices, diagnostics,
}: SessionPanelsProps) {
  const { locale, homeStyle } = preferences;
  const { loginGatewaySession, vaultStatus } = savedDevices;
  const {
    pageZoomed, pageZoomResetFailed, pageZoomDismissed, resetPageZoom, dismissPageZoomBanner,
    box, viewMode, zoom, keyboardLayout, visibleViewport,
  } = viewport;
  const { statsStore, sessionWarning, hasRenderedFrame } = video;
  const { sendText, sendChord, handleQuickKey } = keyboard;
  const { touchMode, handleToggleTouchMode } = pointer;
  const { disconnect, codecSupport } = gateway;
  const {
    phase, detail, connectionError, peer, authRequired, gatewayTokenNeedsInput,
    effectiveDisplayPrefs, handleUpdateDisplayPrefs, onUpdateGlobalDisplayPrefs, handleResetDefaults,
  } = connection;
  const keyboardPositionRef = useRef<KeyboardPosition | null>(null);
  useEffect(() => {
    if (phase !== 'live') keyboardPositionRef.current = null;
  }, [phase]);

  const { send, clipboardSync, clipboardAllowed } = controls;
  const {
    softKeys, softKeyboardMode, softKeyboardInputRef, closeChrome,
    switchSoftKeyboard, hideSoftKeyboard, isMobileViewport, isCoarseDevice, isTouchLayout, touchKeyboard, remoteInput,
  } = chrome;
  const { restartState, onRestart, sessionTip, showSessionTip, desktopPaused } = notices;
  const { diagnosticsOpen, setDiagnosticsOpen, telemetryStore } = diagnostics;
  useEffect(() => {
    if (isTouchLayout && phase === 'live' && sessionWarning) {
      showSessionTip((currentLocale) => sessionWarningMessage(currentLocale, sessionWarning), true);
    }
  }, [isTouchLayout, phase, sessionWarning, showSessionTip]);

  const locked = vaultStatus === 'locked';
  const waitingForPicture = !locked && video.awaitingFreshFrame;
  const inStageReconnect = waitingForPicture || (!locked && gateway.reconnectingSession && phase !== 'live');
  const retry = gateway.autoReconnect;
  const showConnectSheet = locked || ((phase !== 'live' || chrome.connectDialog) && !inStageReconnect);
  const showSession = phase === 'live' && !showConnectSheet && !(waitingForPicture && !hasRenderedFrame);
  const showSessionMenu = chrome.menuOpen && showSession;
  const showHandle = showSession && !chrome.menuOpen && !isTouchLayout;
  const showViewOnlyBanner = showHandle && effectiveDisplayPrefs.viewOnly;
  const showMobileDock = showSession && !softKeys && isTouchLayout;
  const stageViewport = keyboardLayout.viewport ?? visibleViewport;

  // Show the optional startup view once, never when returning from a session or switching styles.
  const [showStartup, setShowStartup] = useState(() =>
    vaultStatus === 'unconfigured' && Boolean(homeViews[homeStyle].StartupScreen),
  );

  const changeViewOnly = (viewOnly: boolean) => {
    if (viewOnly === effectiveDisplayPrefs.viewOnly) return;
    handleUpdateDisplayPrefs({ viewOnly });
    showSessionTip(viewOnly ? 'viewOnlyActive' : 'controlResumed');
  };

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
      {showViewOnlyBanner && (
        <ViewOnlyBanner locale={locale} onResumeControl={() => changeViewOnly(false)} />
      )}
      <SessionNotices
        locale={locale}
        phase={phase}
        desktopPaused={desktopPaused}
        sessionTip={showViewOnlyBanner && sessionTip?.message === 'viewOnlyActive' ? null : sessionTip}
        clipboardSync={clipboardSync}
        clipboardAllowed={clipboardAllowed}
        clipboard={clipboard}
      />
    </>
  );

  return (
    <>
      <SessionActiveChrome
        locale={locale}
        phase={phase}
        peer={peer}
        liveTarget={gateway.liveTarget}
        effectiveDisplayPrefs={effectiveDisplayPrefs}
        handleUpdateDisplayPrefs={handleUpdateDisplayPrefs}
        changeViewOnly={changeViewOnly}
        statsStore={statsStore}
        telemetryStore={telemetryStore}
        sessionWarning={sessionWarning}
        codecSupport={codecSupport}
        stageWidth={box.w}
        viewMode={viewMode}
        zoom={zoom}
        touchMode={touchMode}
        handleToggleTouchMode={handleToggleTouchMode}
        mousePanel={pointer.mousePanel}
        handleQuickKey={handleQuickKey}
        openDesktopFiles={files.openDesktop}
        filesMinimized={files.minimized}
        fileActivityLabel={files.activityLabel}
        disconnect={disconnect}
        onRestart={onRestart}
        showSessionTip={showSessionTip}
        diagnosticsOpen={diagnosticsOpen}
        setDiagnosticsOpen={setDiagnosticsOpen}
        showHandle={showHandle}
        showMobileDock={showMobileDock}
        showSessionMenu={showSessionMenu}
        locked={locked}
        controls={controls}
        chrome={chrome}
      />

      {inStageReconnect ? (
        <ReconnectBanner
          key={video.awaitingFreshFrame ? 'picture' : 'connection'}
          locale={locale}
          hasRenderedFrame={hasRenderedFrame}
          awaitingFreshFrame={video.awaitingFreshFrame}
          retry={retry}
          attempt={gateway.autoReconnectAttempt}
          maxAttempts={gateway.autoReconnectMaxAttempts}
          onRetryNow={video.awaitingFreshFrame
            ? (restartState ? undefined : () => gateway.reconnectLiveSession(false))
            : gateway.retryAutoReconnectNow}
          onAutoRetry={video.awaitingFreshFrame && gateway.canAutoRetryPicture
            ? () => gateway.reconnectLiveSession(true)
            : undefined}
          onCancel={gateway.cancelAutoReconnect}
        >
          {alerts}
        </ReconnectBanner>
      ) : (
        <div className="stage-notices">{alerts}</div>
      )}

      {showConnectSheet && (
        <SessionShellDialog
          preferences={preferences}
          savedDevices={savedDevices}
          gateway={gateway}
          phase={phase}
          detail={detail}
          connectionError={connectionError}
          sessionWarning={sessionWarning}
          authRequired={authRequired}
          gatewayTokenNeedsInput={gatewayTokenNeedsInput}
          isDesktop={!(isMobileViewport || (isCoarseDevice && box.h > 0 && box.h <= 540 && box.w > box.h))}
          touchMode={preferences.touchMode}
          isTouchLayout={isTouchLayout}
          showStartup={showStartup}
          restartState={restartState}
          homeFileSession={files.homeSession}
          setHomeFileSession={files.setHomeSession}
          hasDesktopFiles={files.desktopConnection !== null}
          onDismissStartup={() => setShowStartup(false)}
          onUpdateDisplayPrefs={onUpdateGlobalDisplayPrefs}
          onResetDefaults={handleResetDefaults}
          onToggleTouchMode={() => preferences.setTouchMode((prev) => !prev)}
          onSwitchBlockedByFiles={files.desktopConnection ? files.requestSwitch : undefined}
          onClose={closeChrome}
        />
      )}

      <SessionFileDialogs
        locale={locale}
        isLive={phase === 'live'}
        homeStyle={homeStyle}
        locked={locked}
        persistentSessionDays={gateway.gatewayHealth.persistentSessionDays}
        homeFileSession={files.homeSession}
        fileConnection={files.desktopConnection}
        pendingDrop={files.pendingDrop}
        filesMinimized={files.minimized}
        switchRequested={files.switchRequested}
        fileEnqueueRef={files.enqueueRef}
        canMinimize={files.canMinimize}
        accessBlocked={effectiveDisplayPrefs.viewOnly || peer?.fileTransferAllowed === false}
        onAuthenticateGateway={loginGatewaySession}
        onReportActivity={files.reportActivity}
        onActivity={files.setActivityLabel}
        onCloseHome={files.closeHome}
        onMinimizeDesktop={files.minimizeDesktop}
        onCloseDesktop={files.closeDesktop}
      />

      {!locked && softKeys && remoteInput && (
        <SoftKeyboardBar
          useRemoteIme={effectiveDisplayPrefs.useRemoteIme}
          touchKeyboard={touchKeyboard}
          onPasteText={clipboardSync && clipboardAllowed ? clipboard.sendLocal : undefined}
          locale={locale}
          remotePlatform={peer?.platform}
          inputRef={softKeyboardInputRef}
          composingRef={pointer.softKeyboardComposingRef}
          mode={softKeyboardMode}
          positionRef={keyboardPositionRef}
          singleRow={keyboardLayout.singleRow}
          onNotify={showSessionTip}
          reservedSpace={keyboardLayout.reservedSpace}
          waitingForIme={keyboardLayout.waitingForIme}
          viewportWidth={stageViewport?.width ?? box.w}
          viewportHeight={stageViewport?.height ?? box.h}
          onSwitchMode={switchSoftKeyboard}
          onSendText={sendText}
          onSendControl={(action, control) => send({ type: 'key', action, control })}
          onSendChord={sendChord}
          onHide={hideSoftKeyboard}
        />
      )}
    </>
  );
}
