import { useEffect, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { KeyRound, UserRound, X } from 'lucide-react';
import type { ErrorPayload } from '../../../../shared/errors';
import { useConnectAutocomplete } from '../../../hooks/useConnectAutocomplete';
import type { ConnectFormModel } from '../../../hooks/useConnectForm';
import { deviceKeyFor, formatPrimaryId, type SavedDevice } from '../../../lib/devices';
import { formatAutoReconnectStatus } from '../../../lib/autoReconnect';
import { formatConnectionError, type FormattedError } from '../../../lib/errors';
import { t, type Locale } from '../../../lib/i18n';
import { getSavedPassword } from '../../../lib/passwords';
import { PlatformIcon } from '../../PeerList';
import { DesktopHomeLayout } from './DesktopHomeLayout';
import { DesktopLoginFields } from './DesktopLoginFields';

function WindowsLoginError({
  locale,
  message,
  error,
  onRetryPassword,
  autoReconnect,
  onCancelAutoReconnect,
}: {
  locale: Locale;
  message: string;
  error?: ErrorPayload;
  onRetryPassword?: () => void;
  autoReconnect?: ConnectFormModel['autoReconnect'];
  onCancelAutoReconnect?: () => void;
}) {
  const formatted: FormattedError = error ? formatConnectionError(locale, error) : {
    kind: 'generic',
    title: t(locale, 'errTitleGeneric'),
    message: message || t(locale, 'errMsgUnexpected'),
  };
  const showAuthRetry = Boolean(formatted.kind === 'auth' && onRetryPassword);
  const bodyText = formatted.message || formatted.title;

  return (
    <div className="rd-err-banner rd-win-login-error" data-testid="error-banner" role="alert">
      {bodyText && (
        <p className="rd-win-error-message" data-testid="detail">
          {bodyText}
        </p>
      )}
      {autoReconnect && (
        <div className="rd-win-error-actions">
          <span className="rd-win-error-message" data-testid="auto-reconnect-status">
            {autoReconnect.waitingForNetwork ? t(locale, 'waitingForNetwork') : formatAutoReconnectStatus(locale, autoReconnect)}
          </span>
          <button type="button" className="rd-win-login-btn" onClick={onCancelAutoReconnect}
            data-testid="auto-reconnect-cancel">{t(locale, 'cancel')}</button>
        </div>
      )}
      {showAuthRetry && (
        <div className="rd-win-error-actions">
          <button
            type="button"
            className="rd-win-login-btn primary"
            data-testid="error-action-password"
            onClick={onRetryPassword}
          >
            {t(locale, error?.code === 'GATEWAY_TOKEN_INVALID' ? 'actionRetryGatewayToken' : 'actionRetryPassword')}
          </button>
        </div>
      )}
    </div>
  );
}

export interface WindowsHomeViewProps {
  model: ConnectFormModel;
  settingsButton: Ref<HTMLButtonElement>;
  canSleep: boolean;
  onOpenSettings: () => void;
}

export function WindowsHomeView({
  model,
  settingsButton,
  canSleep,
  onOpenSettings,
}: WindowsHomeViewProps) {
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
    isLive,
    isConnecting,
    activeMode,
    formattedIdValue,
    heroInputError,
    heroErrorShake,
    setHeroErrorShake,
    setHeroInputError,
    peerInputRef,
    hostInputRef,
    handleIdInputChange,
    handleHeroSubmit,
  } = model;

  const [loginRevision, setLoginRevision] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const focusLoginAfterSelection = useRef(false);
  const lastSubmittedKey = useRef('');

  const loginKey = deviceKeyFor({
    mode: activeMode,
    peerId,
    host,
    port,
    idServer: model.idServer,
    serverKey: model.serverKey,
  });
  const knownDevice = devices.find(device => device.key === loginKey);
  const deviceName = knownDevice && knownDevice.lastConnectedAt > 0 && typeof knownDevice.hostname === 'string'
    ? knownDevice.hostname.trim()
    : '';
  const hasSavedPassword = Boolean(getSavedPassword(savedPasswords, loginKey));

  const ac = useConnectAutocomplete({
    devices,
    activeMode,
    peerId,
    host,
    disabled: isConnecting || isLive,
    includeDirect: true,
    allowEmptyQuery: true,
    excludeExactId: false,
    sortRecent: true,
  });

  useLayoutEffect(() => {
    if (focusLoginAfterSelection.current) {
      focusLoginAfterSelection.current = false;
      formRef.current?.querySelector<HTMLElement>('[data-login-entry]')?.focus();
    }
  }, [loginRevision]);

  useEffect(() => {
    if (phase === 'error' && lastSubmittedKey.current === loginKey &&
        (connectionError?.code === 'PASSWORD_INVALID' || connectionError?.code === 'PASSWORD_REQUIRED')) {
      const input = formRef.current?.querySelector<HTMLInputElement>('input[name=devicePassword]');
      input?.focus();
      input?.select();
    }
  }, [phase, connectionError, loginKey]);

  const chooseSuggestion = (device: SavedDevice) => {
    ac.close();
    onSelectDevice(device);
    focusLoginAfterSelection.current = true;
    setLoginRevision(value => value + 1);
    setHeroInputError(false);
  };

  return (
    <DesktopHomeLayout
      settingsButton={settingsButton}
      locale={locale}
      canSleep={canSleep}
      onFocusConnection={() => {
        const input = activeMode === 'id' ? peerInputRef : hostInputRef;
        input.current?.focus();
      }}
      onOpenSettings={onOpenSettings}
    >
      <main className="rd-mobile-scroll rd-mobile-home-body">
        <section className="rd-hero-container">
          <div className="rd-connection-heading flex items-center justify-between gap-2 mb-2.5">
            <div className="flex items-center gap-1.5 min-w-0">
              <h1 className="text-[18px] font-medium text-[var(--ink)] m-0">
                {deviceName || t(locale, 'remoteLoginTitle')}
              </h1>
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

          <div className="rd-desktop-login-avatar" aria-hidden="true">
            <UserRound size={34} strokeWidth={1.6} />
          </div>

          <form
            ref={formRef}
            onFocus={e => {
              if (e.target.matches('[role="combobox"]')) return;
              // Keep the list stable between pointer down and submission on the arrow.
              if (e.target.matches('button[type="submit"]')) return;
              if (!e.target.closest('[role="listbox"]')) {
                ac.close();
              }
            }}
            onSubmit={(e) => {
              if (isConnecting) {
                e.preventDefault();
                return;
              }
              if (ac.showAutocomplete && ac.activeIndex >= 0 && ac.matches[ac.activeIndex] &&
                  document.activeElement === (activeMode === 'id' ? peerInputRef.current : hostInputRef.current)) {
                e.preventDefault();
                chooseSuggestion(ac.matches[ac.activeIndex]);
                return;
              }
              ac.setOpen(false);
              lastSubmittedKey.current = loginKey;
              const fields = new FormData(e.currentTarget);
              const password = fields.get('devicePassword');
              handleHeroSubmit(e, {
                password: typeof password === 'string' && password.length > 0 ? password : undefined,
                remember: fields.has('rememberPassword'),
              });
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
                    <label htmlFor="rustdesk-peer-id" className="sr-only">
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
                        ac.setActiveIndex(-1);
                        ac.setOpen(true);
                        peerInputRef.current?.focus();
                      }}
                    >
                      <X size={20} />
                    </button>
                  )}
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
                      {...ac.comboboxProps}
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
                        ac.setOpen(true);
                      }}
                      onChange={(e) => {
                        setHeroInputError(false);
                        ac.setOpen(true);
                        ac.setActiveIndex(-1);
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
                              {idText}{device.idServer ? ` · ${device.idServer}` : ''}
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

              <DesktopLoginFields
                key={loginKey}
                locale={locale}
                hasSavedPassword={hasSavedPassword}
                isConnecting={isConnecting}
                onCancel={onDisconnect}
              />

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
            </div>
          </form>

          {!isLive && !isConnecting && (phase === 'error' || sessionWarning) && (
            <WindowsLoginError
              autoReconnect={model.autoReconnect}
              onCancelAutoReconnect={model.onCancelAutoReconnect}
              locale={locale}
              message={typeof sessionWarning === 'string' ? t(locale, sessionWarning) : detail}
              error={connectionError ?? (typeof sessionWarning === 'object' ? sessionWarning ?? undefined : undefined)}
              onRetryPassword={
                connectionError?.code !== 'GATEWAY_TOKEN_INVALID'
                  ? undefined
                  : () => formRef.current?.requestSubmit()
              }
            />
          )}
        </section>
      </main>
    </DesktopHomeLayout>
  );
}
