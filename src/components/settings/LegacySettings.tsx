import { useContext, useState } from 'react';
import { formatConnectionError } from '../../lib/errors';
import { staySignedInLabel, supportsPersistentSession } from '../../lib/gatewayAuth';
import { t } from '../../lib/i18n';
import { prepareLegacyDiscard } from '../../lib/legacyStorage';
import { NoticeBar } from '../NoticeBar';
import { ConfirmDialog } from '../RestartAction';
import { vaultErrorText } from '../VaultModal';
import { MobileSettingsContext } from './MobileSettingsContext';
import type { SettingsViewProps } from './types';

type Props = Pick<SettingsViewProps,
  'locale' | 'initialAction' | 'migration' | 'vaultStatus' | 'section' | 'onOpenVaultModal' | 'authRequired' | 'gatewayAuthenticated'> & {
    persistentSessionDays?: number;
    busy: boolean;
    setBusy: (value: boolean) => void;
  };

export function LegacySettings({
  locale, initialAction, migration, vaultStatus, section, onOpenVaultModal, authRequired, gatewayAuthenticated, persistentSessionDays, busy, setBusy,
}: Props) {
  const [error, setError] = useState('');
  const mobileSettings = useContext(MobileSettingsContext);
  const [rememberSession, setRememberSession] = useState(false);
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  if (!migration || vaultStatus === 'locked') return null;
  if (section !== 'network' && section !== 'general') return null;
  const gateway = section === 'network';
  if (migration.unavailable) {
    return migration.showStorageNotice ? (
      <NoticeBar locale={locale} id="storage-unavailable" alert message={t(locale, 'storageUnavailable')}
        onDismiss={migration.dismissStorageNotice}>
        {t(locale, 'legacyUnavailable')}
      </NoticeBar>
    ) : null;
  }
  const hasSource = gateway ? migration.hasGatewayToken : migration.hasData;
  const cleanup = migration.cleanupWarning === section;
  if (!hasSource && !cleanup) return null;
  const canImport = !gateway || (authRequired && !gatewayAuthenticated);
  const canRemember = gateway && canImport && supportsPersistentSession(persistentSessionDays);

  async function handleImport() {
    if (!migration || busy) return;
    setError('');
    if (!gateway && vaultStatus === 'unconfigured') {
      onOpenVaultModal('migrate');
      return;
    }
    setBusy(true);
    try {
      if (gateway) {
        const result = await migration.login(canRemember && rememberSession);
        if (!result.ok) {
          setError(result.error ? formatConnectionError(locale, result.error).message : t(locale, 'legacyReadError'));
        }
      } else {
        await migration.migrateData();
      }
    } catch (err) {
      setError(vaultErrorText(locale, err));
    } finally {
      setBusy(false);
    }
  }

  const action = gateway ? 'legacyLogin' : vaultStatus === 'unconfigured' ? 'legacySetup' : 'legacyImport';
  const discardLabel = t(locale, gateway ? 'legacyDiscardToken' : 'legacyDiscardData');
  const discardHint = gateway ? 'legacyDiscardTokenHint' : 'legacyDiscardDataHint';
  const options = hasSource && (
    <aside className="rd-legacy-settings" data-testid="settings-legacy"
      aria-label={t(locale, gateway ? 'legacyToken' : 'legacyImportTitle')}>
      <div>
        {(!cleanup || gateway) && <p className="m-0">{t(locale, !gateway ? 'legacyHint' : canImport ? 'legacyTokenHint' : 'legacyTokenPending')}</p>}
        {!gateway && !cleanup && (
          <p className="rd-settings-description text-[var(--ink-soft)] m-0">{t(locale, 'legacyImportDetails')}</p>
        )}
        {canRemember && (
          <label className="rd-check-row !py-0.5 text-xs">
            <input type="checkbox" data-testid="legacy-gateway-remember" checked={rememberSession}
              disabled={busy} onChange={event => setRememberSession(event.target.checked)} />
            <span>{staySignedInLabel(locale, persistentSessionDays)}</span>
          </label>
        )}
        {error && <div role="alert" className="text-sm text-[var(--bad)]">{error}</div>}
      </div>
      <div className="flex flex-wrap items-center">
        {canImport && (
          <button type="button" className="rd-text-action" data-testid="legacy-import"
            onClick={handleImport} disabled={busy}>
            {t(locale, busy ? (gateway ? 'gatewaySessionLoggingIn' : 'vaultEncrypting') : action)}
          </button>
        )}
        <button type="button" className="rd-text-action secondary" data-testid="legacy-discard"
          disabled={busy} onClick={() => {
            setError('');
            try {
              const remove = prepareLegacyDiscard(section);
              setDiscard(() => remove);
            } catch (err) {
              setError(vaultErrorText(locale, err));
              migration.refresh(section);
            }
          }}>{discardLabel}</button>
      </div>
      {discard && (
        <ConfirmDialog
          open
          locale={locale}
          title={discardLabel}
          description={t(locale, mobileSettings ? `${discardHint}Short` : discardHint)}
          confirmLabel={discardLabel}
          onClose={() => setDiscard(null)}
          onConfirm={() => {
            try {
              discard();
            } catch (err) {
              setError(vaultErrorText(locale, err));
            } finally {
              migration.refresh(section);
            }
          }}
        />
      )}
    </aside>
  );
  if (!cleanup) return options;
  return (
    <NoticeBar initiallyExpanded={initialAction === 'cleanup'} locale={locale} id="cleanup-warning" alert message={t(locale, 'legacyCleanupPending')}
      action={t(locale, hasSource ? 'noticeOptions' : 'noticeHelp')} onDismiss={migration.dismissCleanupWarning}>
      {t(locale, 'legacyCleanupWarning')}
      {options}
    </NoticeBar>
  );
}
