import type { LegacyMigration } from '../../hooks/useSavedDevices';
import { formatPrimaryId, type ConnectionTarget } from '../../lib/devices';
import { t, type Locale } from '../../lib/i18n';
import { applyPwaUpdate, dismissPwaUpdate, usePwaState } from '../../lib/pwa';
import { NoticeBar } from '../NoticeBar';

interface Props {
  locale: Locale;
  migration?: LegacyMigration;
  releasedTarget?: ConnectionTarget | null;
  onResume: (target: ConnectionTarget) => void;
  onDismissReleased?: () => void;
  onDismissExpired?: () => void;
  onDismissStorageError?: () => void;
  onOpenSettings: (section: 'general' | 'network', intent?: 'login' | 'cleanup') => void;
}

export function HomeNotice({
  locale, migration, releasedTarget, onResume, onDismissReleased, onDismissExpired, onDismissStorageError, onOpenSettings,
}: Props) {
  const { updateAvailable, updateDismissed } = usePwaState();

  if (onDismissExpired) {
    return <NoticeBar locale={locale} id="gateway-expired-notice" actionId="gateway-sign-in"
      message={t(locale, 'gatewaySessionExpired')} action={t(locale, 'gatewaySignInAgain')}
      onAction={() => onOpenSettings('network', 'login')} onDismiss={onDismissExpired} />;
  }
  if (releasedTarget && onDismissReleased) {
    return <NoticeBar locale={locale} id="desktop-released" actionId="resume-desktop"
      message={t(locale, 'desktopReleased').replace('{device}', formatPrimaryId(releasedTarget))}
      description={t(locale, 'desktopIdleReason')} action={t(locale, 'resumeDesktop')} onDismiss={onDismissReleased}
      onAction={() => {
        onDismissReleased();
        onResume(releasedTarget);
      }} />;
  }
  if (onDismissStorageError) {
    return (
      <NoticeBar key="password" locale={locale} id="password-storage-error" alert
        message={t(locale, 'passwordStorageFailed')} onDismiss={onDismissStorageError}>
        {t(locale, 'passwordStorageHelp')}
      </NoticeBar>
    );
  }
  if (migration?.showStorageNotice) {
    return (
      <NoticeBar key="storage" locale={locale} id="storage-unavailable" alert
        message={t(locale, 'storageUnavailable')} onDismiss={migration.dismissStorageNotice}>
        {t(locale, 'legacyUnavailable')}
      </NoticeBar>
    );
  }
  if (migration?.cleanupWarning && !migration.unavailable) {
    const section = migration.cleanupWarning;
    const hasSource = section === 'general' ? migration.hasData : migration.hasGatewayToken;
    if (!hasSource) {
      return (
        <NoticeBar key="cleanup" locale={locale} id="cleanup-warning" alert
          message={t(locale, 'legacyCleanupPending')} onDismiss={migration.dismissCleanupWarning}>
          {t(locale, 'legacyCleanupWarning')}
        </NoticeBar>
      );
    }
    return <NoticeBar locale={locale} id="cleanup-warning" alert
      message={t(locale, 'legacyCleanupPending')} action={t(locale, 'noticeOptions')}
      onDismiss={migration.dismissCleanupWarning} onAction={() => onOpenSettings(section, 'cleanup')} />;
  }
  if (migration && (migration.showDataNotice || migration.showTokenNotice)) {
    const data = migration.showDataNotice;
    const section = data ? 'general' : 'network';
    const dismiss = () => migration.dismissNotice(section);
    return <NoticeBar locale={locale} id="legacy-notice" actionId="review-legacy" dismissId="defer-legacy"
      message={t(locale, data ? 'legacyFound' : 'legacyFoundToken')} action={t(locale, data ? 'legacyReview' : 'legacyReviewToken')}
      onDismiss={dismiss} onAction={() => {
        dismiss();
        onOpenSettings(section);
      }} />;
  }
  if (updateAvailable && !updateDismissed) {
    return <NoticeBar locale={locale} id="pwa-update-toast" actionId="pwa-update-apply"
      message={t(locale, 'pwaUpdateAvailable')} action={t(locale, 'pwaUpdateNow')}
      onAction={applyPwaUpdate} onDismiss={dismissPwaUpdate} />;
  }
  return null;
}
