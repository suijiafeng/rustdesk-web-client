import { useRef, useState } from 'react';
import type { FileDrop } from '../lib/fileTransferDrop';
import type { OpenFileConnection } from '../lib/fileTransferSession';
import type { I18nKey } from '../lib/i18n';
import type { ConnectionPhase } from '../types';

export interface UseFileTransferDialogsOptions {
  phase: ConnectionPhase;
  fileTransferAllowed?: boolean;
  viewOnly: boolean;
  awaitingFreshFrame: boolean;
  menuOpen: boolean;
  connectDialog: boolean;
  openDesktopConnection: () => OpenFileConnection | null;
  onBusyChange: (busy: boolean) => void;
  onOpenPanel: () => void;
  onNotify: (key: I18nKey, error?: boolean) => void;
}

/**
 * Owns standalone home and live-desktop file transfer dialog state, staged drop uploads,
 * minimization, switch-blocking prompts, and idle-lock busy reporting across both sources.
 */
export function useFileTransferDialogs(options: UseFileTransferDialogsOptions) {
  const {
    phase,
    fileTransferAllowed,
    viewOnly,
    awaitingFreshFrame,
    menuOpen,
    connectDialog,
  } = options;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [homeSession, setHomeSession] = useState<OpenFileConnection | null>(null);
  const [desktopConnection, setDesktopConnection] = useState<OpenFileConnection | null>(null);
  const [pendingDrop, setPendingDrop] = useState<FileDrop | null>(null);
  const [filesCollapsed, setFilesCollapsed] = useState(false);
  const [activityLabel, setActivityLabel] = useState('');
  const [switchRequested, setSwitchRequested] = useState(false);
  const enqueueRef = useRef<((files: readonly File[], skippedDirectories: number) => boolean) | null>(null);
  const fileSessionsRef = useRef({ home: false, desktop: false });

  const canOpenDesktop = phase === 'live' && fileTransferAllowed === true && !viewOnly;
  const minimized = filesCollapsed && canOpenDesktop;
  const open = desktopConnection !== null && !minimized;
  const canStageUpload =
    canOpenDesktop &&
    !awaitingFreshFrame &&
    !open &&
    !menuOpen &&
    !connectDialog;

  const reportActivity = (source: 'home' | 'desktop', active: boolean) => {
    const sessions = fileSessionsRef.current;
    if (sessions[source] === active) return;
    sessions[source] = active;
    optionsRef.current.onBusyChange(sessions.home || sessions.desktop);
  };

  const openDesktop = canOpenDesktop ? () => {
    if (!desktopConnection) {
      const opener = optionsRef.current.openDesktopConnection();
      if (!opener) return;
      setPendingDrop(null);
      setDesktopConnection(() => opener);
    }
    setFilesCollapsed(false);
    optionsRef.current.onOpenPanel();
  } : undefined;

  const minimizeDesktop = () => {
    if (!canOpenDesktop) return;
    setSwitchRequested(false);
    setFilesCollapsed(true);
  };

  const requestSwitch = () => {
    setSwitchRequested(true);
    setFilesCollapsed(false);
  };

  const closeDesktop = () => {
    setSwitchRequested(false);
    setFilesCollapsed(false);
    setActivityLabel('');
    setPendingDrop(null);
    setDesktopConnection(null);
    enqueueRef.current = null;
  };

  const closeHome = () => setHomeSession(null);

  const stageFiles = (files: readonly File[], skippedDirectories: number) => {
    if (!files.length) {
      if (skippedDirectories > 0) optionsRef.current.onNotify('fileDropFoldersUnsupported', true);
      return;
    }
    if (desktopConnection) {
      if (!enqueueRef.current?.(files, skippedDirectories)) {
        optionsRef.current.onNotify('fileUploadNotQueued', true);
        return;
      }
    } else {
      const opener = optionsRef.current.openDesktopConnection();
      if (!opener) {
        optionsRef.current.onNotify('fileUploadNotQueued', true);
        return;
      }
      setPendingDrop({ files, skippedDirectories });
      setDesktopConnection(() => opener);
    }
    optionsRef.current.onOpenPanel();
    setFilesCollapsed(false);
  };

  const reset = () => {
    setHomeSession(null);
    setDesktopConnection(null);
    setPendingDrop(null);
    setFilesCollapsed(false);
    setActivityLabel('');
    setSwitchRequested(false);
    enqueueRef.current = null;
    fileSessionsRef.current = { home: false, desktop: false };
    optionsRef.current.onBusyChange(false);
  };

  return {
    homeSession,
    setHomeSession,
    desktopConnection,
    pendingDrop,
    minimized,
    open,
    canMinimize: canOpenDesktop,
    canStageUpload,
    activityLabel,
    setActivityLabel,
    switchRequested,
    enqueueRef,
    reportActivity,
    openDesktop,
    minimizeDesktop,
    requestSwitch,
    closeDesktop,
    closeHome,
    stageFiles,
    reset,
  };
}
