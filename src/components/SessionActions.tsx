import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Activity, LockKeyhole, LogOut, Power } from 'lucide-react';
import { t } from '../lib/i18n';
import { ConfirmDialog } from './RestartAction';
import { SessionContext, SessionUIContext } from './SessionContext';

const menuControls = 'button:enabled, input:enabled, [tabindex="0"]';

export function SessionMenuDialog({ label, panel, children }: {
  label: string;
  panel?: 'actions' | 'display';
  children: ReactNode;
}) {
  const { closeChrome } = useContext(SessionUIContext)!;
  const menu = useRef<HTMLElement>(null);
  const initial = useRef(true);
  useLayoutEffect(() => {
    // Revoking control may remove both the lock confirmation and its opener.
    // Keep Tab working without stealing focus from a portal or the mobile dock.
    const active = document.activeElement;
    if (initial.current || active === document.body || active?.matches(':disabled')) {
      initial.current = false;
      menu.current?.querySelector<HTMLElement>(menuControls)?.focus();
    }
  });

  const handleEscape = (event: KeyboardEvent<HTMLElement>) => {
    // A closed select trigger defers Escape to the menu. Open portals handle it themselves.
    if (event.key !== 'Escape' || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
    event.preventDefault();
    if (!event.repeat) closeChrome();
  };

  return (
    <section ref={menu} className={panel ? 'remote-menu-panel' : 'sheet-menu'} data-panel={panel}
      data-testid="session-menu" data-input-scope="local" role="dialog" aria-label={label}
      aria-describedby={panel ? undefined : 'session-menu-detail'} tabIndex={-1}
      onKeyDown={handleEscape} onPointerDown={event => event.stopPropagation()}>
      {children}
    </section>
  );
}

export function useOpenSessionDetails() {
  const { isTouchLayout, menuOpen, closeChrome, setMobilePanel, setDiagnosticsOpen } = useContext(SessionUIContext)!;
  const open = () => {
    if (menuOpen) {
      if (isTouchLayout) setMobilePanel('toolbar');
      else closeChrome();
    }
    setDiagnosticsOpen(true);
  };
  return (event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail) return open();
    // The menu or badge disappears. Keep the next Escape in the details panel.
    const stage = event.currentTarget.closest('.stage');
    flushSync(open);
    stage?.querySelector<HTMLButtonElement>('.diag-close')?.focus({ preventScroll: true });
  };
}

export function SessionDetailsAction() {
  const { locale, telemetryStore, peer } = useContext(SessionContext)!;
  const { isTouchLayout } = useContext(SessionUIContext)!;
  const openDetails = useOpenSessionDetails();
  // Use the same measured RTT as the toolbar. Frame age depends on clock skew.
  const delay = useSyncExternalStore(telemetryStore.subscribeRtt, telemetryStore.getRttSnapshot, telemetryStore.getRttSnapshot);
  const host = peer?.hostname || peer?.username;
  return (
    <button type="button" className={`${isTouchLayout ? 'tool-row' : 'session-setting-row'} session-details-action`}
      data-testid="menu-diagnostics" onClick={openDetails}>
      <Activity aria-hidden="true" />
      <span>{t(locale, 'diagTitle')}</span>
      {host && <bdi title={host}>{host}</bdi>}
      {Number.isFinite(delay) && delay > 0 && <small>{Math.round(delay)} ms</small>}
    </button>
  );
}

// Keep both disruptive actions outside the scrolling settings, even on short screens.
export function SessionActions() {
  const { locale, peer, displayPrefs, quickKey, disconnect } = useContext(SessionContext)!;
  const { isTouchLayout } = useContext(SessionUIContext)!;
  const [pending, setPending] = useState<'lock' | 'disconnect' | null>(null);
  const canLock = !displayPrefs.viewOnly && peer?.keyboardAllowed !== false;
  if (!canLock && pending === 'lock') setPending(null);
  const DisconnectIcon = isTouchLayout ? LogOut : Power;
  const actionLabel = t(locale, pending === 'lock' ? 'lockScreen' : 'disconnectRemote');
  return (
    <footer className="session-menu-footer">
      {canLock && (
        <button type="button" data-testid="menu-lock" onClick={() => setPending('lock')}>
          <LockKeyhole aria-hidden="true" />{t(locale, 'lockScreen')}
        </button>
      )}
      <button type="button" className="destructive" data-testid="disconnect" onClick={() => setPending('disconnect')}>
        <DisconnectIcon aria-hidden="true" />{t(locale, 'disconnectRemote')}
      </button>
      <ConfirmDialog
        variant="remote-action"
        open={pending !== null}
        locale={locale}
        title={actionLabel}
        description={t(locale, pending === 'lock' ? 'confirmLock' : 'confirmDisconnect')}
        confirmLabel={actionLabel}
        onClose={() => setPending(null)}
        onConfirm={() => {
          if (pending === 'lock' && canLock) quickKey('Lock');
          else if (pending === 'disconnect') disconnect();
        }}
      />
    </footer>
  );
}
