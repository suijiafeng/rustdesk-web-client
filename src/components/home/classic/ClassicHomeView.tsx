import { useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import {
  ArrowRight,
  Clock,
  KeyRound,
  LayoutGrid,
  List,
  Loader2,
  Lock,
  LockOpen,
  Settings,
  Shield,
  Star,
  X,
} from 'lucide-react';
import { useConnectAutocomplete } from '../../../hooks/useConnectAutocomplete';
import { formatPrimaryId, type SavedDevice } from '../../../lib/devices';
import { statusLabel, t } from '../../../lib/i18n';
import { hasSavedPassword, type SavedPasswordKeys, type SavedPasswordMap } from '../../../lib/passwords';
import type { VaultStatus } from '../../../lib/vault';
import type { VaultModalMode } from '../../VaultModal';
import { DirectPortInput, type ConnectFormModel } from '../../ConnectForm';
import { DeviceIdentifier } from '../../DeviceIdentifier';
import { ErrorBanner } from '../../ErrorBanner';
import { PeerList, PlatformIcon } from '../../PeerList';
import { SettingsHelp } from '../../settings/SettingsHelp';
import { ConfirmDialog } from '../../RestartAction';

type ListTab = 'recent' | 'favorites';

export interface ClassicHomeViewProps {
  model: ConnectFormModel;
  isDesktop: boolean;
  devices: SavedDevice[];
  savedPasswords: SavedPasswordKeys | SavedPasswordMap;
  vaultStatus?: VaultStatus;
  onOpenVaultModal?: (mode: VaultModalMode) => void;
  onLockVault?: () => void;
  settingsButton: Ref<HTMLButtonElement>;
  onOpenSettings: () => void;
  onClose: () => void;
  onToggleFavorite: (key: string) => void;
  onRenameDevice?: (key: string, alias: string) => void;
  onClearSavedPassword: (deviceKey: string) => void;
  onRemoveDevice: (key: string) => void;
}

export function ClassicHomeView({
  model,
  isDesktop,
  devices,
  savedPasswords,
  vaultStatus,
  onOpenVaultModal,
  onLockVault,
  settingsButton,
  onOpenSettings,
  onClose,
  onToggleFavorite,
  onRenameDevice,
  onClearSavedPassword,
  onRemoveDevice,
}: ClassicHomeViewProps) {
  const {
    locale,
    phase,
    detail,
    connectionError,
    sessionWarning,
    peerId,
    host,
    directIpEnabled,
    onChangeMode,
    onChangeField,
    onDisconnect,
    onDismissError,
    openNetworkServerSetup,
    isLive,
    isConnecting,
    activeMode,
    formattedIdValue,
    heroInputError,
    heroErrorShake,
    setHeroErrorShake,
    clearError,
    peerInputRef,
    hostInputRef,
    handleHeroSubmit,
    retryConnection,
    handleDeviceRowTap,
    handleDeviceFileTransfer,
  } = model;

  const [listTab, setListTab] = useState<ListTab>('recent');
  const [viewLayout, setViewLayout] = useState<'grid' | 'list'>(() => {
    try {
      const saved = window.localStorage.getItem('rd_web_home_layout');
      if (saved === 'grid' || saved === 'list') return saved;
    } catch {
      // Ignore storage access errors
    }
    return isDesktop ? 'grid' : 'list';
  });
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] = useState(false);
  const paneRef = useRef<HTMLElement>(null);
  const listOrigin = useRef<{ button: HTMLButtonElement; scrollTop: number } | null>(null);

  // A long list can leave connection feedback above the scroll pane. Wait for the
  // status (or error) to render before measuring, without moving an open dialog.
  useLayoutEffect(() => {
    const pane = paneRef.current;
    if (!pane || !listOrigin.current || model.passwordPromptOpen || model.serverChoice) return;
    if (!isConnecting && phase !== 'error' && !heroInputError) {
      listOrigin.current = null;
      return;
    }
    const feedback = pane.querySelector('.rd-connection-status, .rd-err-banner, .rd-hero-err-text');
    if (!feedback) return;
    const box = feedback.getBoundingClientRect();
    const bounds = pane.getBoundingClientRect();
    if (box.top < bounds.top || box.bottom > bounds.bottom) pane.scrollTop += box.bottom - bounds.bottom;
  }, [phase, isConnecting, model.passwordPromptOpen, model.serverChoice, heroInputError]);

  const returnToList = (dismiss: () => void) => {
    const origin = listOrigin.current;
    listOrigin.current = null;
    dismiss();
    if (!origin) return;
    // React must remove inert from the list before its original button can take focus.
    queueMicrotask(() => {
      if (!paneRef.current || !origin.button.isConnected) return;
      paneRef.current.scrollTop = origin.scrollTop;
      origin.button.focus({ preventScroll: true });
    });
  };

  const effectiveLayout = isDesktop ? viewLayout : 'list';
  const filteredDevices = useMemo(
    () => (listTab === 'favorites' ? devices.filter((d) => d.favorite) : devices),
    [devices, listTab],
  );

  const ac = useConnectAutocomplete({
    devices,
    currentServer: model,
    handleIdInputChange: model.handleIdInputChange,
    activeMode,
    peerId,
    host,
    disabled: isConnecting,
    includeDirect: false,
    allowEmptyQuery: false,
    excludeExactId: true,
    sortRecent: false,
  });

  const chooseSuggestion = (device: SavedDevice) => {
    listOrigin.current = null;
    ac.close();
    handleDeviceRowTap(device);
  };

  const currentDevice = (model.liveTarget && formatPrimaryId(model.liveTarget)) || t(locale, 'remoteDevice');
  const nextDevice = model.switchTarget ? formatPrimaryId(model.switchTarget) : '';
  const sameId = model.liveTarget?.mode === 'id' && model.switchTarget?.mode === 'id' && currentDevice === nextDevice;
  const submitButton = (
    <button
      type="submit"
      className="rd-hero-action-btn primary-arrow"
      data-testid="connect"
      aria-label={t(locale, 'connect')}
      disabled={isConnecting}
    >
      <ArrowRight size={24} aria-hidden="true" />
    </button>
  );

  return (
    <>
      <header className="rd-mobile-topbar" data-testid="main-topbar">
        <div className="w-16 flex items-center justify-start">
          {isLive && (
            <button
              type="button"
              className="rd-mobile-icon-btn"
              aria-label={t(locale, 'close')}
              onClick={onClose}
            >
              <X size={20} />
            </button>
          )}
        </div>

        <h1 className="text-[18px] font-semibold text-[var(--rd-topbar-ink)] m-0 tracking-[0.01em] truncate">
          {t(locale, 'appShortTitle')}
        </h1>

        <div className="min-w-16 flex items-center justify-end gap-0.5">
          {vaultStatus === 'unlocked' && onLockVault && (
            <button
              type="button"
              className="rd-mobile-icon-btn"
              data-testid="home-vault-lock"
              aria-label={t(locale, 'vaultLockAction')}
              title={t(locale, 'vaultLockAction')}
              onClick={onLockVault}
            >
              <LockOpen size={19} />
            </button>
          )}
          {vaultStatus === 'locked' && onOpenVaultModal && (
            <button
              type="button"
              className="rd-mobile-icon-btn"
              data-testid="home-vault-unlock"
              aria-label={t(locale, 'vaultUnlockAction')}
              title={t(locale, 'vaultUnlockAction')}
              onClick={() => onOpenVaultModal('unlock')}
            >
              <Lock size={19} />
            </button>
          )}
          {vaultStatus === 'unconfigured' && onOpenVaultModal && (
            <button
              type="button"
              className="rd-mobile-icon-btn"
              data-testid="home-vault-setup"
              aria-label={t(locale, 'vaultSetupAction')}
              title={t(locale, 'vaultSetupAction')}
              onClick={() => onOpenVaultModal('setup')}
            >
              <Shield size={19} />
            </button>
          )}
          <button
            type="button"
            className="rd-mobile-icon-btn"
            data-testid="mobile-open-settings"
            ref={settingsButton}
            aria-label={t(locale, 'openSettings')}
            onClick={onOpenSettings}
          >
            <Settings size={20} />
          </button>
        </div>
      </header>

      <main ref={paneRef} className="rd-mobile-scroll rd-mobile-home-body">
        <section className="rd-hero-container">
          <div className="rd-connection-heading flex items-center justify-between gap-2 mb-2.5">
            <div className="flex items-center gap-1.5 min-w-0">
              <h2 className="text-[18px] font-medium text-[var(--ink)] m-0">
                {t(locale, 'remoteDesktop')}
              </h2>

              <SettingsHelp
                locale={locale}
                label={t(locale, 'remoteDesktop')}
                ariaLabel={t(locale, 'helpButtonAria')}
                description={t(locale, 'helpRemoteDesktop')}
                testId="remote-help-btn"
                tipTestId="remote-help-popover"
              />
            </div>

            {directIpEnabled && (
              <div
                className="rd-mode-switcher"
                role="tablist"
                aria-label={t(locale, 'connectionModeAria')}
              >
                <button
                  type="button"
                  role="tab"
                  disabled={isConnecting}
                  aria-selected={activeMode === 'id'}
                  data-testid="mode-id"
                  className={`rd-mode-switcher-btn${activeMode === 'id' ? ' active' : ''}`}
                  onClick={() => {
                    clearError();
                    ac.close();
                    onChangeMode('id');
                  }}
                >
                  {t(locale, 'modeId')}
                </button>
                <button
                  type="button"
                  role="tab"
                  disabled={isConnecting}
                  aria-selected={activeMode === 'direct'}
                  data-testid="mode-direct"
                  className={`rd-mode-switcher-btn${activeMode === 'direct' ? ' active' : ''}`}
                  onClick={() => {
                    clearError();
                    ac.close();
                    onChangeMode('direct');
                  }}
                >
                  {t(locale, 'modeDirect')}
                </button>
              </div>
            )}
          </div>

          <form
            onFocus={ac.onFormFocus}
            onKeyDownCapture={ac.onFormKeyDown}
            onSubmit={(e) => {
              listOrigin.current = null;
              if (ac.activeSuggestion) {
                e.preventDefault();
                chooseSuggestion(ac.activeSuggestion);
                return;
              }
              ac.close();
              if (ac.exactNameMatch) {
                e.preventDefault();
                model.onSelectDevice(ac.exactNameMatch);
                clearError();
                return;
              }
              handleHeroSubmit(e);
            }}
            noValidate
          >
            <div
              ref={ac.containerRef}
              inert={isConnecting}
              className="relative"
              onBlur={ac.onContainerBlur}
            >
              {activeMode === 'id' ? (
                <div
                  className={`rd-hero-box${heroInputError ? ' has-error' : ''}${
                    heroErrorShake ? ' rd-shake' : ''
                  }`}
                  data-testid="hero-input-box"
                  onAnimationEnd={() => setHeroErrorShake(false)}
                >
                  <div className="flex-1 min-w-0 flex flex-col justify-center">
                    <label
                      htmlFor="rustdesk-peer-id"
                      className={peerId
                        ? 'transition-all leading-none text-xs font-medium text-[var(--ink-soft)] mb-1'
                        : 'sr-only'}
                    >
                      {t(locale, 'remoteIdLabel')}
                    </label>
                    <input
                      ref={peerInputRef}
                      disabled={isConnecting}
                      id="rustdesk-peer-id"
                      type="text"
                      inputMode="numeric"
                      data-testid="peer-id"
                      {...ac.comboboxProps}
                      aria-invalid={heroInputError || undefined}
                      aria-describedby={heroInputError ? 'rustdesk-hero-error' : undefined}
                      className={`rd-hero-input font-mono-tabular${peerId ? ' has-value' : ''}`}
                      value={formattedIdValue}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={t(locale, 'remoteIdLabel')}
                      onFocus={(e) => {
                        e.currentTarget.select();
                        ac.setOpen(true);
                      }}
                      onChange={ac.onPeerIdChange}
                    />
                  </div>

                  {peerId && (
                    <button
                      type="button"
                      className="rd-hero-action-btn"
                      disabled={isConnecting}
                      aria-label={t(locale, 'clearInput')}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => {
                        clearError();
                        onChangeField('peerId', '');
                        peerInputRef.current?.focus();
                        ac.close();
                      }}
                    >
                      <X size={20} />
                    </button>
                  )}

                  {submitButton}
                </div>
              ) : (
                <div
                  className={`rd-hero-box direct${heroInputError ? ' has-error' : ''}${
                    heroErrorShake ? ' rd-shake' : ''
                  }`}
                  data-testid="hero-input-box"
                  onAnimationEnd={() => setHeroErrorShake(false)}
                >
                  <div className="flex-1 min-w-0 flex items-center gap-2">
                    <input
                      ref={hostInputRef}
                      disabled={isConnecting}
                      type="text"
                      aria-label={t(locale, 'directTargetPlaceholder')}
                      data-testid="host"
                      aria-invalid={heroInputError && !model.portError || undefined}
                      aria-describedby={heroInputError && !model.portError ? 'rustdesk-hero-error' : undefined}
                      className="rd-hero-input direct host-field font-mono-tabular"
                      value={host}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={t(locale, 'directTargetPlaceholder')}
                      onPaste={model.handleHostPaste}
                      onBlur={model.normalizeHost}
                      onFocus={(e) => {
                        e.currentTarget.select();
                        ac.setOpen(false);
                      }}
                      onChange={(e) => {
                        ac.close();
                        onChangeField('host', e.target.value);
                      }}
                    />
                    <span className="text-[var(--ink-soft)] font-mono-tabular shrink-0">:</span>
                    <DirectPortInput model={model} />
                  </div>
                  {submitButton}
                </div>
              )}

              {ac.showAutocomplete && (
                <ul
                  className="rd-autocomplete"
                  role="listbox"
                  id="rd-peer-suggestions"
                  aria-label={t(locale, 'recentSessions')}
                  data-testid="peer-autocomplete"
                >
                  {ac.matches.map((device, index) => {
                    const label = device.alias || device.hostname || formatPrimaryId(device);
                    const hasPw = hasSavedPassword(savedPasswords, model.devicePasswordKey(device));
                    return (
                      <li key={device.key} id={`rd-peer-suggestion-${index}`} role="option" aria-selected={index === ac.activeIndex}>
                        <button
                          type="button"
                          tabIndex={-1}
                          className={`rd-autocomplete-item${index === ac.activeIndex ? ' active' : ''}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => chooseSuggestion(device)}
                        >
                          <span className="w-7 h-7 rounded-lg bg-[var(--rd-icon-tile-bg)] text-[var(--accent)] inline-flex items-center justify-center shrink-0">
                            <PlatformIcon platform={device.platform} size={15} />
                          </span>
                          <span className="min-w-0 flex-1 text-left">
                            <span className="block text-[13px] font-medium text-[var(--ink)] truncate">
                              {label}
                            </span>
                            <DeviceIdentifier device={device} className="text-xs font-mono-tabular text-[var(--rd-id-ink)]" />
                          </span>
                          {hasPw && (
                            <KeyRound
                              size={13}
                              className="text-[var(--ok)] shrink-0"
                              aria-label={t(locale, 'savedPasswordIndicator')}
                            />
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {heroInputError && (
              <p
                id="rustdesk-hero-error"
                className="rd-hero-err-text"
                data-testid="hero-input-error"
                role="alert"
              >
                {t(locale, model.heroErrorKey)}
              </p>
            )}
          </form>

          {(isConnecting || isLive) && (
            <div className="rd-connection-status mt-2.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`rd-status ${phase}`} data-testid="status">
                  {isConnecting && <Loader2 size={12} className="animate-spin mr-1" />}
                  {statusLabel(locale, phase)}
                </span>
                <p className="m-0 text-xs text-[var(--ink-soft)] truncate" data-testid="detail">
                  {detail}
                </p>
              </div>
              <button
                type="button"
                className={isLive ? 'rd-btn danger' : 'rd-btn'}
                style={{ minHeight: 32, padding: '4px 10px', fontSize: 12 }}
                data-testid={isLive ? 'disconnect' : 'cancel-connect'}
                onClick={isLive ? () => setConfirmDisconnectOpen(true) : () => returnToList(onDisconnect)}
              >
                {isLive ? t(locale, 'disconnect') : t(locale, 'cancel')}
              </button>
            </div>
          )}

          <ConfirmDialog
            open={isLive && Boolean(model.switchTarget)}
            locale={locale}
            title={t(locale, 'switchDevice')}
            description={t(locale, sameId ? 'switchSameIdPrompt' : 'switchDevicePrompt')
              .replace('{current}', () => currentDevice)
              .replace('{next}', () => nextDevice)}
            confirmLabel={t(locale, 'switchDevice')}
            onClose={model.closeSwitch}
            onConfirm={model.confirmSwitch}
          />

          <ConfirmDialog
            open={isLive && confirmDisconnectOpen}
            locale={locale}
            title={t(locale, 'disconnectRemote')}
            description={t(locale, 'confirmDisconnect')}
            confirmLabel={t(locale, 'disconnect')}
            onClose={() => setConfirmDisconnectOpen(false)}
            onConfirm={onDisconnect}
          />

          {!isLive && !isConnecting && (phase === 'error' || sessionWarning) && (
            <ErrorBanner
              locale={locale}
              message={typeof sessionWarning === 'string' ? t(locale, sessionWarning) : detail}
              error={connectionError ?? (typeof sessionWarning === 'object' ? sessionWarning ?? undefined : undefined)}
              autoReconnect={model.autoReconnect}
              onCancelAutoReconnect={model.onCancelAutoReconnect}
              onDismiss={() => returnToList(onDismissError)}
              onRetry={retryConnection}
              onOpenNetworkSettings={
                activeMode === 'id' ? () => openNetworkServerSetup(false) : undefined
              }
              onRetryPassword={retryConnection}
            />
          )}
        </section>

        <div className="rd-home-content">
          <div className="rd-subtab-bar" data-testid="home-subtab-bar">
            <div className="flex items-center gap-1" role="tablist" aria-label={t(locale, 'recentSessions')}>
              <button
                type="button"
                role="tab"
                aria-selected={listTab === 'recent'}
                aria-label={t(locale, 'recentSessions')}
                data-testid="mobile-subtab-recent"
                className={`rd-subtab-btn${listTab === 'recent' ? ' active' : ''}`}
                onClick={() => setListTab('recent')}
              >
                <Clock size={17} />
                <span>{t(locale, 'recentSessions')}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={listTab === 'favorites'}
                aria-label={t(locale, 'tabFavorites')}
                data-testid="mobile-subtab-favorites"
                className={`rd-subtab-btn${listTab === 'favorites' ? ' active' : ''}`}
                onClick={() => setListTab('favorites')}
              >
                <Star size={17} />
                <span>{t(locale, 'tabFavorites')}</span>
              </button>
            </div>

            {isDesktop && (
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  className="rd-subtab-btn"
                  data-testid="toggle-device-layout"
                  aria-label={
                    viewLayout === 'grid' ? t(locale, 'listViewAria') : t(locale, 'gridViewAria')
                  }
                  onClick={() =>
                    setViewLayout((prev) => {
                      const next = prev === 'grid' ? 'list' : 'grid';
                      try {
                        window.localStorage.setItem('rd_web_home_layout', next);
                      } catch {
                        // Ignore storage quota errors
                      }
                      return next;
                    })
                  }
                >
                  {viewLayout === 'grid' ? <LayoutGrid size={18} /> : <List size={18} />}
                </button>
              </div>
            )}
          </div>

          <section className="flex-1 flex flex-col px-4 md:px-0 pt-2.5 pb-4" inert={isConnecting}
            onClickCapture={event => {
              const button = (event.target as Element).closest('button');
              if (!button?.closest('li') || button.closest('[data-device-menu-root]') || !paneRef.current) return;
              listOrigin.current = { button, scrollTop: paneRef.current.scrollTop };
            }}>
            {vaultStatus === 'locked' && onOpenVaultModal ? (
              <div
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--line)] bg-[var(--panel)] px-4 py-3.5"
                data-testid="vault-locked-banner"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span className="w-9 h-9 rounded-lg bg-[var(--rd-icon-tile-bg)] text-[var(--accent)] inline-flex items-center justify-center shrink-0">
                    <Lock size={18} aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-[var(--ink)]">{t(locale, 'vaultLockedBanner')}</div>
                    <div className="text-xs text-[var(--ink-soft)] mt-0.5">{t(locale, 'vaultLockedBannerHint')}</div>
                  </div>
                </div>
                <button
                  type="button"
                  className="rd-btn primary shrink-0"
                  data-testid="vault-banner-unlock"
                  onClick={() => onOpenVaultModal('unlock')}
                >
                  {t(locale, 'vaultUnlockAction')}
                </button>
              </div>
            ) : (
              <PeerList
                locale={locale}
                devices={filteredDevices}
                savedPasswords={savedPasswords}
                devicePasswordKey={model.devicePasswordKey}
                listTab={listTab}
                searchQuery=""
                layout={effectiveLayout}
                onSelect={handleDeviceRowTap}
                onFileTransfer={!isLive && phase !== 'connecting' ? handleDeviceFileTransfer : undefined}
                onToggleFavorite={onToggleFavorite}
                onRename={onRenameDevice}
                onClearSavedPassword={onClearSavedPassword}
                onRemove={onRemoveDevice}
              />
            )}
          </section>
        </div>
      </main>
    </>
  );
}
