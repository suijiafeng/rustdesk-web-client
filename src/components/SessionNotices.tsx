import { useContext, useLayoutEffect, useRef } from 'react';
import { Check, CircleAlert, Clock3, Info, MonitorPause } from 'lucide-react';
import type { useClipboardSync } from '../hooks/useClipboardSync';
import { isMobileModeTip, t, type I18nKey, type Locale, type SessionTip } from '../lib/i18n';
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

function TipBubble({ locale, tip }: { locale: Locale; tip: SessionTip }) {
  const tone = tipTone(tip);
  const TipIcon = tipIcons[tone];
  return (
    <div className="session-tip" data-testid="session-tip" data-tone={tone}>
      <TipIcon size={15} aria-hidden="true" />
      <span>{typeof tip.message === 'function' ? tip.message(locale) : t(locale, tip.message)}</span>
    </div>
  );
}

function MobileSessionTip({ locale, tip }: { locale: Locale; tip: SessionTip }) {
  const region = useRef<HTMLDivElement>(null);
  const { files } = useContext(SessionContext)!;
  const { menuOpen, mobilePanel } = useContext(SessionUIContext)!;
  const mode = isMobileModeTip(tip.message);
  const tone = tipTone(tip);

  useLayoutEffect(() => {
    const node = region.current;
    const stage = node?.closest('.stage');
    if (!node || !stage) return;
    const badge = stage.querySelector('.mobile-link-badge');
    const menu = stage.querySelector('.remote-menu-panel');
    const transfer = document.querySelector('.file-transfer[data-mobile-session]');
    const position = () => {
      // The native transfer dialog paints above the stage.
      if (transfer?.hasAttribute('open') && node.showPopover && !node.popover) {
        node.popover = 'manual';
        node.showPopover();
      }
      const box = badge?.getBoundingClientRect();
      const area = node.getBoundingClientRect();
      const panel = menu?.getBoundingClientRect();
      // A short landscape menu can reach the top edge. Use the space beside it.
      const besideMenu = panel && panel.top < area.top + 29 && panel.left - area.left >= 128;
      node.style.paddingRight = besideMenu ? `${area.right - panel.left + 8}px` : '';
      let width = area.width;
      let offset = 0;
      if (box?.height && box.top < area.top + 48 && box.bottom > area.top) {
        // The painted capsule is inset 21px horizontally and 10px vertically.
        const centre = area.left + area.width / 2;
        const space = 2 * (Math.abs(centre - (box.left + box.width / 2)) - (box.width / 2 - 21) - 8);
        if (space >= 144) width = Math.min(width, space);
        else offset = Math.max(0, box.bottom - 10 + 8 - area.top);
      }
      node.style.setProperty('--tip-width', `${width}px`);
      node.style.paddingTop = `${offset}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(stage);
    if (menu) observer.observe(menu);
    if (transfer) observer.observe(transfer);
    const drag = new MutationObserver(position);
    if (badge) drag.observe(badge, { attributes: true, attributeFilter: ['style', 'hidden'] });
    return () => {
      observer.disconnect();
      drag.disconnect();
      node.removeAttribute('popover');
    };
  }, [files.panelOpen, menuOpen, mobilePanel]);

  return (
    <div ref={region} className="session-tip-region mobile-tip-region" aria-live="polite" aria-atomic="true">
      <div key={mode ? String(tip.message) : tone} className={mode ? 'mobile-tip mobile-mode-tip' : 'mobile-tip'}
        data-testid="session-tip" data-tone={tone}>
        {tone === 'warning' && <CircleAlert size={13} aria-hidden="true" />}
        <span>{typeof tip.message === 'function' ? tip.message(locale) : t(locale, tip.message)}</span>
      </div>
    </div>
  );
}

export function SessionNotices({ showSession, desktopPaused, sessionTip, clipboard }: SessionNoticesProps) {
  const { locale, phase, peer, clipboard: sync, displayPrefs, changeViewOnly } = useContext(SessionContext)!;
  const { menuOpen, mobilePanel, isTouchLayout } = useContext(SessionUIContext)!;
  const isLive = phase === 'live';
  // The installed app's display settings also use the toolbar's short-lived tips.
  if (!isLive && !sessionTip) return null;

  const showHostDenied = showSession && peer?.keyboardAllowed === false;
  const showViewOnlyBanner = !showHostDenied && showSession && !menuOpen && !isTouchLayout && displayPrefs.viewOnly;
  const hideModeTip = sessionTip && isMobileModeTip(sessionTip.message) && (!menuOpen || mobilePanel !== 'toolbar');
  const visibleTip = hideModeTip || (showViewOnlyBanner && sessionTip?.message === 'viewOnlyActive') ||
    (showHostDenied && sessionTip?.message === 'hostControlDenied') ? null : sessionTip;
  const showClipboardPrompt = isLive && sync.enabled && sync.allowed && Boolean(clipboard.pending);
  const mobileTip = isTouchLayout && showSession;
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
      {mobileTip && visibleTip && <MobileSessionTip locale={locale} tip={visibleTip} />}
      <div className="session-tip-region" aria-live="polite" aria-atomic="true">
        {desktopPaused && (
          <div className="session-tip" data-testid="desktop-paused" role="status">
            <MonitorPause size={15} aria-hidden="true" />
            <span>{t(locale, 'desktopPaused')}</span>
          </div>
        )}
        {!mobileTip && visibleTip && <TipBubble locale={locale} tip={visibleTip} />}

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
