import { SHOW_ADVANCED_MENU_ITEMS } from './menuOptions';
import { useContext, useId, useState } from 'react';
import { ConfirmDialog, RestartAction } from './RestartAction';
import { SessionDisplayControls } from './SessionDisplayControls';
import { Clipboard, Eye, FolderOpen, Languages, LockKeyhole, LogOut, Mouse, Shield, Volume2 } from 'lucide-react';
import { t, type I18nKey } from '../lib/i18n';
import { SessionContext, SessionUIContext } from './SessionContext';
import { SettingsHelp } from './settings/SettingsHelp';

export function MobileSessionPanel() {
  const {
    locale, displayPrefs, peer, changeViewOnly, toggleRemoteIme, audio, clipboard, files, privacy,
    quickKey, restart, disconnect, touchMode,
  } = useContext(SessionContext)!;
  const { mobilePanel, mousePanel, touchKeyboard, closeChrome } = useContext(SessionUIContext)!;
  const { viewOnly, useRemoteIme } = displayPrefs;
  const idBase = useId();
  const [pendingConfirm, setPendingConfirm] = useState<'lock' | 'disconnect' | null>(null);
  const controlAllowed = !viewOnly && peer?.keyboardAllowed !== false;
  const showRestart = SHOW_ADVANCED_MENU_ITEMS && !viewOnly && peer?.restartAllowed;
  if (!controlAllowed && pendingConfirm === 'lock') setPendingConfirm(null);
  const label = (key: I18nKey) => t(locale, key);
  const panelName = { actions: 'moreActions', display: 'screens' } as const;

  const help = (text: I18nKey, description: string, testId?: string) => (
    <SettingsHelp locale={locale} label={label(text)} description={description} testId={testId} />
  );
  const toggle = (Icon: typeof Eye, text: I18nKey, checked: boolean, change: () => void, disabled = false, testId?: string, hint?: string, tip?: string) => (
    <label className="tool-row" htmlFor={`${idBase}-${text}`}><Icon /><span>{label(text)}{hint && <small className="clipboard-reason">{hint}</small>}</span>{tip && help(text, tip, testId && `${testId}-help`)}
      <input id={`${idBase}-${text}`} className="ui-switch" type="checkbox" role="switch" data-testid={testId} checked={checked} onChange={change} disabled={disabled} />
    </label>
  );
  const action = (Icon: typeof Eye, text: I18nKey, run: () => void, danger = false) => (
    <button type="button" className={danger ? 'tool-row destructive' : 'tool-row'} onClick={run}><Icon />{label(text)}</button>
  );
  if (mobilePanel === 'toolbar') return null;

  return (
    <section className="remote-menu-panel" data-panel={mobilePanel} role="dialog" aria-label={label(panelName[mobilePanel])} data-testid="session-menu" data-input-scope="local"
      onPointerDown={e => e.stopPropagation()}>
      {mobilePanel === 'actions' && <>
        <div className="tool-group menu-action-scroll">
          <div className="tool-group">
            {toggle(Eye, 'mobileViewOnly', viewOnly, () => {
              changeViewOnly(!viewOnly);
              closeChrome();
            }, false, 'session-view-only-toggle')}
            {peer?.privacyAllowed && <label className="tool-row" htmlFor={`${idBase}-privacy`}>
              <Shield /><span>{t(locale, 'privacyMode')}</span>{help('privacyMode', t(locale, 'privacyModeHint'))}
              <input id={`${idBase}-privacy`} data-testid="session-privacy-toggle" className="ui-switch" type="checkbox" role="switch" checked={privacy.enabled} disabled={privacy.pending || !controlAllowed} onChange={privacy.toggle} />
            </label>}
            {!touchMode && controlAllowed && toggle(Mouse, 'virtualMouse', mousePanel.open, () => {
              closeChrome();
              mousePanel.toggle();
            }, false, 'menu-virtual-mouse')}
            {touchKeyboard && toggle(Languages, 'mobileRemoteIme', useRemoteIme, toggleRemoteIme, false, 'session-remote-ime')}
          </div>
          <div className="tool-group">
            {toggle(Volume2, 'remoteAudio', audio.enabled, audio.toggle)}
            {toggle(Clipboard, 'mobileClipboardSync', clipboard.enabled && clipboard.allowed, clipboard.toggle,
              !clipboard.allowed, 'session-clipboard-sync', clipboard.disabledReason, label('clipSyncScope'))}
            {files.open && <button type="button" className="tool-row" data-testid="menu-files" onClick={files.open}><FolderOpen />{files.label}</button>}
          </div>
          {(showRestart || controlAllowed) && <div className="tool-group">
            {showRestart && <RestartAction locale={locale} className="tool-row" onConfirm={restart} />}
            {controlAllowed && action(LockKeyhole, 'lockScreen', () => setPendingConfirm('lock'))}
          </div>}
        </div>
        {action(LogOut, 'disconnectRemote', () => setPendingConfirm('disconnect'), true)}
        <ConfirmDialog
          variant="remote-action"
          open={pendingConfirm !== null}
          locale={locale}
          title={label(pendingConfirm === 'lock' ? 'lockScreen' : 'disconnectRemote')}
          description={label(pendingConfirm === 'lock' ? 'confirmLock' : 'confirmDisconnect')}
          confirmLabel={label(pendingConfirm === 'lock' ? 'lockScreen' : 'disconnectRemote')}
          onClose={() => setPendingConfirm(null)}
          onConfirm={() => {
            if (pendingConfirm === 'lock') quickKey('Lock');
            else if (pendingConfirm === 'disconnect') disconnect();
          }}
        />
      </>}
      {mobilePanel === 'display' && <SessionDisplayControls />}
    </section>
  );
}
