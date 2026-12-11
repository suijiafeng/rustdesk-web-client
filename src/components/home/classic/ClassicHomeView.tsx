import { useMemo, useState, type Ref } from 'react';
import {
  ArrowRight,
  Clock,
  HelpCircle,
  KeyRound,
  LayoutGrid,
  List,
  Loader2,
  Settings,
  Star,
  X,
} from 'lucide-react';
import { useConnectAutocomplete } from '../../../hooks/useConnectAutocomplete';
import type { ConnectFormModel } from '../../../hooks/useConnectForm';
import { formatPrimaryId, type SavedDevice } from '../../../lib/devices';
import { statusLabel, t } from '../../../lib/i18n';
import type { SavedPasswordMap } from '../../../lib/passwords';
import { ErrorBanner } from '../../ErrorBanner';
import { PeerList, PlatformIcon } from '../../PeerList';
import { ConfirmDialog } from '../../RestartAction';

type ListTab = 'recent' | 'favorites';

export interface ClassicHomeViewProps {
  model: ConnectFormModel;
  isDesktop: boolean;
  devices: SavedDevice[];
  savedPasswords: SavedPasswordMap;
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
    port,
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
    helpAnchorRef,
    helpVisible,
    setHelpHover,
    heroInputError,
    heroErrorShake,
    setHeroErrorShake,
    setHeroInputError,
    peerInputRef,
    hostInputRef,
    handleIdInputChange,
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

  const effectiveLayout = isDesktop ? viewLayout : 'list';
  const filteredDevices = useMemo(
    () => (listTab === 'favorites' ? devices.filter((d) => d.favorite) : devices),
    [devices, listTab],
  );

  const ac = useConnectAutocomplete({
    devices,
    activeMode,
    peerId,
    host,
    disabled: isConnecting || isLive,
    includeDirect: false,
    allowEmptyQuery: false,
    excludeExactId: true,
    sortRecent: false,
  });

  const chooseSuggestion = (device: SavedDevice) => {
    ac.close();
    handleDeviceRowTap(device);
  };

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

        <div className="w-16 flex items-center justify-end gap-0.5">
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

      <main className="rd-mobile-scroll rd-mobile-home-body">
        <section className="rd-hero-container">
          <div className="rd-connection-heading flex items-center justify-between gap-2 mb-2.5">
            <div className="flex items-center gap-1.5 min-w-0">
              <h2 className="text-[18px] font-medium text-[var(--ink)] m-0">
                {t(locale, 'remoteDesktop')}
              </h2>

              <div
                ref={helpAnchorRef}
                className="relative inline-flex items-center"
                onMouseEnter={() => {
                  if (window.matchMedia?.('(hover: hover)').matches) {
                    setHelpHover(true);
                  }
                }}
                onMouseLeave={() => {
                  setHelpHover(false);
                }}
              >
                <button
                  type="button"
                  className="inline-flex items-center justify-center w-8 h-8 rounded-full text-[var(--ink-soft)] hover:bg-[var(--rd-hover-bg)] border-0 bg-transparent cursor-default"
                  data-testid="remote-help-btn"
                  aria-label={t(locale, 'helpButtonAria')}
                  aria-describedby={helpVisible ? 'remote-help-popover' : undefined}
                  onMouseDown={(e) => e.preventDefault()}
                >
                  <HelpCircle size={17} />
                </button>

                {helpVisible && (
                  <div
                    id="remote-help-popover"
                    className="rd-help-popover"
                    data-testid="remote-help-popover"
                    role="tooltip"
                  >
                    {t(locale, 'helpRemoteDesktop')}
                  </div>
                )}
              </div>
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
                  aria-selected={activeMode === 'id'}
                  data-testid="mode-id"
                  className={`rd-mode-switcher-btn${activeMode === 'id' ? ' active' : ''}`}
                  onClick={() => {
                    setHeroInputError(false);
                    ac.close();
                    onChangeMode('id');
                  }}
                >
                  {t(locale, 'modeId')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeMode === 'direct'}
                  data-testid="mode-direct"
                  className={`rd-mode-switcher-btn${activeMode === 'direct' ? ' active' : ''}`}
                  onClick={() => {
                    setHeroInputError(false);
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
            onFocus={e => {
              if (e.target.matches('[role="combobox"]')) return;
              // Keep the list stable between pointer down and submission on the arrow.
              if (e.target.matches('button[type="submit"]')) return;
              if (!e.target.closest('[role="listbox"]')) {
                ac.close();
              }
            }}
            onSubmit={(e) => {
              if (ac.showAutocomplete && ac.activeIndex >= 0 && ac.matches[ac.activeIndex]) {
                e.preventDefault();
                chooseSuggestion(ac.matches[ac.activeIndex]);
                return;
              }
              ac.setOpen(false);
              handleHeroSubmit(e);
            }}
            noValidate
          >
            <div
              ref={ac.containerRef}
              className="relative"
              onBlur={e => {
                if (!e.currentTarget.contains(e.relatedTarget)) {
                  ac.close();
                }
              }}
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
                        ? 'transition-all leading-none text-[11px] font-medium text-[var(--ink-soft)] mb-1'
                        : 'sr-only'}
                    >
                      {t(locale, 'remoteIdLabel')}
                    </label>
                    <input
                      ref={peerInputRef}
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
                      onChange={(e) => {
                        ac.setOpen(true);
                        ac.setActiveIndex(-1);
                        handleIdInputChange(e.target.value);
                      }}
                    />
                  </div>

                  {peerId && (
                    <button
                      type="button"
                      className="rd-hero-action-btn"
                      aria-label={t(locale, 'clearInput')}
                      onClick={() => {
                        setHeroInputError(false);
                        onChangeField('peerId', '');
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
                      type="text"
                      aria-label={t(locale, 'directTargetPlaceholder')}
                      data-testid="host"
                      aria-invalid={heroInputError || undefined}
                      aria-describedby={heroInputError ? 'rustdesk-hero-error' : undefined}
                      className="rd-hero-input direct host-field font-mono-tabular"
                      value={host}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={t(locale, 'directTargetPlaceholder')}
                      onFocus={(e) => {
                        e.currentTarget.select();
                        ac.setOpen(false);
                      }}
                      onChange={(e) => {
                        setHeroInputError(false);
                        ac.close();
                        onChangeField('host', e.target.value);
                      }}
                    />
                    <span className="text-[var(--ink-soft)] font-mono-tabular shrink-0">:</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      data-testid="port"
                      className="rd-hero-input direct port-field font-mono-tabular"
                      value={port}
                      aria-label={t(locale, 'directPortLabel')}
                      placeholder="21118"
                      onChange={(e) => onChangeField('port', e.target.value)}
                    />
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
                    const idText = formatPrimaryId(device);
                    const label = device.alias || device.hostname || idText;
                    const hasPw = Boolean(savedPasswords[device.key]);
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
                            <span className="block text-xs font-mono-tabular text-[var(--rd-id-ink)] truncate">
                              {idText}
                            </span>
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
                {activeMode === 'id' ? t(locale, 'errMissingPeerId') : t(locale, 'errMissingHost')}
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
                onClick={isLive ? () => setConfirmDisconnectOpen(true) : onDisconnect}
              >
                {isLive ? t(locale, 'disconnect') : t(locale, 'cancel')}
              </button>
            </div>
          )}

          <ConfirmDialog
            open={confirmDisconnectOpen}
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
              onDismiss={onDismissError}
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

          <section className="flex-1 flex flex-col px-4 md:px-0 pt-2.5 pb-4">
            <PeerList
              locale={locale}
              devices={filteredDevices}
              savedPasswords={savedPasswords}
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
          </section>
        </div>
      </main>
    </>
  );
}
