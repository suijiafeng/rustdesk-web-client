import { SHOW_ADVANCED_MENU_ITEMS } from './menuOptions';
import { ConfirmDialog, RestartAction } from './RestartAction';
import { ModifierMappingSelect } from './ModifierMappingSelect';
import { ScrollDirectionSelect } from './ScrollDirectionSelect';
import { MobileSessionPanel, type MobileSessionPanelProps } from './MobileSessionPanel';
import { SessionDisplayControls } from './SessionDisplayControls';
import React, { useRef, useState } from 'react';
import {
  ArrowDownUp, FolderOpen, Keyboard,
  Clipboard, Eye, LockKeyhole, ShieldAlert, Volume2, Hand, MousePointer2,
  Pin,
  Power,
  Sliders,
  Monitor,
  X,
} from 'lucide-react';
import { sessionWarningMessage, type SessionWarning } from '../lib/errors';
import { statusLabel, switchedToPage, t, type I18nKey, type Locale, type SessionTipMessage } from '../lib/i18n';
import { type CodecSupport, type PeerMessage, type QualityLevel } from '../lib/protocol';
import type { ConnectionPhase } from './RustDeskShell';

import { type ModifierMapping, type PreferredCodec } from '../lib/displayPrefs';
import { encryptionLabelKeyFor, routeLabelKeyFor } from '../lib/routeDiagnostics';
import { useSessionStats, useTelemetryRtt, type SessionStats, type SessionStatsStore, type TelemetryStore } from '../lib/sessionStats';
export type { SessionStats } from '../lib/sessionStats';

type MenuTab = 'control' | 'display';

export interface SessionMenuProps {
  clipboardSync: boolean;
  clipboardAllowed: boolean;
  onToggleClipboardSync: () => void;
  onNotify: (message: SessionTipMessage, error?: boolean) => void;
  locale: Locale;
  audioEnabled: boolean;
  onToggleAudio: () => void;
  mobileLayout: boolean;
  followWindow: boolean;
  onToggleFollowWindow: () => void;
  phase: ConnectionPhase;
  peer: PeerMessage | null;
  sessionWarning: SessionWarning | null;
  display: number;
  pendingDisplay?: number | null;
  touchMode: boolean;
  viewOnly: boolean;
  onToggleViewOnly: () => void;
  sizes: { width: number; height: number }[];
  onResolution: (width: number, height: number) => void;
  stats: SessionStats;
  rtt: number;
  quality: QualityLevel;
  customQuality: number;
  targetFps: number;
  preferredCodec: PreferredCodec;
  trueColor?: boolean;
  codecSupport?: CodecSupport | null;
  privacyEnabled: boolean;
  privacyPending: boolean;
  onTogglePrivacy: () => void;
  onClose: () => void;
  onOpenConnection: () => void;
  onOpenFiles?: () => void;
  fileLabel?: string;
  onRestart: () => void;
  onDisconnect: () => void;
  onToggleTouchMode?: () => void;
  reverseScroll: boolean;
  onReverseScrollChange: (reverse: boolean) => void;
  modifierMapping?: ModifierMapping;
  onModifierMappingChange?: (mapping: ModifierMapping) => void;
  onSwitchDisplay: (index: number) => void;
  onQuickKey: (name: 'Esc' | 'Tab' | 'Ctrl+C' | 'Ctrl+V' | 'Ctrl+Alt+Del' | 'Lock') => void;
  showCtrlAltDel?: boolean;
  toolbarPin?: { pinned: boolean; toggle: () => void };
  onChangeQuality: (quality: QualityLevel, fps: number, codec?: PreferredCodec, customQuality?: number) => void;
  onToggleTrueColor?: (enabled: boolean) => void;
}

export function SessionMenu({
  statsStore,
  telemetryStore,
  rtt,
  ...props
}: Omit<MobileSessionPanelProps, 'stats' | 'rtt'> & {
  statsStore: SessionStatsStore;
  telemetryStore?: TelemetryStore;
  rtt?: number;
}) {
  const stats = useSessionStats(statsStore);
  const liveRtt = useTelemetryRtt(telemetryStore) ?? rtt ?? 0;
  if (props.mobileLayout) return <MobileSessionPanel key={props.mobilePanel} {...props} stats={stats} rtt={liveRtt} />;
  return <DesktopSessionMenu {...props} stats={stats} rtt={liveRtt} />;
}

function DesktopSessionMenu({
  clipboardSync, clipboardAllowed, onToggleClipboardSync,
  privacyEnabled, privacyPending, onTogglePrivacy, onNotify,
  locale,
  audioEnabled,
  onToggleAudio,
  followWindow,
  onToggleFollowWindow,
  phase,
  peer,
  sessionWarning,
  display,
  pendingDisplay,
  touchMode,
  viewOnly, onToggleViewOnly,
  sizes, onResolution,
  stats,
  rtt,
  quality,
  customQuality,
  targetFps,
  preferredCodec,
  trueColor,
  codecSupport,
  onClose,
  onOpenConnection, onOpenFiles, fileLabel,
  onRestart,
  onDisconnect,
  onToggleTouchMode,
  reverseScroll, onReverseScrollChange,
  modifierMapping = 'auto', onModifierMappingChange,
  onSwitchDisplay,
  onQuickKey,
  showCtrlAltDel = false,
  toolbarPin,
  onChangeQuality,
  onToggleTrueColor,
}: SessionMenuProps) {
  const [activeTab, setActiveTab] = useState<MenuTab>('control');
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
  const displayRtt = rtt || stats.delayMs;

  const tabs: Array<{ id: MenuTab; label: I18nKey; icon: React.ReactNode }> = [
    { id: 'control', label: 'menuTabControl', icon: <Sliders size={14} /> },
    { id: 'display', label: 'menuTabDisplay', icon: <Monitor size={14} /> },
  ];

  return (
    <div
      className="scrim"
      data-testid="session-backdrop"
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
              {displayRtt > 0 ? ` · ${displayRtt} ms` : ''}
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
              {onToggleTouchMode && <div className="session-group session-mode-switch" role="group" aria-label={t(locale, 'input')}>
                <button type="button" aria-pressed={touchMode} onClick={() => {
                  if (!touchMode) { onToggleTouchMode(); onNotify('switchedToTouch'); }
                }}><Hand size={18} />{t(locale, 'touch')}</button>
                <button type="button" aria-pressed={!touchMode} onClick={() => {
                  if (touchMode) { onToggleTouchMode(); onNotify('switchedToMouse'); }
                }}><MousePointer2 size={18} />{t(locale, 'mouse')}</button>
              </div>}
              <div className="session-group">
                <label className="session-setting-row"><Eye /><span>{t(locale, 'viewOnlyActive')}</span>
                  <input className="ui-switch" type="checkbox" role="switch" data-testid="session-view-only-toggle"
                    checked={viewOnly} onChange={onToggleViewOnly} />
                </label>
                {SHOW_ADVANCED_MENU_ITEMS && (
                  <>
                    <label className="session-setting-row"><ArrowDownUp /><span>{t(locale, 'scrollDirection')}</span>
                      <ScrollDirectionSelect locale={locale} tone="remote" testId="session-reverse-scroll"
                      reverse={reverseScroll} onChange={onReverseScrollChange} />
                    </label>
                    {onModifierMappingChange && <label className="session-setting-row"><Keyboard /><span>{t(locale, 'modifierMapping')}</span>
                      <ModifierMappingSelect locale={locale} tone="remote" testId="session-modifier-mapping"
                      remotePlatform={peer?.platform} value={modifierMapping} onChange={onModifierMappingChange} />
                    </label>}
                  </>
                )}
                <label className="session-setting-row"><Volume2 /><span>{t(locale, 'remoteAudio')}</span>
                  <input className="ui-switch" type="checkbox" role="switch" checked={audioEnabled} onChange={onToggleAudio} />
                </label>
                <label className="session-setting-row"><Clipboard /><span>{t(locale, 'clipSync')}</span>
                  <input className="ui-switch" type="checkbox" role="switch" checked={clipboardSync} disabled={!clipboardAllowed} onChange={onToggleClipboardSync} />
                </label>
                {SHOW_ADVANCED_MENU_ITEMS && toolbarPin && <label className="session-setting-row"><Pin /><span>{t(locale, 'toolbarPin')}</span>
                  <input className="ui-switch" type="checkbox" role="switch" data-testid="menu-toolbar-pin"
                    checked={toolbarPin.pinned} onChange={toolbarPin.toggle} />
                </label>}
              </div>
              <div className="session-group">
                {onOpenFiles && <button type="button" className="session-setting-row" data-testid="menu-files" onClick={onOpenFiles}><FolderOpen /><span>{fileLabel ?? t(locale, 'fileTransfer')}</span></button>}
                {!viewOnly && showCtrlAltDel && <button type="button" className="session-setting-row" data-testid="menu-cad" onClick={() => setPendingConfirm('cad')}><ShieldAlert /><span>Ctrl+Alt+Del</span></button>}
                {SHOW_ADVANCED_MENU_ITEMS && !viewOnly && peer?.restartAllowed && <RestartAction locale={locale} className="session-setting-row" onConfirm={onRestart} />}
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
                  if (pendingConfirm === 'cad') onQuickKey('Ctrl+Alt+Del');
                  else if (pendingConfirm === 'lock') onQuickKey('Lock');
                  else if (pendingConfirm === 'disconnect') onDisconnect();
                }}
              />
            </div>
          )}
          {activeTab === 'display' && (
            <div role="tabpanel">
              <SessionDisplayControls
                variant="desktop"
                locale={locale}
                peer={peer}
                display={display}
                pendingDisplay={pendingDisplay}
                viewOnly={viewOnly}
                stats={stats}
                sizes={sizes}
                quality={quality}
                customQuality={customQuality}
                targetFps={targetFps}
                preferredCodec={preferredCodec}
                trueColor={trueColor}
                codecSupport={codecSupport}
                privacyEnabled={privacyEnabled}
                privacyPending={privacyPending}
                followWindow={followWindow}
                onSwitchDisplay={onSwitchDisplay}
                onTogglePrivacy={onTogglePrivacy}
                onResolution={onResolution}
                onChangeQuality={onChangeQuality}
                onToggleTrueColor={onToggleTrueColor}
                onToggleFollowWindow={onToggleFollowWindow}
                onNotify={onNotify}
              />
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
          <button ref={connectionButton} type="button" className="session-setting-row" onClick={onOpenConnection}>
            <Monitor /><span>{t(locale, 'connectionManage')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
