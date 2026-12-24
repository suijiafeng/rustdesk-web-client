import { parseWebRtcMode, webRtcModeLabels, type WebRtcMode } from '../../lib/webRtcMode';
import { AdaptiveSelect } from '../AdaptiveSelect';
import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight, Globe, KeyRound, Network, Server } from 'lucide-react';
import { isValidGatewayToken } from '../../../shared/connectionInput';
import { parseDirectWssEndpoints } from '../../lib/directWss/endpoints';
import { formatConnectionError } from '../../lib/errors';
import { staySignedInLabel, supportsPersistentSession, type GatewayLoginOptions, type GatewayLoginResult } from '../../lib/gatewayAuth';
import { t, type Locale } from '../../lib/i18n';
import type { GatewayHealth } from '../../hooks/useGatewayHealth';
import { SettingsHelp } from './SettingsHelp';

const gatewayStatusLabels = {
  checking: 'gatewayWebRtcChecking',
  disabled: 'gatewayWebRtcDisabled',
  failed: 'gatewayWebRtcFailed',
} as const;

export function useGatewayLoginEditor(
  locale: Locale,
  onAuthenticate: (token: string, options?: GatewayLoginOptions) => Promise<GatewayLoginResult>,
  startEditing = false,
  canPersistSession = true,
) {
  const [draft, setDraft] = useState<{
    value: string;
    remember: boolean;
    status: 'editing' | 'saving' | 'failed';
    error?: string;
    invalidToken?: boolean;
  } | null>(
    startEditing ? { value: '', remember: true, status: 'editing' } : null,
  );
  const input = useRef<HTMLInputElement>(null);
  const returnToTrigger = useRef(false);
  const pending = useRef<AbortController | null>(null);

  function cancelRequest() {
    pending.current?.abort();
    pending.current = null;
  }
  useLayoutEffect(() => cancelRequest, []);

  function edit(next = '') {
    setDraft(previous => ({
      value: next,
      remember: previous ? previous.remember : true,
      status: 'editing',
    }));
  }

  function setRemember(remember: boolean) {
    setDraft(previous => (previous ? { ...previous, remember } : previous));
  }

  function close(restoreFocus = true) {
    cancelRequest();
    returnToTrigger.current = restoreFocus;
    setDraft(null);
  }

  function triggerRef(button: HTMLButtonElement | null) {
    if (button && returnToTrigger.current) {
      returnToTrigger.current = false;
      button.focus({ preventScroll: true });
    }
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || pending.current) return;
    if (!isValidGatewayToken(draft.value)) {
      setDraft({ ...draft, status: 'failed', invalidToken: true, error: t(locale, 'errGatewayTokenFormat') });
      input.current?.focus();
      return;
    }
    const request = new AbortController();
    pending.current = request;
    setDraft({ ...draft, status: 'saving', invalidToken: false, error: undefined });
    const result = await onAuthenticate(draft.value, {
      remember: canPersistSession && draft.remember,
      signal: request.signal,
    }).catch(() => ({ ok: false, authenticated: false } as GatewayLoginResult));
    if (request !== pending.current) return;
    pending.current = null;
    if (result.ok) return close();
    const formatted = result.error ? formatConnectionError(locale, result.error) : null;
    setDraft({
      ...draft,
      status: 'failed',
      invalidToken: result.error?.code === 'GATEWAY_TOKEN_INVALID',
      error: formatted ? [formatted.title, formatted.message].filter(Boolean).join(' · ') : t(locale, 'gatewaySessionLoginFailed'),
    });
    input.current?.focus();
  }

  return {
    input,
    triggerRef,
    draft,
    edit,
    setRemember,
    close,
    save,
    changed: draft !== null && draft.value.length > 0,
    saving: draft?.status === 'saving',
  };
}

export function NetworkSettings({
  locale,
  idServer,
  relayServer = '',
  serverKey = '',
  forceRelay = false,
  directIpEnabled,
  webRtcMode,
  directWssUrl = '',
  gatewayHealth,
  authRequired,
  gatewayAuthenticated,
  hasSavedToken,
  onLogoutGateway,
  tokenEditor,
  onCancelToken,
  onOpenServerDialog,
  onToggleDirectIp,
  onChangeWebRtcMode,
}: {
  locale: Locale;
  idServer: string;
  relayServer?: string;
  serverKey?: string;
  forceRelay?: boolean;
  directIpEnabled: boolean;
  webRtcMode: WebRtcMode;
  directWssUrl?: string;
  gatewayHealth: GatewayHealth;
  authRequired: boolean;
  gatewayAuthenticated: boolean;
  hasSavedToken: boolean;
  onLogoutGateway: () => Promise<boolean>;
  tokenEditor: ReturnType<typeof useGatewayLoginEditor>;
  onCancelToken: () => void;
  onOpenServerDialog: () => void;
  onToggleDirectIp: () => void;
  onChangeWebRtcMode: (mode: WebRtcMode) => void;
}) {
  const id = useId();
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState(false);
  const { draft, saving } = tokenEditor;
  const tokenLabel = t(locale, 'gatewayToken');
  const directIpLabel = t(locale, 'enableDirectIpLabel');
  const webRtcLabel = t(locale, 'webRtcModeLabel');
  const trimmedIdServer = idServer.trim();
  const invalidWss = Boolean(directWssUrl && !parseDirectWssEndpoints(directWssUrl));
  const serverTags: string[] = [];
  if (relayServer.trim()) serverTags.push(t(locale, 'serverSummaryRelay'));
  if (serverKey.trim()) serverTags.push(t(locale, 'serverSummaryKey'));
  if (directWssUrl && !invalidWss) serverTags.push('WSS');
  if (forceRelay) serverTags.push(t(locale, 'serverSummaryForceRelay'));

  const handleLogout = () => {
    if (loggingOut) return;
    setLoggingOut(true);
    setLogoutError(false);
    void onLogoutGateway().catch(() => false).then(ok => {
      if (!ok) setLogoutError(true);
    }).finally(() => {
      setLoggingOut(false);
    });
  };

  const checking = gatewayHealth.status === 'checking';
  const statusText = t(locale, checking ? 'gatewaySessionChecking'
    : !authRequired ? 'gatewaySessionNotRequired'
    : gatewayAuthenticated ? 'gatewaySessionAuthenticated' : 'gatewaySessionUnauthenticated');

  const gatewayTokenSettings = (
    <>
      <div className="settings-option-row">
        <div className="flex items-center gap-2 min-w-0 grow">
          <KeyRound size={18} className="rd-network-icon" aria-hidden="true" />
          <div className="rd-network-field min-w-0">
            <div className="rd-settings-help-label text-[15px] text-[var(--ink)]">
              {tokenLabel}
              <SettingsHelp
                locale={locale}
                label={tokenLabel}
                description={t(locale, 'gatewaySessionHint')}
                descriptionId={`${id}-token-hint`}
              />
            </div>
            <div
              className={`rd-settings-description text-[var(--ink-soft)]${authRequired && !checking ? ' rd-network-secondary' : ''}`}
              data-testid="gateway-session-status"
            >
              {statusText}
            </div>
            {logoutError && (
              <div role="alert" className="rd-settings-description text-[var(--bad)] mt-0.5">
                {t(locale, 'gatewaySessionLogoutFailed')}
              </div>
            )}
          </div>
        </div>
        {!draft && authRequired && !checking && (
          <div className="flex items-center gap-2 shrink-0">
            {gatewayAuthenticated ? (
              <button
                ref={tokenEditor.triggerRef}
                type="button"
                className="rd-text-action"
                data-testid="settings-gateway-logout"
                disabled={loggingOut}
                onClick={handleLogout}
              >
                {t(locale, 'gatewaySessionLogout')}
              </button>
            ) : (
              <button
                ref={tokenEditor.triggerRef}
                type="button"
                className="rd-text-action"
                data-testid="settings-gateway-token-edit"
                onClick={() => tokenEditor.edit('')}
              >
                {t(locale, hasSavedToken ? 'gatewayEnterToken' : 'gatewaySessionLogin')}
              </button>
            )}
          </div>
        )}
      </div>

      {draft && (
        <form className="flex flex-col gap-2 pt-2 pb-3" onSubmit={tokenEditor.save} aria-busy={saving}>
          <input
            ref={tokenEditor.input}
            type="password"
            className={draft.invalidToken ? 'rd-input has-error' : 'rd-input'}
            data-testid="settings-gateway-token"
            value={draft.value}
            readOnly={saving}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            aria-label={tokenLabel}
            aria-invalid={draft.invalidToken || undefined}
            aria-describedby={draft.status === 'failed' ? `${id}-token-error` : `${id}-token-hint`}
            placeholder={t(locale, 'gatewayTokenPlaceholder')}
            onChange={(event) => tokenEditor.edit(event.target.value)}
          />
          {supportsPersistentSession(gatewayHealth.persistentSessionDays) && (
            <label className="rd-check-row !py-0.5 text-xs">
              <input
                type="checkbox"
                data-testid="settings-gateway-remember"
                checked={draft.remember}
                disabled={saving}
                onChange={(event) => tokenEditor.setRemember(event.target.checked)}
              />
              <span>{staySignedInLabel(locale, gatewayHealth.persistentSessionDays)}</span>
            </label>
          )}
          {draft.status === 'failed' && (
            <p id={`${id}-token-error`} role="alert" className="rd-settings-description text-[var(--bad)] m-0">
              {draft.error ?? t(locale, 'gatewaySessionLoginFailed')}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="rd-text-action secondary"
              data-testid="settings-gateway-token-cancel"
              onClick={onCancelToken}
            >
              {t(locale, 'cancel')}
            </button>
            <button
              type="submit"
              className="rd-btn primary"
              data-testid="settings-gateway-token-save"
              disabled={saving || !draft.value.trim()}
            >
              {t(locale, saving ? 'gatewaySessionLoggingIn' : 'gatewaySessionLogin')}
            </button>
          </div>
        </form>
      )}
    </>
  );

  return (
    <div className="rd-network-settings flex flex-col">
      <section className="rd-settings-card">
        <h3 className="rd-settings-card-title">{t(locale, 'networkServerSectionTitle')}</h3>

        <button
          type="button"
          className="rd-network-action-row"
          data-testid="open-id-server-dialog"
          disabled={saving}
          onClick={onOpenServerDialog}
        >
          <Server size={18} className="rd-network-icon" aria-hidden="true" />
          <div className="rd-network-field min-w-0 flex-1 text-left">
            <div className="text-[15px] text-[var(--ink)]">
              {t(locale, 'serverSettingsTitle')}
            </div>
            {trimmedIdServer ? (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-0.5">
                <span className="rd-network-secondary text-xs text-[var(--ink-soft)] truncate font-mono-tabular max-w-full">
                  {trimmedIdServer}
                </span>
                {serverTags.map((tag) => (
                  <span key={tag} className="rd-network-secondary rd-tag-chip">
                    {tag}
                  </span>
                ))}
                {invalidWss && <span className="text-xs text-[var(--bad)]">{t(locale, 'directWssInvalidLabel')}</span>}
              </div>
            ) : (
              <div className="rd-network-secondary rd-settings-description text-[var(--warn)] mt-0.5">
                {t(locale, 'serverConfigureHint')}
              </div>
            )}
          </div>
          <ChevronRight size={16} className="text-[var(--ink-soft)] shrink-0" aria-hidden="true" />
        </button>

        {gatewayTokenSettings}
      </section>

      <section className="rd-settings-card">
        <h3 className="rd-settings-card-title">{t(locale, 'networkOptionsSectionTitle')}</h3>
        <div className="settings-option-row">
          <div className="rd-settings-help-label">
            <label className="flex items-center gap-2" htmlFor={`${id}-direct-ip`}>
              <Network size={18} className="rd-network-icon" aria-hidden="true" />
              {directIpLabel}
            </label>
            <SettingsHelp
              locale={locale}
              label={directIpLabel}
              description={t(locale, 'enableDirectIpHint')}
              descriptionId={`${id}-direct-ip-hint`}
            />
          </div>
          <input
            id={`${id}-direct-ip`}
            type="checkbox"
            role="switch"
            className="ui-switch"
            checked={directIpEnabled}
            data-testid="settings-toggle-direct-ip"
            aria-describedby={`${id}-direct-ip-hint`}
            onChange={onToggleDirectIp}
          />
        </div>

        <div className="settings-option-row">
          <div className="rd-settings-help-label grow">
            <span className="flex items-center gap-2">
              <Globe size={18} className="rd-network-icon" aria-hidden="true" />
              {webRtcLabel}
            </span>
            <SettingsHelp
              locale={locale}
              label={webRtcLabel}
              description={t(locale, forceRelay ? 'webRtcForcedRelayHint' : 'webRtcModeHint')}
              descriptionId={`${id}-webrtc-hint`}
              testId="settings-webrtc-help"
            />
          </div>
          <AdaptiveSelect
            label={webRtcLabel}
            descriptionId={`${id}-webrtc-hint`}
            testId="settings-webrtc-mode"
            value={forceRelay ? 'off' : webRtcMode}
            disabled={forceRelay}
            options={Object.entries(webRtcModeLabels).map(([value, key]) => ({ value, label: t(locale, key) }))}
            onChange={value => onChangeWebRtcMode(parseWebRtcMode(value))}
          />
        </div>
        {gatewayHealth.status !== 'enabled' && (
          <div className="settings-option-row">
            <span role="status" className="rd-settings-description" data-testid="gateway-webrtc-status">
              {t(locale, gatewayStatusLabels[gatewayHealth.status])}
            </span>
            <button type="button" className="rd-text-action" disabled={gatewayHealth.status === 'checking'}
              onClick={gatewayHealth.refresh} data-testid="gateway-health-recheck">
              {t(locale, 'recheckGateway')}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
