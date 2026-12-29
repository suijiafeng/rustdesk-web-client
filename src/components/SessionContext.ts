import { createContext } from 'react';
import type { useRemotePointer } from '../hooks/useRemotePointer';
import type { useRemoteKeyboard } from '../hooks/useRemoteKeyboard';
import type { useSessionChrome } from '../hooks/useSessionChrome';
import type { DisplayPrefs } from '../lib/displayPrefs';
import type { SessionWarning } from '../lib/errors';
import type { Locale } from '../lib/i18n';
import type { CodecSupport, PeerMessage, QualityLevel } from '../lib/protocol';
import type { TelemetryStore } from '../lib/sessionStats';
import type { ConnectionPhase } from '../types';

export interface Session {
  locale: Locale;
  phase: ConnectionPhase;
  locked: boolean;
  peer: PeerMessage | null;
  sessionWarning: SessionWarning | null;
  telemetryStore: TelemetryStore;
  displayPrefs: DisplayPrefs;
  updateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
  changeViewOnly: (enabled: boolean) => void;
  toggleRemoteIme: () => void;
  resetZoom: () => void;
  display: {
    current: number;
    pending: number | null;
    switchTo: (index: number) => void;
    refreshPicture?: () => boolean;
    refreshAfterQualityChange: () => void;
    pictureRefreshPending?: boolean;
    sizes: { width: number; height: number }[];
    setResolution: (width: number, height: number) => boolean;
    quality: QualityLevel;
    targetFps: number;
    codecSupport: CodecSupport | null;
  };
  audio: { enabled: boolean; toggle: () => void };
  privacy: { enabled: boolean; pending: boolean; toggle: () => void };
  clipboard: { enabled: boolean; allowed: boolean; disabledReason?: string; toggle: () => void };
  files: { open?: () => void; panelOpen?: boolean; label: string; activity?: string };
  touchMode: boolean;
  toggleTouchMode?: () => void;
  quickKey: ReturnType<typeof useRemoteKeyboard>['handleQuickKey'];
  showCtrlAltDel: boolean;
  restart: () => void;
  disconnect: () => void;
}

type SessionUI = ReturnType<typeof useSessionChrome>['ui'] & {
  isTouchLayout: boolean;
  diagnosticsOpen: boolean;
  setDiagnosticsOpen: (open: boolean) => void;
  isFullscreen: boolean;
  toggleFullscreen: () => void;
  mousePanel: ReturnType<typeof useRemotePointer>['mousePanel'];
};

export const SessionContext = createContext<Session | null>(null);
export const SessionUIContext = createContext<SessionUI | null>(null);
