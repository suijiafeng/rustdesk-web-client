import { SHOW_ADVANCED_MENU_ITEMS } from './menuOptions';
import { ConfirmDialog, RestartAction } from './RestartAction';
import { ModifierMappingSelect, modifierMappingLabel } from './ModifierMappingSelect';
import { ScrollDirectionSelect } from './ScrollDirectionSelect';
import { MobileSessionPanel } from './MobileSessionPanel';
import { SessionDisplayControls } from './SessionDisplayControls';
import React, { useContext, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowDownUp, FolderOpen, Keyboard,
  Clipboard, Eye, LockKeyhole, ShieldAlert, Volume2, Hand, MousePointer2,
  Pin,
  Power,
  Sliders,
  Monitor,
  X,
} from 'lucide-react';
import { SessionContext, SessionUIContext } from './SessionContext';
import { sessionWarningMessage } from '../lib/errors';
import { statusLabel, switchedToPage, t, type I18nKey } from '../lib/i18n';

import { encryptionLabelKeyFor, routeLabelKeyFor } from '../lib/routeDiagnostics';
import { useSessionStats } from '../lib/sessionStats';

type MenuTab = 'control' | 'display';

function SessionLatency() {
  const { telemetryStore } = useContext(SessionContext)!;
  const stats = useSessionStats(telemetryStore.statsStore);
  const rtt = useSyncExternalStore(telemetryStore.subscribeRtt, telemetryStore.getRttSnapshot, telemetryStore.getRttSnapshot);
  const delay = rtt || stats.delayMs;
  return delay > 0 ? ` · ${delay} ms` : null;
}

export function SessionMenu({ visible = true }: { visible?: boolean }) {
  const { isTouchLayout, mobilePanel } = useContext(SessionUIContext)!;
  // Keep the selected tab across display changes, without leaving an
  // actionable menu or pending confirmation behind the recovery overlay.
  const [activeTab, setActiveTab] = useState<MenuTab>('control');
  if (!visible) return null;
  if (isTouchLayout) return <MobileSessionPanel key={mobilePanel} />;
  return <DesktopSessionMenu activeTab={activeTab} setActiveTab={setActiveTab} />;
}

function DesktopSessionMenu({ activeTab, setActiveTab }: {
  activeTab: MenuTab;
  setActiveTab: (tab: MenuTab) => void;
}) {
  const {
    locale, phase, peer, sessionWarning, displayPrefs, updateDisplayPrefs, changeViewOnly,
    audio, clipboard, files, touchMode, toggleTouchMode, quickKey, showCtrlAltDel, restart, disconnect,
  } = useContext(SessionContext)!;
  const {
    closeChrome: onClose, openConnection, showSessionTip: onNotify, toolbarPinned, toggleToolbarPin,
  } = useContext(SessionUIContext)!;
  const { viewOnly, reverseMouseWheel, modifierMapping } = displayPrefs;
  const [pendingConfirm, setPendingConfirm] = useState<'cad' | 'lock' | 'disconnect' | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const connectionButton = useRef<HTMLButtonElement>(null);

  const handleMenuKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    // Select lists and confirmation dialogs render in portals and own their focus.
    if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
    if (event.key === 'Escape') {
      // A closed select trigger handles local keys outside the global keyboard listener.
      event.preventDefault();
      if (!event.repeat) onClose();
      return;
    }
    if (event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey) return;
    const first = closeButton.current;
    const last = connectionButton.current;
    if (event.target === event.currentTarget || event.target === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  };

  const hostTitle = peer?.hostname || peer?.username || t(locale, 'remoteDevice');
  const platformLabel = peer?.platform || t(locale, 'unknownPlatform');
  const linkLabel = t(locale, encryptionLabelKeyFor(peer));
  const routeKey = routeLabelKeyFor(peer?.route);
  const routeLabel = routeKey ? t(locale, routeKey) : null;

  const tabs: Array<{ id: MenuTab; label: I18nKey; icon: React.ReactNode }> = [
    { id: 'control', label: 'menuTabControl', icon: <Sliders size={14} /> },
    { id: 'display', label: 'menuTabDisplay', icon: <Monitor size={14} /> },
  ];

  return (
    <div
      className="scrim"
      data-testid="session-backdrop"
      data-input-scope="local"
      onPointerDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="sheet sheet-menu"
        data-testid="session-menu"
        data-input-scope="local"
        role="dialog"
        aria-label={t(locale, 'session')}
        tabIndex={-1}
        onKeyDown={handleMenuKey}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div
          className="sm:hidden w-10 h-1 rounded-full bg-[var(--line)] mx-auto mb-2.5"
          aria-hidden="true"
        />

        {/* Header */}
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--rd-divider)]">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold text-[var(--ink)] m-0 truncate">
                {hostTitle}
              </h2>
              <span className={`rd-status ${phase}`} data-testid="status">
                {statusLabel(locale, phase)}
              </span>
            </div>
            <p className="text-xs text-[var(--ink-soft)] m-0 mt-0.5 truncate" data-testid="detail">
              {platformLabel} · {linkLabel}
              {routeLabel ? ` · ${routeLabel}` : ''}
              <SessionLatency />
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              ref={closeButton}
              autoFocus
              type="button"
              className="rd-btn"
              style={{ minWidth: 36, minHeight: 36, padding: 6 }}
              data-testid="session-close"
              aria-label={t(locale, 'close')}
              onClick={onClose}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Session tabs */}
        <div
          className="rd-session-tabs"
          role="tablist"
          aria-label={t(locale, 'session')}
        >
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              data-testid={`menu-tab-${tab.id}`}
              className={`rd-session-tab${activeTab === tab.id ? ' active' : ''}`}
              onClick={() => {
                if (activeTab === tab.id) return;
                setActiveTab(tab.id);
                onNotify(switchedToPage(tab.label));
              }}
            >
              {tab.icon}
              <span>{t(locale, tab.label)}</span>
            </button>
          ))}
        </div>

        <div className="session-menu-body" key={activeTab}>
          {activeTab === 'control' && (
            <div role="tabpanel">
              {toggleTouchMode && <div className="session-group session-mode-switch" role="group" aria-label={t(locale, 'input')}>
                <button type="button" aria-pressed={touchMode} onClick={() => {
                  if (!touchMode) { toggleTouchMode(); onNotify('switchedToTouch'); }
                }}><Hand size={18} />{t(locale, 'touch')}</button>
                <button type="button" aria-pressed={!touchMode} onClick={() => {
                  if (touchMode) { toggleTouchMode(); onNotify('switchedToMouse'); }
                }}><MousePointer2 size={18} />{t(locale, 'mouse')}</button>
              </div>}
              <div className="session-group">
                <label className="session-setting-row"><Eye /><span>{t(locale, 'viewOnlyActive')}</span>
                  <input className="ui-switch" type="checkbox" role="switch" data-testid="session-view-only-toggle"
                    checked={viewOnly} onChange={() => {
                      changeViewOnly(!viewOnly);
                      onClose();
                    }} />
                </label>
                {SHOW_ADVANCED_MENU_ITEMS && (
                  <>
                    <label className="session-setting-row"><ArrowDownUp /><span>{t(locale, 'scrollDirection')}</span>
                      <ScrollDirectionSelect locale={locale} tone="remote" testId="session-reverse-scroll"
                      reverse={reverseMouseWheel} onChange={reverse => {
                        updateDisplayPrefs({ reverseMouseWheel: reverse });
                        onNotify(language => `${t(language, 'scrollDirection')} · ${t(language, reverse ? 'scrollDirectionReverse' : 'scrollDirectionNatural')}`);
                      }} />
                    </label>
                    <label className="session-setting-row"><Keyboard /><span>{t(locale, 'modifierMapping')}</span>
                      <ModifierMappingSelect locale={locale} tone="remote" testId="session-modifier-mapping"
                      remotePlatform={peer?.platform} value={modifierMapping} onChange={mapping => {
                        updateDisplayPrefs({ modifierMapping: mapping });
                        onNotify(language => `${t(language, 'modifierMapping')} · ${modifierMappingLabel(language, mapping, peer?.platform)}`);
                      }} />
                    </label>
                  </>
                )}
                <label className="session-setting-row"><Volume2 /><span>{t(locale, 'remoteAudio')}</span>
                  <input className="ui-switch" type="checkbox" role="switch" checked={audio.enabled} onChange={audio.toggle} />
                </label>
                <label className="session-setting-row"><Clipboard /><span>{t(locale, 'clipSync')}
                  {clipboard.disabledReason && <small className="clipboard-reason">{clipboard.disabledReason}</small>}
                </span>
                  <input className="ui-switch" type="checkbox" role="switch" checked={clipboard.enabled && clipboard.allowed} disabled={!clipboard.allowed} onChange={clipboard.toggle} />
                </label>
                {SHOW_ADVANCED_MENU_ITEMS && <label className="session-setting-row"><Pin /><span>{t(locale, 'toolbarPin')}</span>
                  <input className="ui-switch" type="checkbox" role="switch" data-testid="menu-toolbar-pin"
                    checked={toolbarPinned} onChange={toggleToolbarPin} />
                </label>}
              </div>
              <div className="session-group">
                {files.open && <button type="button" className="session-setting-row" data-testid="menu-files" onClick={files.open}><FolderOpen /><span>{files.label}</span></button>}
                {!viewOnly && showCtrlAltDel && <button type="button" className="session-setting-row" data-testid="menu-cad" onClick={() => setPendingConfirm('cad')}><ShieldAlert /><span>Ctrl+Alt+Del</span></button>}
                {SHOW_ADVANCED_MENU_ITEMS && !viewOnly && peer?.restartAllowed && <RestartAction locale={locale} className="session-setting-row" onConfirm={restart} />}
                {!viewOnly && <button type="button" className="session-setting-row" onClick={() => setPendingConfirm('lock')}><LockKeyhole /><span>{t(locale, 'lockScreen')}</span></button>}
                <button type="button" className="session-setting-row destructive" data-testid="disconnect" onClick={() => setPendingConfirm('disconnect')}><Power /><span>{t(locale, 'disconnectRemote')}</span></button>
              </div>
              <ConfirmDialog
                open={pendingConfirm !== null}
                locale={locale}
                title={pendingConfirm === 'cad' ? 'Ctrl+Alt+Del' : t(locale, pendingConfirm === 'lock' ? 'lockScreen' : 'disconnectRemote')}
                description={t(locale, pendingConfirm === 'cad' ? 'confirmCtrlAltDel' : pendingConfirm === 'lock' ? 'confirmLock' : 'confirmDisconnect')}
                confirmLabel={t(locale, pendingConfirm === 'cad' ? 'send' : pendingConfirm === 'lock' ? 'lockScreen' : 'disconnectRemote')}
                onClose={() => setPendingConfirm(null)}
                onConfirm={() => {
                  if (pendingConfirm === 'cad') quickKey('Ctrl+Alt+Del');
                  else if (pendingConfirm === 'lock') quickKey('Lock');
                  else if (pendingConfirm === 'disconnect') disconnect();
                }}
              />
            </div>
          )}
          {activeTab === 'display' && (
            <div role="tabpanel">
              <SessionDisplayControls />
            </div>
          )}

          {sessionWarning && (
            <div
              className="mt-3 rounded-lg border border-[var(--rd-err-border)] bg-[var(--bad-bg)] px-3 py-2 text-xs text-[var(--bad)] leading-relaxed"
              data-testid="decoder-error"
              role="alert"
            >
              {sessionWarningMessage(locale, sessionWarning)}
            </div>
          )}

        </div>
        <div className="session-menu-footer">
          <button ref={connectionButton} type="button" className="session-setting-row" onClick={openConnection}>
            <Monitor /><span>{t(locale, 'connectionManage')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
