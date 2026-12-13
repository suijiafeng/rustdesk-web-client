import { useState } from 'react';
import { ConfirmDialog, RestartAction } from './RestartAction';
import { SessionDisplayControls } from './SessionDisplayControls';
import { Clipboard, Eye, FolderOpen, Globe, Hand, Languages, LockKeyhole, LogOut, Mouse, Smartphone, Volume2 } from 'lucide-react';
import { t, type I18nKey } from '../lib/i18n';
import type { SessionMenuProps } from './SessionMenu';

export type MobilePanel = 'toolbar' | 'actions' | 'display';

export interface MobileSessionPanelProps extends SessionMenuProps {
  mobilePanel: MobilePanel;
  virtualMouse?: { enabled: boolean; toggle: () => void };
  onPan?: () => void;
  remoteIme?: { enabled: boolean; toggle: () => void };
  pwaOrientation?: { landscape: boolean; pending: boolean; toggle: () => Promise<boolean | undefined> };
}

export function MobileSessionPanel(p: MobileSessionPanelProps) {
  const [pendingConfirm, setPendingConfirm] = useState<'lock' | 'disconnect' | null>(null);
  const label = (key: I18nKey) => t(p.locale, key);
  const { onNotify } = p;
  const panelName = { actions: 'moreActions', display: 'screens' } as const;

  const toggle = (Icon: typeof Eye, text: I18nKey, checked: boolean, change: () => void, disabled = false, testId?: string) => (
    <label className="tool-row"><Icon /><span>{label(text)}</span>
      <input className="ui-switch" type="checkbox" role="switch" data-testid={testId} checked={checked} onChange={change} disabled={disabled} />
    </label>
  );
  const action = (Icon: typeof Eye, text: I18nKey, run: () => void, danger = false) => (
    <button type="button" className={danger ? 'tool-row destructive' : 'tool-row'} onClick={run}><Icon />{label(text)}</button>
  );
  const orientation = p.pwaOrientation;
  if (p.mobilePanel === 'toolbar') return null;

  return (
    <section className="remote-menu-panel" role="dialog" aria-label={label(panelName[p.mobilePanel])} data-testid="session-menu"
      onPointerDown={e => e.stopPropagation()}>
      {p.mobilePanel === 'actions' && <>
        <div className="tool-group">
          {toggle(Eye, 'viewOnlyActive', p.viewOnly, p.onToggleViewOnly, false, 'session-view-only-toggle')}
          {p.virtualMouse && toggle(Mouse, 'virtualMouse', p.virtualMouse.enabled, p.virtualMouse.toggle, false, 'menu-virtual-mouse')}
          {p.remoteIme && toggle(Languages, 'optUseRemoteIme', p.remoteIme.enabled, p.remoteIme.toggle, false, 'session-remote-ime')}
          {toggle(Volume2, 'remoteAudio', p.audioEnabled, p.onToggleAudio)}
          {toggle(Clipboard, 'clipSync', p.clipboardSync, p.onToggleClipboardSync, !p.clipboardAllowed)}
        </div>
        <div className="tool-group">
          {p.onOpenFiles && <button type="button" className="tool-row" data-testid="menu-files" onClick={p.onOpenFiles}><FolderOpen />{label('fileTransfer')}</button>}
          {!p.viewOnly && <button type="button" className="tool-row" data-testid="menu-switch-ime" onClick={() => { p.onQuickKey('SwitchIME'); onNotify('switchRemoteIme'); }}><Globe />{label('switchRemoteIme')}</button>}
          {p.peer?.restartAllowed && <RestartAction locale={p.locale} className="tool-row" onConfirm={p.onRestart} />}
          {!p.viewOnly && action(LockKeyhole, 'lockScreen', () => setPendingConfirm('lock'))}
          {action(LogOut, 'disconnectRemote', () => setPendingConfirm('disconnect'), true)}
        </div>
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
      {p.mobilePanel === 'display' && <>
        {(p.onPan || orientation) && <div className="tool-group">
          {p.onPan && <button type="button" className="tool-row" data-testid="menu-pan" onClick={p.onPan}>
            <Hand />{label('pan')}
          </button>}
          {orientation && <button type="button" className="tool-row" data-testid="pwa-rotate" disabled={orientation.pending}
            onClick={async () => {
              const changed = await orientation.toggle();
              if (changed === undefined) return;
              if (changed) onNotify(orientation.landscape ? 'portraitLocked' : 'landscapeLocked');
              else onNotify('pwaOrientationUnavailable', true);
            }}>
            <Smartphone />
            {label(orientation.landscape ? 'pwaSwitchToPortrait' : 'pwaSwitchToLandscape')}
          </button>}
        </div>}
        <SessionDisplayControls
          variant="mobile"
          locale={p.locale}
          peer={p.peer}
          display={p.display}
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
      </>}
    </section>
  );
}
