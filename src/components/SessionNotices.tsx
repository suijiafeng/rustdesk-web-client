import type { useClipboardSync } from '../hooks/useClipboardSync';
import { t, type Locale, type SessionTipMessage } from '../lib/i18n';
import type { ConnectionPhase } from '../types';

export interface SessionTip {
  message: SessionTipMessage;
  error: boolean;
}

interface SessionNoticesProps {
  locale: Locale;
  phase: ConnectionPhase;
  sessionTip: SessionTip | null;
  clipboardSync: boolean;
  clipboardAllowed: boolean;
  clipboard: ReturnType<typeof useClipboardSync>;
}

export function SessionNotices({
  locale,
  phase,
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
      {visibleTip && (
        <div className="session-tip" data-testid="session-tip">
          {typeof visibleTip.message === 'function' ? visibleTip.message(locale) : t(locale, visibleTip.message)}
        </div>
      )}

      {showClipboardPrompt && (
        <div
          className="session-tip clipboard-tip"
          data-testid="clipboard-tip"
          onPointerDown={stopBubble}
          onClick={stopBubble}
        >
          <span>{clipboardPromptText}</span>
          <button type="button" onClick={handleClipboardAction}>
            {clipboardActionText}
          </button>
          <button type="button" aria-label={t(locale, 'close')} onClick={clipboard.dismiss}>
            ×
          </button>
        </div>
      )}
    </div>
  );
}
