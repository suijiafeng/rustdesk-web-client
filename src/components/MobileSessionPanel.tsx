import { SHOW_ADVANCED_MENU_ITEMS } from './menuOptions';
import { useContext, useId } from 'react';
import { RestartAction } from './RestartAction';
import { SessionActions, SessionDetailsAction, SessionMenuDialog } from './SessionActions';
import { SessionDisplayControls } from './SessionDisplayControls';
import { Clipboard, type LucideIcon, Languages, Mouse, Shield, Volume2 } from 'lucide-react';
import { t, type I18nKey } from '../lib/i18n';
import { SessionContext, SessionUIContext } from './SessionContext';

export function MobileSessionPanel() {
  const {
    locale, displayPrefs, peer, toggleRemoteIme, audio, clipboard, privacy,
    restart, touchMode,
  } = useContext(SessionContext)!;
  const { mobilePanel, mousePanel, touchKeyboard, closeChrome } = useContext(SessionUIContext)!;
  const { viewOnly, useRemoteIme } = displayPrefs;
  const idBase = useId();
  const controlAllowed = !viewOnly && peer?.keyboardAllowed !== false;
  const showRestart = SHOW_ADVANCED_MENU_ITEMS && !viewOnly && peer?.restartAllowed;
  const label = (key: I18nKey) => t(locale, key);
  const panelName = { actions: 'menuTabSession', display: 'screens' } as const;

  const toggle = (Icon: LucideIcon, text: I18nKey, checked: boolean, change: () => void, disabled = false, testId?: string, hint?: string) => (
    <label className="tool-row" htmlFor={`${idBase}-${text}`}><Icon /><span>{label(text)}{hint && <small className="clipboard-reason">{hint}</small>}</span>
      <input id={`${idBase}-${text}`} className="ui-switch" type="checkbox" role="switch" data-testid={testId} checked={checked} onChange={change} disabled={disabled} />
    </label>
  );
  if (mobilePanel === 'toolbar') return null;

  return (
    <SessionMenuDialog panel={mobilePanel} label={label(panelName[mobilePanel])}>
      {mobilePanel === 'actions' && <>
        <div className="menu-action-scroll">
          {peer?.keyboardAllowed === false && <p className="session-control-hint" role="status">{label('hostControlDenied')}</p>}
          {controlAllowed && (touchKeyboard || !touchMode) && <div className="tool-group" role="group" aria-label={label('input')}>
            {touchKeyboard && toggle(Languages, 'mobileRemoteIme', useRemoteIme, toggleRemoteIme, false, 'session-remote-ime')}
            {!touchMode && toggle(Mouse, 'virtualMouse', mousePanel.open, () => {
              closeChrome();
              mousePanel.toggle();
            }, false, 'menu-virtual-mouse')}
          </div>}
          <div className="tool-group" role="group" aria-label={label('sessionSharing')}>
            {toggle(Volume2, 'sessionAudio', audio.enabled, audio.toggle, false, 'session-audio')}
            {toggle(Clipboard, 'mobileClipboardSync', clipboard.enabled && clipboard.allowed, clipboard.toggle,
              !clipboard.allowed, 'session-clipboard-sync', clipboard.disabledReason ?? label('clipSyncScope'))}
          </div>
          <div className="tool-group" role="group" aria-label={label('connection')}>
            {peer?.privacyAllowed && <label className="tool-row" htmlFor={`${idBase}-privacy`}>
              <Shield /><span>{t(locale, privacy.pending ? 'privacyWaiting' : 'privacyMode')}</span>
              <input id={`${idBase}-privacy`} data-testid="session-privacy-toggle" className="ui-switch" type="checkbox" role="switch"
                aria-description={label('privacyModeHint')} checked={privacy.enabled} aria-busy={privacy.pending || undefined}
                disabled={privacy.pending || !controlAllowed} onChange={privacy.toggle} />
            </label>}
            {showRestart && <RestartAction locale={locale} className="tool-row" onConfirm={restart} />}
            <SessionDetailsAction />
          </div>
        </div>
        <SessionActions />
      </>}
      {mobilePanel === 'display' && <SessionDisplayControls />}
    </SessionMenuDialog>
  );
}
