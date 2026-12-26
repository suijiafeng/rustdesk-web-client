import { parseWebRtcMode, webRtcModeLabels, type WebRtcMode } from '../../lib/webRtcMode';
import { AdaptiveSelect } from '../AdaptiveSelect';
import { useId, type Ref } from 'react';
import { ChevronRight } from 'lucide-react';
import { parseDirectWssEndpoints } from '../../lib/directWss/endpoints';
import { t, type Locale } from '../../lib/i18n';
import type { GatewayHealth } from '../../hooks/useGatewayHealth';
import { SettingsGroup } from './SettingsDisclosure';
import { SettingsHelp } from './SettingsHelp';

const gatewayStatusLabels = {
  checking: 'gatewayWebRtcChecking',
  disabled: 'gatewayWebRtcDisabled',
  failed: 'gatewayWebRtcFailed',
} as const;

function NetworkRow({ label, value, invalid, testId, onOpen, statusId, ref }: {
  label: string;
  value: string;
  invalid?: boolean;
  testId?: string;
  onOpen?: () => void;
  statusId?: string;
  ref?: Ref<HTMLButtonElement>;
}) {
  const content = (
    <>
      <span>{label}</span>
      <span
        className="rd-setting-value"
        data-invalid={invalid || undefined}
        data-testid={statusId}
        role={statusId ? 'status' : undefined}
        title={value}
      >
        {value}
      </span>
    </>
  );
  if (!onOpen) return <div className="rd-network-action-row">{content}</div>;
  return (
    <button ref={ref} type="button" className="rd-network-action-row" data-testid={testId} aria-haspopup="dialog" onClick={onOpen}>
      {content}
      <ChevronRight size={16} className="text-[var(--ink-soft)] shrink-0" aria-hidden="true" />
    </button>
  );
}

export function NetworkSettings({
  locale,
  idServer,
  hasServerSettings,
  forceRelay = false,
  directIpEnabled,
  webRtcMode,
  directWssUrl = '',
  gatewayHealth,
  authRequired,
  gatewayAuthenticated,
  gatewayButton,
  onOpenGatewayDialog,
  onOpenServerDialog,
  onToggleDirectIp,
  onChangeWebRtcMode,
}: {
  locale: Locale;
  idServer: string;
  hasServerSettings: boolean;
  forceRelay?: boolean;
  directIpEnabled: boolean;
  webRtcMode: WebRtcMode;
  directWssUrl?: string;
  gatewayHealth: GatewayHealth;
  authRequired: boolean;
  gatewayAuthenticated: boolean;
  gatewayButton: Ref<HTMLButtonElement>;
  onOpenGatewayDialog: (action: 'login' | 'logout') => void;
  onOpenServerDialog: () => void;
  onToggleDirectIp: () => void;
  onChangeWebRtcMode: (mode: WebRtcMode) => void;
}) {
  const id = useId();
  const directIpLabel = t(locale, 'enableDirectIpLabel');
  const webRtcLabel = t(locale, 'webRtcModeLabel');
  const invalidWss = Boolean(directWssUrl && !parseDirectWssEndpoints(directWssUrl));
  const serverStatus = invalidWss ? t(locale, 'directWssInvalidLabel')
    : idServer.trim() || t(locale, hasServerSettings ? 'settingsConfigured' : 'settingsUnset');
  const checking = gatewayHealth.status === 'checking';
  const accessStatus = t(locale, checking ? 'gatewayAccessChecking'
    : gatewayHealth.authUnknown || (!authRequired && gatewayHealth.status === 'failed') ? 'gatewayAccessUnknown'
    : !authRequired ? 'gatewayAccessOpen'
    : gatewayAuthenticated ? 'gatewayAccessSignedIn' : 'gatewayAccessSignedOut');

  return (
    <div className="rd-network-settings flex flex-col">
      <SettingsGroup title={t(locale, 'networkServerSectionTitle')}>
        <NetworkRow
          label={t(locale, 'serverSettingsTitle')}
          value={serverStatus}
          invalid={invalidWss}
          testId="open-id-server-dialog"
          onOpen={onOpenServerDialog}
        />
        <NetworkRow
          label={t(locale, 'gatewayAccess')}
          value={accessStatus}
          ref={gatewayButton}
          statusId="gateway-session-status"
          testId={gatewayAuthenticated ? 'settings-gateway-logout' : 'settings-gateway-token-edit'}
          onOpen={authRequired && !checking && (!gatewayHealth.authUnknown || gatewayAuthenticated)
            ? () => onOpenGatewayDialog(gatewayAuthenticated ? 'logout' : 'login')
            : undefined}
        />
      </SettingsGroup>

      <SettingsGroup title={t(locale, 'networkOptionsSectionTitle')}>
        <div className="settings-option-row">
          <div className="rd-settings-help-label">
            <label className="flex items-center gap-2" htmlFor={`${id}-direct-ip`}>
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
        {(gatewayHealth.status !== 'enabled' || gatewayHealth.authUnknown) && (
          <div className="settings-option-row">
            <span role="status" className="rd-settings-description" data-testid="gateway-webrtc-status">
              {t(locale, gatewayHealth.status === 'enabled' ? 'gatewayAuthCheckFailed' : gatewayStatusLabels[gatewayHealth.status])}
            </span>
            <button type="button" className="rd-text-action" disabled={gatewayHealth.status === 'checking'}
              onClick={gatewayHealth.refresh} data-testid="gateway-health-recheck">
              {t(locale, 'recheckGateway')}
            </button>
          </div>
        )}
      </SettingsGroup>
    </div>
  );
}
