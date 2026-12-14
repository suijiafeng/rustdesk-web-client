import React, { useId, useState } from 'react';
import { ChevronRight, Globe, KeyRound, Network, Server } from 'lucide-react';
import { parseDirectWssEndpoints } from '../../lib/directWss/endpoints';
import { t, type Locale } from '../../lib/i18n';
import type { GatewayHealth } from '../../hooks/useGatewayHealth';
import { SettingsHelp } from './SettingsHelp';

const gatewayStatusLabels = {
  checking: 'gatewayWebRtcChecking',
  disabled: 'gatewayWebRtcDisabled',
  failed: 'gatewayWebRtcFailed',
} as const;

export function NetworkSettings({
  locale,
  idServer,
  relayServer = '',
  serverKey = '',
  forceRelay = false,
  directIpEnabled,
  webRtcOptIn,
  directWssUrl = '',
  gatewayHealth,
  gatewayToken,
  gatewayTokenReadFailed,
  onSaveGatewayToken,
  onOpenServerDialog,
  onToggleDirectIp,
  onChangeWebRtcOptIn,
}: {
  locale: Locale;
  idServer: string;
  relayServer?: string;
  serverKey?: string;
  forceRelay?: boolean;
  directIpEnabled: boolean;
  webRtcOptIn: boolean;
  directWssUrl?: string;
  gatewayHealth: GatewayHealth;
  gatewayToken: string;
  gatewayTokenReadFailed: boolean;
  onSaveGatewayToken: (value: string) => Promise<boolean>;
  onOpenServerDialog: () => void;
  onToggleDirectIp: () => void;
  onChangeWebRtcOptIn: (checked: boolean) => void;
}) {
  const id = useId();
  const [editingToken, setEditingToken] = useState(false);
  const [tokenDraft, setTokenDraft] = useState('');
  const [savingToken, setSavingToken] = useState(false);
  const [tokenSaveFailed, setTokenSaveFailed] = useState(false);
  const tokenLabel = t(locale, 'gatewayToken');
  const directIpLabel = t(locale, 'enableDirectIpLabel');
  const webRtcLabel = t(locale, 'enableWebRtcLabel');
  const trimmedIdServer = idServer.trim();
  const invalidWss = Boolean(directWssUrl && !parseDirectWssEndpoints(directWssUrl));
  const serverTags: string[] = [];
  if (relayServer.trim()) serverTags.push(t(locale, 'serverSummaryRelay'));
  if (serverKey.trim()) serverTags.push(t(locale, 'serverSummaryKey'));
  if (directWssUrl && !invalidWss) serverTags.push('WSS');
  if (forceRelay) serverTags.push(t(locale, 'serverSummaryForceRelay'));

  async function saveToken(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingToken) return;
    setSavingToken(true);
    try {
      const saved = await onSaveGatewayToken(tokenDraft);
      setTokenSaveFailed(!saved);
      if (saved) setEditingToken(false);
    } finally {
      setSavingToken(false);
    }
  }

  const gatewayTokenSettings = (
    <>
      <div className="settings-option-row">
        <div className="flex items-center gap-2.5 min-w-0 grow">
          <KeyRound size={17} className="text-[var(--accent)] shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <div className="rd-settings-help-label text-[15px] text-[var(--ink)]">
              {tokenLabel}
              {editingToken && (
                <SettingsHelp
                  locale={locale}
                  label={tokenLabel}
                  description={t(locale, 'gatewayTokenClearHint')}
                  descriptionId={`${id}-token-hint`}
                />
              )}
            </div>
            <div
              className={`rd-settings-description mt-0.5 ${
                gatewayTokenReadFailed
                  ? 'text-[var(--bad)]'
                  : gatewayToken
                    ? 'text-[var(--ok)]'
                    : 'text-[var(--ink-soft)]'
              }`}
            >
              {t(
                locale,
                gatewayTokenReadFailed
                  ? 'gatewayTokenReadFailed'
                  : gatewayToken
                    ? 'gatewayTokenConfigured'
                    : 'gatewayTokenNotConfigured',
              )}
            </div>
          </div>
        </div>
        {!editingToken && (
          <button
            type="button"
            className="rd-btn shrink-0"
            data-testid="settings-gateway-token-edit"
            onClick={() => {
              setTokenDraft(gatewayToken);
              setTokenSaveFailed(false);
              setEditingToken(true);
            }}
          >
            {t(locale, gatewayToken ? 'gatewayTokenChange' : 'gatewayTokenSet')}
          </button>
        )}
      </div>

      {editingToken && (
        <form className="flex flex-col gap-2 pt-2 pb-1" onSubmit={saveToken}>
          <input
            type="password"
            className="rd-input"
            data-testid="settings-gateway-token"
            value={tokenDraft}
            disabled={savingToken}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            aria-label={tokenLabel}
            aria-describedby={`${id}-token-hint`}
            placeholder={t(locale, 'gatewayTokenPlaceholder')}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setEditingToken(false);
              }
            }}
            onChange={(event) => setTokenDraft(event.target.value)}
          />
          {tokenSaveFailed && (
            <p role="alert" className="rd-settings-description text-[var(--bad)] m-0">
              {t(locale, 'gatewayTokenSaveFailed')}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="rd-btn"
              disabled={savingToken}
              onClick={() => setEditingToken(false)}
            >
              {t(locale, 'cancel')}
            </button>
            <button
              type="submit"
              className="rd-btn primary"
              data-testid="settings-gateway-token-save"
              disabled={savingToken}
            >
              {t(locale, 'gatewayTokenSave')}
            </button>
          </div>
        </form>
      )}
    </>
  );

  return (
    <div className="flex flex-col gap-3">
      <section className="rd-settings-card">
        <h3 className="rd-settings-card-title">{t(locale, 'networkServerSectionTitle')}</h3>

        <button
          type="button"
          className="rd-network-action-row"
          data-testid="open-id-server-dialog"
          onClick={onOpenServerDialog}
        >
          <Server size={18} className="text-[var(--accent)] shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1 text-left">
            <div className="text-[15px] text-[var(--ink)]">
              {t(locale, 'serverSettingsTitle')}
            </div>
            {trimmedIdServer ? (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-0.5">
                <span className="text-xs text-[var(--ink-soft)] truncate font-mono-tabular max-w-full">
                  {trimmedIdServer}
                </span>
                {serverTags.map((tag) => (
                  <span key={tag} className="rd-tag-chip">
                    {tag}
                  </span>
                ))}
                {invalidWss && <span className="text-xs text-[var(--bad)]">{t(locale, 'directWssInvalidLabel')}</span>}
              </div>
            ) : (
              <div className="rd-settings-description text-[var(--warn)] mt-0.5">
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
            <label className="flex items-center gap-2.5" htmlFor={`${id}-direct-ip`}>
              <Network size={17} className="text-[var(--accent)] shrink-0" aria-hidden="true" />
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
          <div className="rd-settings-help-label">
            <label className="flex items-center gap-2.5" htmlFor={`${id}-webrtc`}>
              <Globe size={17} className="text-[var(--accent)] shrink-0" aria-hidden="true" />
              {webRtcLabel}
            </label>
            <SettingsHelp
              locale={locale}
              label={webRtcLabel}
              description={t(locale, forceRelay ? 'webRtcForcedRelayHint' : 'enableWebRtcHint')}
              descriptionId={`${id}-webrtc-hint`}
              testId="settings-webrtc-help"
            />
          </div>
          <input
            id={`${id}-webrtc`}
            type="checkbox"
            role="switch"
            className="ui-switch"
            checked={!forceRelay && webRtcOptIn}
            disabled={forceRelay}
            data-testid="settings-toggle-webrtc"
            aria-describedby={`${id}-webrtc-hint`}
            onChange={(event) => onChangeWebRtcOptIn(event.target.checked)}
          />
        </div>
        {gatewayHealth.status !== 'enabled' && (
          <div className="settings-option-row">
            <span role="status" className="rd-settings-description" data-testid="gateway-webrtc-status">
              {t(locale, gatewayStatusLabels[gatewayHealth.status])}
            </span>
            <button type="button" className="rd-btn" disabled={gatewayHealth.status === 'checking'}
              onClick={gatewayHealth.refresh} data-testid="gateway-health-recheck">
              {t(locale, 'recheckGateway')}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}


