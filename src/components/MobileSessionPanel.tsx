import { SHOW_ADVANCED_MENU_ITEMS } from './menuOptions';
import { useState } from 'react';
import { ConfirmDialog, RestartAction } from './RestartAction';
import { SessionDisplayControls } from './SessionDisplayControls';
import { Clipboard, Eye, FolderOpen, Languages, LockKeyhole, LogOut, Mouse, Volume2 } from 'lucide-react';
import { t, type I18nKey } from '../lib/i18n';
import type { MobilePanel } from '../types';
import type { SessionMenuProps } from './sessionMenuTypes';

export type { MobilePanel };

export interface MobileSessionPanelProps extends SessionMenuProps {
  mobilePanel: MobilePanel;
  onFitToScreen?: () => void;
  virtualMouse?: { enabled: boolean; toggle: () => void };
  remoteIme?: { enabled: boolean; toggle: () => void };
}

export function MobileSessionPanel(p: MobileSessionPanelProps) {
  const [pendingConfirm, setPendingConfirm] = useState<'lock' | 'disconnect' | null>(null);
  const label = (key: I18nKey) => t(p.locale, key);
  const panelName = { actions: 'moreActions', display: 'screens' } as const;

  const toggle = (Icon: typeof Eye, text: I18nKey, checked: boolean, change: () => void, disabled = false, testId?: string, hint?: string) => (
    <label className="tool-row"><Icon /><span>{label(text)}{hint && <small className="clipboard-reason">{hint}</small>}</span>
      <input className="ui-switch" type="checkbox" role="switch" data-testid={testId} checked={checked} onChange={change} disabled={disabled} />
    </label>
  );
  const action = (Icon: typeof Eye, text: I18nKey, run: () => void, danger = false) => (
    <button type="button" className={danger ? 'tool-row destructive' : 'tool-row'} onClick={run}><Icon />{label(text)}</button>
  );
  if (p.mobilePanel === 'toolbar') return null;

  return (
    <section className="remote-menu-panel" data-panel={p.mobilePanel} role="dialog" aria-label={label(panelName[p.mobilePanel])} data-testid="session-menu" data-input-scope="local"
      onPointerDown={e => e.stopPropagation()}>
      {p.mobilePanel === 'actions' && <>
        <div className="tool-group">
          {toggle(Eye, 'mobileViewOnly', p.viewOnly, p.onToggleViewOnly, false, 'session-view-only-toggle')}
          {p.virtualMouse && toggle(Mouse, 'virtualMouse', p.virtualMouse.enabled, p.virtualMouse.toggle, false, 'menu-virtual-mouse')}
          {p.remoteIme && toggle(Languages, 'mobileRemoteIme', p.remoteIme.enabled, p.remoteIme.toggle, false, 'session-remote-ime')}
          {toggle(Volume2, 'remoteAudio', p.audioEnabled, p.onToggleAudio)}
          {toggle(Clipboard, 'mobileClipboardSync', p.clipboardSync, p.onToggleClipboardSync, !p.clipboardAllowed, 'session-clipboard-sync', p.clipboardDisabledReason)}
          {p.onOpenFiles && <button type="button" className="tool-row" data-testid="menu-files" onClick={p.onOpenFiles}><FolderOpen />{p.fileLabel ?? label('fileTransfer')}</button>}
          {SHOW_ADVANCED_MENU_ITEMS && !p.viewOnly && p.peer?.restartAllowed && <RestartAction locale={p.locale} className="tool-row" onConfirm={p.onRestart} />}
          {!p.viewOnly && action(LockKeyhole, 'lockScreen', () => setPendingConfirm('lock'))}
        </div>
        {action(LogOut, 'disconnectRemote', () => setPendingConfirm('disconnect'), true)}
        <ConfirmDialog
          open={pendingConfirm !== null}
          locale={p.locale}
          title={label(pendingConfirm === 'lock' ? 'lockScreen' : 'disconnectRemote')}
          description={label(pendingConfirm === 'lock' ? 'confirmLock' : 'confirmDisconnect')}
          confirmLabel={label(pendingConfirm === 'lock' ? 'lockScreen' : 'disconnectRemote')}
          onClose={() => setPendingConfirm(null)}
          onConfirm={() => {
            if (pendingConfirm === 'lock') p.onQuickKey('Lock');
            else if (pendingConfirm === 'disconnect') p.onDisconnect();
          }}
        />
      </>}
      {p.mobilePanel === 'display' && (
        <SessionDisplayControls
          variant="mobile"
          onFitToScreen={p.onFitToScreen}
          locale={p.locale}
          peer={p.peer}
          display={p.display}
          pendingDisplay={p.pendingDisplay}
          viewOnly={p.viewOnly}
          stats={p.stats}
          sizes={p.sizes}
          quality={p.quality}
          customQuality={p.customQuality}
          targetFps={p.targetFps}
          preferredCodec={p.preferredCodec}
          trueColor={p.trueColor}
          codecSupport={p.codecSupport}
          privacyEnabled={p.privacyEnabled}
          privacyPending={p.privacyPending}
          followWindow={p.followWindow}
          onSwitchDisplay={p.onSwitchDisplay}
          onTogglePrivacy={p.onTogglePrivacy}
          onResolution={p.onResolution}
          onChangeQuality={p.onChangeQuality}
          onToggleTrueColor={p.onToggleTrueColor}
          onToggleFollowWindow={p.onToggleFollowWindow}
          onNotify={p.onNotify}
        />
      )}
    </section>
  );
}
