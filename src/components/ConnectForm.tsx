import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, HelpCircle, KeyRound, List, Loader2, UserRound, X } from 'lucide-react';
import { useConnectForm, type ConnectFormModel, type ConnectFormProps } from '../hooks/useConnectForm';
import { deviceKeyFor, formatPrimaryId, type SavedDevice } from '../lib/devices';
import { DesktopLoginFields } from './DesktopLoginFields';
import { statusLabel, t } from '../lib/i18n';
import { getSavedPassword } from '../lib/passwords';
import { ErrorBanner } from './ErrorBanner';
import { formatConnectionError } from '../lib/errors';
import { PasswordModal } from './PasswordModal';
import { PlatformIcon } from './PeerList';
import { ConfirmDialog } from './RestartAction';

export { useConnectForm, type ConnectFormModel, type ConnectFormProps };

export function ConnectForm({ model, desktopHome = false, devicesOpen, onToggleDevices }: {
  model: ConnectFormModel;
  devicesOpen?: boolean;
  onToggleDevices?: () => void;
  desktopHome?: boolean;
}) {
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
    devices = [],
    savedPasswords,
    onChangeMode,
    onChangeField,
    onSelectDevice,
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
  } = model;

  const [acOpen, setAcOpen] = useState(false);
  const [acIndex, setAcIndex] = useState(-1);
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] = useState(false);
  const [loginRevision, setLoginRevision] = useState(0);
  const acContainerRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const focusLoginAfterSelection = useRef(false);
  const lastSubmittedKey = useRef('');
  const loginKey = desktopHome ? deviceKeyFor({ mode: activeMode, peerId, host, port,
    idServer: model.idServer, serverKey: model.serverKey }) : '';
  const knownDevice = desktopHome ? devices.find(device => device.key === loginKey) : undefined;
  const hasSavedPassword = Boolean(getSavedPassword(savedPasswords, loginKey));

  useLayoutEffect(() => {
    if (focusLoginAfterSelection.current) {
      focusLoginAfterSelection.current = false;
      formRef.current?.querySelector<HTMLElement>('[data-login-entry]')?.focus();
    }
  }, [loginRevision]);

  const acMatches = useMemo(() => {
    const query = (activeMode === 'id' ? peerId : host).trim().toLowerCase();
    const idQuery = query.replace(/\s+/g, '');
    if ((!desktopHome && (!query || activeMode !== 'id')) || isConnecting || isLive) return [];
    const matches = devices.filter(device => {
      if (device.mode !== activeMode) return false;
      if (activeMode === 'direct') {
        return Boolean(device.host && (formatPrimaryId(device).toLowerCase().includes(query) ||
          device.alias?.toLowerCase().includes(query) || device.hostname?.toLowerCase().includes(query)));
      }
      if (!device.peerId) return false;
      const id = device.peerId.replace(/\s+/g, '').toLowerCase();
      if (!desktopHome && id === idQuery) return false;
      return id.includes(idQuery) || device.alias?.toLowerCase().includes(query) ||
        device.hostname?.toLowerCase().includes(query);
    });
    if (desktopHome) matches.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt);
    return matches.slice(0, 5);
  }, [devices, peerId, host, desktopHome, activeMode, isConnecting, isLive]);

  const chooseSuggestion = (device: SavedDevice) => {
    setAcOpen(false);
    setAcIndex(-1);
    if (desktopHome) {
      onSelectDevice(device);
      focusLoginAfterSelection.current = true;
      setLoginRevision(value => value + 1);
      setHeroInputError(false);
    } else {
      handleDeviceRowTap(device);
    }
  };

  const showAutocomplete = acOpen && acMatches.length > 0;
  const comboboxProps = {
    role: 'combobox',
    'aria-autocomplete': 'list' as const,
    'aria-expanded': showAutocomplete,
    'aria-controls': showAutocomplete ? 'rd-peer-suggestions' : undefined,
    'aria-activedescendant': showAutocomplete && acMatches[acIndex] ? `rd-peer-suggestion-${acIndex}` : undefined,
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;
      if (!showAutocomplete && e.key === 'ArrowDown' && acMatches.length > 0) {
        e.preventDefault();
        setAcOpen(true);
        setAcIndex(0);
        return;
      }
      if (!showAutocomplete) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setAcIndex((prev) => (prev + 1) % acMatches.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setAcIndex((prev) => (prev <= 0 ? acMatches.length - 1 : prev - 1));
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setAcOpen(false);
        setAcIndex(-1);
      }
    },
  };

  useEffect(() => {
    if (showAutocomplete && acIndex >= 0) {
      document.getElementById(`rd-peer-suggestion-${acIndex}`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [showAutocomplete, acIndex]);

  useEffect(() => {
    if (desktopHome && phase === 'error' && lastSubmittedKey.current === loginKey &&
        (connectionError?.code === 'PASSWORD_INVALID' || connectionError?.code === 'PASSWORD_REQUIRED')) {
      const input = formRef.current?.querySelector<HTMLInputElement>('input[name=devicePassword]');
      input?.focus();
      input?.select();
    }
  }, [desktopHome, phase, connectionError, loginKey]);
  const inputErrorMessage = heroInputError && (
    <p
      id="rustdesk-hero-error"
      className="rd-hero-err-text"
      data-testid="hero-input-error"
      role="alert"
    >
      {activeMode === 'id' ? t(locale, 'errMissingPeerId') : t(locale, 'errMissingHost')}
    </p>
  );
  const Heading = desktopHome ? 'h1' : 'h2';
  const deviceLibraryButton = desktopHome && (
    <button type="button" className="rd-hero-action-btn rd-device-disclosure"
      aria-expanded={devicesOpen} aria-controls={devicesOpen ? 'rd-device-library' : undefined}
      aria-label={t(locale, 'allDevices')} title={t(locale, 'allDevices')}
      onClick={onToggleDevices}>
      <List size={18} aria-hidden="true" />
    </button>
  );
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

  useEffect(() => {
    if (!showAutocomplete) return;
    const onPointerDown = (event: PointerEvent) => {
      if (acContainerRef.current && !acContainerRef.current.contains(event.target as Node)) {
        setAcOpen(false);
        setAcIndex(-1);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [showAutocomplete]);

  return (
    <>
      {/* Hero Remote ID / Direct IP Input Block */}
      <section className="rd-hero-container">
        <div className="rd-connection-heading flex items-center justify-between gap-2 mb-2.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <Heading className="text-[18px] font-medium text-[var(--ink)] m-0">
              {knownDevice
                ? knownDevice.alias || knownDevice.hostname || t(locale, 'returningDeviceLogin')
                : t(locale, desktopHome ? 'remoteLoginTitle' : 'remoteDesktop')}
            </Heading>

            {!desktopHome && <div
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
            </div>}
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
                  setAcOpen(false);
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
                  setAcOpen(false);
                  onChangeMode('direct');
                }}
              >
                {t(locale, 'modeDirect')}
              </button>
            </div>
          )}
        </div>

        {desktopHome && (
          <div className="rd-desktop-login-avatar" aria-hidden="true">
            <UserRound size={34} strokeWidth={1.6} />
          </div>
        )}
        <form
          ref={formRef}
          onFocus={e => {
            if (e.target.matches('[role="combobox"]')) return;
            // The classic arrow receives focus before its submit event consumes the highlighted device.
            if (!desktopHome && e.target.matches('button[type="submit"]')) return;
            if (!e.target.closest('[role="listbox"]')) {
              setAcOpen(false);
              setAcIndex(-1);
            }
          }}
          onSubmit={(e) => {
            if (showAutocomplete && acIndex >= 0 && acMatches[acIndex] &&
                (!desktopHome || document.activeElement === (activeMode === 'id' ? peerInputRef.current : hostInputRef.current))) {
              e.preventDefault();
              chooseSuggestion(acMatches[acIndex]);
              return;
            }
            setAcOpen(false);
            if (desktopHome) {
              lastSubmittedKey.current = loginKey;
              const fields = new FormData(e.currentTarget);
              const password = fields.get('devicePassword');
              handleHeroSubmit(e, typeof password === 'string'
                ? { password, remember: fields.has('rememberPassword') }
                : undefined);
            } else {
              handleHeroSubmit(e);
            }
          }}
          noValidate
        >
          <div ref={acContainerRef} className="relative" onBlur={e => {
              if (!e.currentTarget.contains(e.relatedTarget)) {
                setAcOpen(false);
                setAcIndex(-1);
              }
            }}>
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
                    className={peerId && !desktopHome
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
                    {...comboboxProps}
                    aria-invalid={heroInputError || undefined}
                    aria-describedby={heroInputError ? 'rustdesk-hero-error' : undefined}
                    className={`rd-hero-input font-mono-tabular${peerId ? ' has-value' : ''}`}
                    value={formattedIdValue}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t(locale, 'remoteIdLabel')}
                    onFocus={(e) => {
                      e.currentTarget.select();
                      setAcOpen(true);
                    }}
                    onChange={(e) => {
                      setAcOpen(true);
                      setAcIndex(-1);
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
                      setAcIndex(-1);
                      setAcOpen(desktopHome);
                      if (desktopHome) peerInputRef.current?.focus();
                    }}
                  >
                    <X size={20} />
                  </button>
                )}

                {desktopHome ? deviceLibraryButton : submitButton}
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
                    {...(desktopHome ? comboboxProps : {})}
                    aria-label={t(locale, 'directTargetPlaceholder')}
                    data-testid="host"
                    aria-invalid={heroInputError || undefined}
                    aria-describedby={heroInputError ? 'rustdesk-hero-error' : undefined}
                    className="rd-hero-input direct host-field font-mono-tabular"
                    value={host}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t(locale, 'directTargetPlaceholder')}
                    onFocus={(e) => { e.currentTarget.select(); setAcOpen(desktopHome); }}
                    onChange={(e) => {
                      setHeroInputError(false);
                      setAcOpen(desktopHome);
                      setAcIndex(-1);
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
                {desktopHome ? deviceLibraryButton : submitButton}
              </div>
            )}

            {desktopHome && <>
              {inputErrorMessage}
              <DesktopLoginFields key={loginKey}
              locale={locale} hasSavedPassword={hasSavedPassword} isConnecting={isConnecting} />
            </>}
            {showAutocomplete && (
              <ul
                className="rd-autocomplete"
                role="listbox"
                id="rd-peer-suggestions"
                aria-label={t(locale, 'recentSessions')}
                data-testid="peer-autocomplete"
              >
                {acMatches.map((device, index) => {
                  const idText = formatPrimaryId(device);
                  const label = device.alias || device.hostname || idText;
                  const hasPw = Boolean(savedPasswords[device.key]);
                  return (
                    <li key={device.key} id={`rd-peer-suggestion-${index}`} role="option" aria-selected={index === acIndex}>
                      <button
                        type="button"
                        tabIndex={-1}
                        className={`rd-autocomplete-item${index === acIndex ? ' active' : ''}`}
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
                            {idText}{desktopHome && device.idServer ? ` · ${device.idServer}` : ''}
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
          {!desktopHome && inputErrorMessage}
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
            onRetry={desktopHome ? () => formRef.current?.requestSubmit() : retryConnection}
            onOpenNetworkSettings={
              activeMode === 'id' ? () => openNetworkServerSetup(false) : undefined
            }
            onRetryPassword={desktopHome && connectionError?.code !== 'GATEWAY_TOKEN_INVALID'
              ? undefined : desktopHome ? () => formRef.current?.requestSubmit() : retryConnection}
          />
        )}
      </section>
    </>
  );
}

export function ConnectPasswordPrompt({ model, desktopHome = false }: { model: ConnectFormModel; desktopHome?: boolean }) {
  const {
    locale,
    password,
    savedPasswords,
    promptNeedsToken,
    isConnecting,
    onChangeField,
    onClearSavedPassword,
    passwordPromptOpen,
    activeTargetLabel,
    rememberPassword,
    pendingDeviceKey,
    promptGatewayToken,
    setRememberPassword,
    setPromptGatewayToken,
    handleConfirmPasswordConnect,
    setPasswordPromptOpen,
  } = model;
  return (
    <>
      {passwordPromptOpen && (
        <PasswordModal
          locale={locale}
          submitLabel={desktopHome ? t(locale, 'remoteLogin') : undefined}
          targetLabel={activeTargetLabel}
          password={password}
          rememberPassword={rememberPassword}
          hasSavedPassword={Boolean(getSavedPassword(savedPasswords, pendingDeviceKey))}
          gatewayToken={promptGatewayToken}
          authRequired={promptNeedsToken}
          error={model.fileCredentialError && formatConnectionError(locale, model.fileCredentialError).message}
          isConnecting={isConnecting}
          onChangePassword={(val) => onChangeField('password', val)}
          onChangeRememberPassword={setRememberPassword}
          onClearSavedPassword={() => {
            onClearSavedPassword(pendingDeviceKey);
            setRememberPassword(false);
            onChangeField('password', '');
          }}
          onChangeGatewayToken={setPromptGatewayToken}
          onSubmit={handleConfirmPasswordConnect}
          onClose={() => setPasswordPromptOpen(false)}
        />
      )}
    </>
  );
}
