import { useContext, useEffect, useState } from 'react';
import { Check, CircleAlert, Clock3, Info, MonitorPause } from 'lucide-react';
import type { useClipboardSync } from '../hooks/useClipboardSync';
import { t, type I18nKey, type Locale, type SessionTip } from '../lib/i18n';
import type { ManualRefreshResult } from '../lib/manualRefresh';
import { SessionContext, SessionUIContext } from './SessionContext';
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
  'monitorClosed', 'toolbarPinned', 'toolbarUnpinned', 'pwaRefreshUpdated',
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

function TipBubble({ locale, tip, testId = 'session-tip' }: { locale: Locale; tip: SessionTip; testId?: string }) {
  const tone = tipTone(tip);
  const TipIcon = tipIcons[tone];
  return (
    <div className="session-tip" data-testid={testId} data-tone={tone}>
      <TipIcon size={15} aria-hidden="true" />
      <span>{typeof tip.message === 'function' ? tip.message(locale) : t(locale, tip.message)}</span>
    </div>
  );
}

// A manual refresh can reopen the encrypted vault lock screen. Its generic
// feedback is safe above that screen, but must never follow into a session.
export function ManualRefreshNotice({ locale, result, visible }: { locale: Locale; result: Promise<ManualRefreshResult | null>; visible: boolean }) {
  const [message, setMessage] = useState<ManualRefreshResult | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    void result.then(next => {
      if (!alive || !next) return;
      setMessage(next);
      timer = window.setTimeout(() => setMessage(null), 2000);
    });
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [result]);
  if (!message || !visible) return null;
  return (
    <div className="stage-notices rd-refresh-notices">
      <div className="session-tip-region" role="status" aria-live="polite" aria-atomic="true">
        <TipBubble locale={locale} tip={{ message, error: false }} testId="refresh-tip" />
      </div>
    </div>
  );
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
          <div className="session-tip" data-testid="desktop-paused" role="status">
            <MonitorPause size={15} aria-hidden="true" />
            <span>{t(locale, 'desktopPaused')}</span>
          </div>
        )}
        {visibleTip && <TipBubble locale={locale} tip={visibleTip} />}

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
