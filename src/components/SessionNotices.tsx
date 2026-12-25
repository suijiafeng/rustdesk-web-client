import { useContext } from 'react';
import type { useClipboardSync } from '../hooks/useClipboardSync';
import { t, type SessionTip } from '../lib/i18n';
import { SessionContext, SessionUIContext } from './SessionContext';
import { ViewOnlyBanner } from './StageOverlays';

interface SessionNoticesProps {
  showSession: boolean;
  desktopPaused: boolean;
  sessionTip: SessionTip | null;
  clipboard: Pick<ReturnType<typeof useClipboardSync>, 'pending' | 'writeRemote' | 'readLocal' | 'dismiss'>;
}

export function SessionNotices({ showSession, desktopPaused, sessionTip, clipboard }: SessionNoticesProps) {
  const { locale, phase, peer, clipboard: sync, displayPrefs, changeViewOnly } = useContext(SessionContext)!;
  const { menuOpen, isTouchLayout } = useContext(SessionUIContext)!;
  const isLive = phase === 'live';
  // The installed app's display settings also use the toolbar's short-lived tips.
  if (!isLive && !sessionTip) return null;

  const showHostDenied = showSession && peer?.keyboardAllowed === false;
  const showViewOnlyBanner = !showHostDenied && showSession && !menuOpen && !isTouchLayout && displayPrefs.viewOnly;
  const visibleTip = (showViewOnlyBanner && sessionTip?.message === 'viewOnlyActive') ||
    (showHostDenied && sessionTip?.message === 'hostControlDenied') ? null : sessionTip;
  const showClipboardPrompt = isLive && sync.enabled && sync.allowed && Boolean(clipboard.pending);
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
    <>
      {showHostDenied && <ViewOnlyBanner locale={locale} hostDenied />}
      {showViewOnlyBanner && (
        <ViewOnlyBanner locale={locale} onResumeControl={() => changeViewOnly(false)} />
      )}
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
    </>
  );
}
