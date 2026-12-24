import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { FolderOpen, KeyRound, UserRound, X } from 'lucide-react';
import type { ErrorPayload } from '../../../../shared/errors';
import { useConnectAutocomplete } from '../../../hooks/useConnectAutocomplete';
import { passwordKeyFor } from '../../../lib/directWss/profiles';
import { deviceKeyFor, formatPrimaryId, type SavedDevice } from '../../../lib/devices';
import { formatAutoReconnectStatus } from '../../../lib/autoReconnect';
import { formatConnectionError, type FormattedError } from '../../../lib/errors';
import { t, type Locale } from '../../../lib/i18n';
import { hasSavedPassword } from '../../../lib/passwords';
import { DirectPortInput, type ConnectFormModel } from '../../ConnectForm';
import { DeviceIdentifier } from '../../DeviceIdentifier';
import { useHomeStyle } from '../../HomeStyleContext';
import { PlatformIcon } from '../../PeerList';
import { DesktopHomeLayout } from './DesktopHomeLayout';
import { DesktopLoginFields } from './DesktopLoginFields';

function DesktopLoginError({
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
    <div className="rd-err-banner rd-desktop-login-error" data-testid="error-banner" role="alert">
      {bodyText && (
        <p className="rd-desktop-error-message" data-testid="detail">
          {bodyText}
        </p>
      )}
      {autoReconnect && (
        <div className="rd-desktop-error-actions">
          <span className="rd-desktop-error-message" data-testid="auto-reconnect-status">
            {autoReconnect.waitingForNetwork ? t(locale, 'waitingForNetwork') : formatAutoReconnectStatus(locale, autoReconnect)}
          </span>
          <button type="button" className="rd-text-action secondary" onClick={onCancelAutoReconnect}
            data-testid="auto-reconnect-cancel">{t(locale, 'cancel')}</button>
        </div>
      )}
      {showAuthRetry && (
        <div className="rd-desktop-error-actions">
          <button
            type="button"
            className="rd-text-action"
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

export interface DesktopHomeViewProps {
  model: ConnectFormModel;
  settingsButton: Ref<HTMLButtonElement>;
  homeNotice?: ReactNode;
  onLockScreen?: () => void;
  onOpenSettings: () => void;
}

export function DesktopHomeView({
  model,
  settingsButton,
  homeNotice,
  onLockScreen,
  onOpenSettings,
}: DesktopHomeViewProps) {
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
    savedPasswordKeys,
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
    clearError,
    peerInputRef,
    hostInputRef,
    handleHeroSubmit,
  } = model;

  const homeStyle = useHomeStyle();
  const [loginRevision, setLoginRevision] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const fileActions = useRef<Array<HTMLButtonElement | null>>([]);
  const focusLoginAfterSelection = useRef(false);
  const lastSubmittedKey = useRef('');

  const loginTarget = {
    mode: activeMode,
    peerId,
    host,
    port,
    idServer: model.idServer,
    serverKey: model.serverKey,
  };
  const deviceKey = deviceKeyFor(loginTarget);
  const loginKey = passwordKeyFor(loginTarget, model.directWssProfiles);
  const [rememberChoice, setRememberChoice] = useState<{ key: string; checked: boolean }>();
  const changeRemember = (checked: boolean) => {
    const applyChoice = () => setRememberChoice({ key: loginKey, checked });
    if (checked) model.requestRemember?.(applyChoice);
    else applyChoice();
  };
  const knownDevice = devices.find(device => device.key === deviceKey);
  const displayName = knownDevice?.alias || knownDevice?.hostname;
  const deviceName = knownDevice && knownDevice.lastConnectedAt > 0 && typeof displayName === 'string'
    ? displayName.trim()
    : '';
  const hasSaved = hasSavedPassword(savedPasswordKeys, loginKey);

  const ac = useConnectAutocomplete({
    devices,
    currentServer: model,
    handleIdInputChange: model.handleIdInputChange,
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

  // The keyboard can resize the pane after validation or a failed login.
  useLayoutEffect(() => {
    const pane = formRef.current?.closest<HTMLElement>('.rd-mobile-home-body');
    const feedback = pane?.querySelector<HTMLElement>('.rd-hero-err-text, .rd-desktop-login-error');
    if (!pane || !feedback || ac.showAutocomplete) return;
    const reveal = () => {
      const bounds = pane.getBoundingClientRect();
      const overflow = feedback.getBoundingClientRect().bottom - bounds.bottom;
      if (overflow <= 0) return;
      const focused = document.activeElement;
      const room = focused && formRef.current?.contains(focused)
        ? Math.max(0, focused.getBoundingClientRect().top - bounds.top - 4)
        : Infinity;
      pane.scrollTop += Math.min(Math.ceil(overflow) + 4, room);
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(pane);
    observer.observe(feedback);
    return () => observer.disconnect();
  }, [heroInputError, model.inlinePasswordError, phase, connectionError, sessionWarning, ac.showAutocomplete]);

  const chooseSuggestion = (device: SavedDevice) => {
    ac.close();
    onSelectDevice(device);
    focusLoginAfterSelection.current = true;
    setLoginRevision(value => value + 1);
    clearError();
  };

  const targetInput = activeMode === 'id' ? peerInputRef : hostInputRef;
  const fileActionKeys = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!ac.activeSuggestion || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const { key, shiftKey, target } = event;
    const row = ac.activeIndex;
    if (target === targetInput.current && !shiftKey && (key === 'ArrowRight' || key === 'Tab')) {
      event.preventDefault();
      fileActions.current[row]?.focus();
    } else if (target === fileActions.current[row]) {
      if (key === 'ArrowLeft' || key === 'Escape' || (key === 'Tab' && shiftKey)) {
        event.preventDefault();
        targetInput.current?.focus();
        if (key === 'Escape') ac.close();
      } else if (key === 'ArrowUp' || key === 'ArrowDown') {
        event.preventDefault();
        const count = ac.matches.length;
        fileActions.current[(row + (key === 'ArrowUp' ? -1 : 1) + count) % count]?.focus();
      }
    }
  };

  return (
    <DesktopHomeLayout
      settingsButton={settingsButton}
      locale={locale}
      onLockScreen={onLockScreen}
      onOpenSettings={onOpenSettings}
    >
      <main className="rd-mobile-scroll rd-mobile-home-body">
        <section className="rd-hero-container">
          <div className="rd-connection-heading flex items-center justify-between">
            <h1 className="m-0 max-w-full truncate" title={deviceName || undefined}>
              {deviceName || (homeStyle === 'macos' ? 'RustDesk' : t(locale, 'remoteLoginTitle'))}
            </h1>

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

          <div className="rd-desktop-login-avatar" aria-hidden="true">
            <UserRound size={34} strokeWidth={1.6} />
          </div>

          <form
            ref={formRef}
            onFocus={ac.onFormFocus}
            onKeyDownCapture={ac.onFormKeyDown}
            onSubmit={(e) => {
              if (isConnecting) {
                e.preventDefault();
                return;
              }
              const suggestion = ac.activeSuggestion ?? ac.exactNameMatch;
              if (suggestion) {
                e.preventDefault();
                chooseSuggestion(suggestion);
                return;
              }
              ac.close();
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
              onBlur={ac.onContainerBlur}
              onKeyDown={fileActionKeys}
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
                      disabled={isConnecting}
                      id="rustdesk-peer-id"
                      type="text"
                      inputMode="text"
                      autoCapitalize="none"
                      autoCorrect="off"
                      data-testid="peer-id"
                      {...ac.comboboxProps}
                      aria-haspopup="grid"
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
                      disabled={isConnecting}
                      type="text"
                      {...ac.comboboxProps}
                      aria-haspopup="grid"
                      aria-label={t(locale, 'directTargetPlaceholder')}
                      data-testid="host"
                      aria-invalid={heroInputError && !model.portError || undefined}
                      aria-describedby={heroInputError && !model.portError ? 'rustdesk-hero-error' : undefined}
                      className="rd-hero-input direct host-field font-mono-tabular"
                      value={host}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={t(locale, 'directTargetPlaceholder')}
                      onPaste={event => {
                        model.handleHostPaste(event);
                        if (event.defaultPrevented) ac.close();
                      }}
                      onBlur={model.normalizeHost}
                      onFocus={(e) => {
                        e.currentTarget.select();
                        ac.setOpen(true);
                      }}
                      onChange={(e) => {
                        ac.setOpen(true);
                        ac.setActiveIndex(-1);
                        onChangeField('host', e.target.value);
                      }}
                    />
                    <span className="text-[var(--ink-soft)] font-mono-tabular shrink-0">:</span>
                    <DirectPortInput model={model} />
                  </div>
                </div>
              )}

              {ac.showAutocomplete && (
                <ul
                  className="rd-autocomplete"
                  role="grid"
                  id="rd-peer-suggestions"
                  aria-label={t(locale, 'recentSessions')}
                  data-testid="peer-autocomplete"
                >
                  {ac.matches.map((device, index) => {
                    const label = device.alias || device.hostname || formatPrimaryId(device);
                    const hasPw = hasSavedPassword(savedPasswordKeys, model.devicePasswordKey(device));
                    return (
                      <li key={device.key} id={`rd-peer-suggestion-${index}`} role="row"
                        className="flex items-center" aria-selected={index === ac.activeIndex}>
                        <div role="gridcell" className="min-w-0 flex-1" id={`rd-peer-label-${index}`}>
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
                        </div>
                        <div role="gridcell" className="shrink-0">
                          <button
                            type="button"
                            ref={button => { fileActions.current[index] = button; }}
                            tabIndex={-1}
                            className="rd-hero-action-btn"
                            data-testid="suggestion-files"
                            title={t(locale, 'fileTransfer')}
                            aria-label={t(locale, 'fileTransfer')}
                            aria-describedby={`rd-peer-label-${index}`}
                            onFocus={() => ac.setActiveIndex(index)}
                            onMouseDown={event => event.preventDefault()}
                            onClick={() => {
                              // The suggestion disappears when the password prompt opens.
                              targetInput.current?.focus({ preventScroll: true });
                              ac.close();
                              model.handleDeviceFileTransfer(device);
                            }}
                          >
                            <FolderOpen size={17} aria-hidden="true" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              <DesktopLoginFields
                key={loginKey}
                locale={locale}
                hasSavedPassword={hasSaved}
                remember={rememberChoice?.key === loginKey ? rememberChoice.checked : hasSaved}
                onRememberChange={changeRemember}
                invalid={model.inlinePasswordError}
                onEditPassword={() => {
                  if (model.inlinePasswordError) clearError();
                  if (model.autoReconnect) model.onCancelAutoReconnect?.();
                }}
                isConnecting={isConnecting}
                onCancel={onDisconnect}
              />

              {(heroInputError || model.inlinePasswordError) && (
                <p
                  id="rustdesk-hero-error"
                  className="rd-hero-err-text"
                  data-testid="hero-input-error"
                  role="alert"
                >
                  {t(locale, model.heroErrorKey)}
                </p>
              )}
            </div>
          </form>

          {!isLive && !isConnecting && (phase === 'error' || sessionWarning) && (
            <DesktopLoginError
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
        {homeNotice}
      </main>
    </DesktopHomeLayout>
  );
}
