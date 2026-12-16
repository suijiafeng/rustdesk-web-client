import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { formatConnectionError } from '../../lib/errors';
import { t } from '../../lib/i18n';
import { prepareLegacyDiscard } from '../../lib/legacyStorage';
import { ConfirmDialog } from '../RestartAction';
import { vaultErrorText } from '../VaultModal';
import type { SettingsViewProps } from './types';

type Props = Pick<SettingsViewProps,
  'locale' | 'migration' | 'vaultStatus' | 'section' | 'onOpenVaultModal' | 'authRequired' | 'gatewayAuthenticated'> & {
    busy: boolean;
    setBusy: (value: boolean) => void;
  };

export function LegacySettings({
  locale, migration, vaultStatus, section, onOpenVaultModal, authRequired, gatewayAuthenticated, busy, setBusy,
}: Props) {
  const [error, setError] = useState('');
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  if (!migration || vaultStatus === 'locked') return null;
  if (section !== 'network' && section !== 'general') return null;
  const gateway = section === 'network';
  if (migration.unavailable) {
    return <p className="rd-settings-description" role="status">{t(locale, 'legacyUnavailable')}</p>;
  }
  const hasSource = gateway ? migration.hasGatewayToken : migration.hasData;
  if (!hasSource) {
    return migration.cleanupWarning === section
      ? <p role="alert" className="rd-settings-description">{t(locale, 'legacyCleanupWarning')}</p>
      : null;
  }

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
        const result = await migration.login();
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
  const canImport = !gateway || (authRequired && !gatewayAuthenticated);
  return (
    <section className="rd-settings-card rd-legacy-settings" data-testid="settings-legacy">
      <h3 className="rd-settings-card-title">{t(locale, gateway ? 'legacyToken' : 'legacyImportTitle')}</h3>
      <div className="flex flex-col items-start gap-2">
        <p className="m-0">{t(locale, !gateway ? 'legacyHint' : canImport ? 'legacyTokenHint' : 'legacyTokenPending')}</p>
        {!gateway && <p className="rd-settings-description text-[var(--ink-soft)] m-0">{t(locale, 'legacyImportDetails')}</p>}
        {!gateway && migration.hasGatewayToken && (
          <p className="rd-settings-description text-[var(--ink-soft)] m-0">{t(locale, 'legacyTokenLocation')}</p>
        )}
        {migration.cleanupWarning === section && <p role="alert">{t(locale, 'legacyCleanupWarning')}</p>}
        {error && <div role="alert" className="text-sm text-[var(--bad)]">{error}</div>}
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {canImport && (
            <button type="button" className="rd-text-action" data-testid="legacy-import"
              onClick={handleImport} disabled={busy}>
              {t(locale, busy ? (gateway ? 'gatewaySessionLoggingIn' : 'vaultEncrypting') : action)}
              {!busy && <ChevronRight size={16} aria-hidden="true" />}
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
      </div>
      {discard && (
        <ConfirmDialog
          open
          locale={locale}
          title={discardLabel}
          description={t(locale, gateway ? 'legacyDiscardTokenHint' : 'legacyDiscardDataHint')}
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
    </section>
  );
}
