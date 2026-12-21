import { t, type Locale, type SessionTip } from '../lib/i18n';
import type { ConnectionPhase } from '../types';

export type { SessionTip };

export interface SessionNoticeClipboard {
  pending: 'read' | 'write' | null;
  writeRemote: (explicit?: boolean) => Promise<void>;
  readLocal: (source?: 'manual' | 'enable' | 'return' | 'paste', pasteIsCurrent?: () => boolean) => Promise<boolean>;
  dismiss: () => void;
}

interface SessionNoticesProps {
  locale: Locale;
  phase: ConnectionPhase;
  desktopPaused: boolean;
  sessionTip: SessionTip | null;
  clipboardSync: boolean;
  clipboardAllowed: boolean;
  clipboard: SessionNoticeClipboard;
}

export function SessionNotices({
  locale,
  phase,
  desktopPaused,
  sessionTip,
  clipboardSync,
  clipboardAllowed,
  clipboard,
}: SessionNoticesProps) {
  const isLive = phase === 'live';
  const visibleTip = isLive || phase === 'connecting' ? sessionTip : null;
  if (!isLive && !visibleTip) return null;

  const showClipboardPrompt = isLive && clipboardSync && clipboardAllowed && Boolean(clipboard.pending);
  const isClipboardWrite = clipboard.pending === 'write';
  const clipboardPromptText = t(locale, isClipboardWrite ? 'clipRemoteReady' : 'clipLocalReady');
  const clipboardActionText = t(locale, isClipboardWrite ? 'copy' : 'clipSyncAction');

  const handleClipboardAction = () => {
    void (isClipboardWrite ? clipboard.writeRemote() : clipboard.readLocal());
  };

  const stopBubble = (e: React.SyntheticEvent) => {
    e.stopPropagation();
  };

  return (
    <div className="session-tip-region" aria-live="polite" aria-atomic="true">
      {desktopPaused && (
        <div className="session-tip" data-testid="desktop-paused" role="status">{t(locale, 'desktopPaused')}</div>
      )}
      {visibleTip && (
        <div className="session-tip" data-testid="session-tip">
          {typeof visibleTip.message === 'function' ? visibleTip.message(locale) : t(locale, visibleTip.message)}
        </div>
      )}

      {showClipboardPrompt && (
        <div
          className="session-tip clipboard-tip"
          data-testid="clipboard-tip"
          data-input-scope="local"
          onPointerDown={stopBubble}
          onClick={stopBubble}
        >
          <span>{clipboardPromptText}</span>
          <button type="button" className="rd-text-action" onClick={handleClipboardAction}>
            {clipboardActionText}
          </button>
          <button type="button" className="rd-text-action secondary" onClick={clipboard.dismiss}>
            {t(locale, 'close')}
          </button>
        </div>
      )}
    </div>
  );
}
