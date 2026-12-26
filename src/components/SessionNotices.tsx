import { useContext, useEffect, useState } from 'react';
import { CircleArrowUp, Check, CircleAlert, Clock3, Info, MonitorPause } from 'lucide-react';
import type { useClipboardSync } from '../hooks/useClipboardSync';
import { t, type I18nKey, type SessionTip } from '../lib/i18n';
import { SessionContext, SessionUIContext } from './SessionContext';
import { usePwaState } from '../lib/pwa';
import { ViewOnlyBanner } from './StageOverlays';

interface SessionNoticesProps {
  showSession: boolean;
  desktopPaused: boolean;
  sessionTip: SessionTip | null;
  clipboard: Pick<ReturnType<typeof useClipboardSync>, 'pending' | 'writeRemote' | 'readLocal' | 'dismiss'>;
}

// Only known, completed actions get a check mark. Requests and generic
// messages (including localized callbacks) must not imply remote success.
const completedTips = new Set<I18nKey>([
  'switchedToMouse', 'switchedToTouch', 'pictureRefreshReceived',
  'clipSyncOn', 'clipSyncOff', 'clipSent', 'clipCopied',
  'privacyOn', 'privacyOff', 'audioStopped', 'controlResumed',
  'hostControlRestored', 'fitToScreen', 'viewStyleFit', 'viewStyleOriginal',
  'monitorClosed', 'toolbarPinned', 'toolbarUnpinned',
]);
const pendingTips = new Set<I18nKey>([
  'displaySwitchPending', 'pictureRefreshRequested', 'privacyWaiting', 'audioRequested',
]);
const warningTips = new Set<I18nKey>([
  'hostControlDenied', 'pwaOrientationFailed', 'pwaOrientationUnsupported',
]);

function tipTone({ message, error }: SessionTip) {
  if (error || (typeof message === 'string' && warningTips.has(message))) return 'warning';
  if (typeof message === 'string' && completedTips.has(message)) return 'success';
  if (typeof message === 'string' && pendingTips.has(message)) return 'pending';
  return 'info';
}

const tipIcons = { success: Check, pending: Clock3, warning: CircleAlert, info: Info };

export function SessionNotices({ showSession, desktopPaused, sessionTip, clipboard }: SessionNoticesProps) {
  const { locale, phase, peer, clipboard: sync, displayPrefs, changeViewOnly } = useContext(SessionContext)!;
  const { menuOpen, isTouchLayout } = useContext(SessionUIContext)!;
  const { update } = usePwaState();
  const readyBuild = update?.readiness === 'ready' && !update.dismissed ? update.build : undefined;
  const [announced, setAnnounced] = useState<string>();
  useEffect(() => {
    if (!readyBuild || !showSession) return;
    const timer = window.setTimeout(() => setAnnounced(readyBuild), 5_000);
    return () => window.clearTimeout(timer);
  }, [readyBuild, showSession]);
  const isLive = phase === 'live';
  // The installed app's display settings also use the toolbar's short-lived tips.
  if (!isLive && !sessionTip) return null;

  const showHostDenied = showSession && peer?.keyboardAllowed === false;
  const showViewOnlyBanner = !showHostDenied && showSession && !menuOpen && !isTouchLayout && displayPrefs.viewOnly;
  const visibleTip = (showViewOnlyBanner && sessionTip?.message === 'viewOnlyActive') ||
    (showHostDenied && sessionTip?.message === 'hostControlDenied') ? null : sessionTip;
  const tone = visibleTip ? tipTone(visibleTip) : 'info';
  const TipIcon = tipIcons[tone];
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
          <div className="session-tip" data-testid="desktop-paused" role="status">
            <MonitorPause size={15} aria-hidden="true" />
            <span>{t(locale, 'desktopPaused')}</span>
          </div>
        )}
        {visibleTip && (
          <div className="session-tip" data-testid="session-tip" data-tone={tone}>
            <TipIcon size={15} aria-hidden="true" />
            <span>{typeof visibleTip.message === 'function' ? visibleTip.message(locale) : t(locale, visibleTip.message)}</span>
          </div>
        )}

        {showSession && readyBuild && announced !== readyBuild && !visibleTip && !showClipboardPrompt && (
          <div className="session-tip" role="status" data-testid="session-update-ready">
            <CircleArrowUp size={15} aria-hidden="true" />
            <span>{t(locale, 'pwaUpdateAfterSession')}</span>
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
