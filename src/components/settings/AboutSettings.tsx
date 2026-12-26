import { recordIssue } from '../../lib/errorLog';
import { useEffect, useState } from 'react';
import { Download, ExternalLink, RefreshCw } from 'lucide-react';
import { probeCodecs } from '../../lib/decoder';
import { t, type Locale } from '../../lib/i18n';
import type { CodecSupport } from '../../lib/protocol';
import type { UpdateCheckResult } from '../../lib/clientUpdates';
import { applyPwaUpdate, canApplyRelease, checkPwaUpdate, dismissPwaUpdate, promptPwaInstall, usePwaState } from '../../lib/pwa';
import { LogSettings } from './LogSettings';
import { SettingsDisclosure, SettingsGroup } from './SettingsDisclosure';
import { SettingsHelp } from './SettingsHelp';

// Called by SettingsView to retain probing when settings opens, shared by Display and About tabs.
export function useProbedCodecSupport(): CodecSupport | null {
  const [codecSupport, setCodecSupport] = useState<CodecSupport | null>(null);

  useEffect(() => {
    let active = true;
    probeCodecs()
      .then((res) => {
        if (active) setCodecSupport(res);
      })
      .catch(error => {
        void recordIssue('logSession', error, 'warning');
        if (active) {
          setCodecSupport({ vp8: false, vp9: false, h264: false, h265: false, av1: false, reported: false });
        }
      });
    return () => {
      active = false;
    };
  }, []);

  return codecSupport;
}

function listSupportedCodecs(support: CodecSupport | null): string[] | null {
  if (!support) return null;
  const list: string[] = [];
  if (support.h264) list.push('H.264');
  if (support.h265) list.push('H.265');
  if (support.vp8) list.push('VP8');
  if (support.vp9) list.push('VP9');
  if (support.av1) list.push('AV1');
  return list;
}

export function AboutSettings({
  locale,
  codecSupport,
  canApplyUpdate,
}: {
  locale: Locale;
  codecSupport: CodecSupport | null;
  canApplyUpdate: boolean;
}) {
  const pwa = usePwaState();
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<UpdateCheckResult | null>(null);
  const checkFeedback = checking ? null
    : checkResult === 'failed' ? 'pwaCheckFailed'
    : checkResult === 'unconfirmed' ? 'pwaCheckUnconfirmed'
    : checkResult === 'latest' && !pwa.update ? 'pwaCheckLatest'
    : checkResult === 'available' && pwa.update?.version === __APP_VERSION__ ? 'pwaCheckNewBuild'
    : null;
  const applying = pwa.updateStatus === 'applying';
  const failed = pwa.updateStatus === 'failed';
  const detectedCodecs = listSupportedCodecs(codecSupport);
  const buildTime = new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(__APP_BUILD_TIME__));
  const secureContext = typeof window !== 'undefined' && window.isSecureContext;
  const audioSupported =
    typeof AudioDecoder !== 'undefined' &&
    typeof AudioContext !== 'undefined' &&
    typeof AudioWorkletNode !== 'undefined';
  const webRtcSupported = typeof RTCPeerConnection !== 'undefined';

  const buildTimeRow = (
    <div className="rd-info-row">
      <span className="shrink-0 text-[var(--ink-soft)]">{t(locale, 'aboutBuildTime')}</span>
      <time
        className="text-right tabular-nums text-[var(--ink)]"
        dateTime={__APP_BUILD_TIME__}
        data-testid="about-app-build-time"
      >
        {buildTime}
      </time>
    </div>
  );

  const handleInstallClick = () => {
    void promptPwaInstall();
  };

  return (
    <div className="flex flex-col">
      <SettingsGroup title={t(locale, 'settingsApp')} testId="about-rustdesk-card">
        <div className="rd-info-row">
          <span className="shrink-0 text-[var(--ink-soft)]">{t(locale, 'aboutVersion')}</span>
          <div className="rd-about-update flex min-w-0 flex-1 flex-wrap items-center justify-end gap-x-2 gap-y-1">
            <span className="font-mono-tabular break-all text-[var(--ink)]" role="status" data-testid="about-app-version">
              {__APP_VERSION__}
            </span>
            {pwa.update && !canApplyUpdate && canApplyRelease(pwa.update) && (
              <span role="status">{t(locale, 'pwaUpdateAfterSession')}</span>
            )}
            {pwa.update && !canApplyRelease(pwa.update) && (
              <span role="status">{t(locale, pwa.update.readiness === 'deferred' ? 'pwaUpdateDeferred' : pwa.update.readiness === 'download-failed'
                ? 'pwaUpdateDownloadFailed' : 'pwaUpdatePreparing')} ({pwa.update.version})</span>
            )}
            <button type="button" className="rd-text-action" data-testid="about-pwa-check-btn" disabled={checking || applying}
              onClick={async () => {
                setChecking(true);
                setCheckResult(null);
                try { setCheckResult(await checkPwaUpdate()); }
                catch { setCheckResult('failed'); }
                finally { setChecking(false); }
              }}>
              {t(locale, checking ? 'pwaCheckingUpdate' : pwa.update?.readiness === 'download-failed' || pwa.update?.readiness === 'deferred' ? 'pwaUpdateRetry' : 'pwaCheckUpdate')}
            </button>
            {checkFeedback && (
              <span role="status" data-testid="about-pwa-check-result"
                className={checkResult === 'failed' ? 'text-[var(--bad)]' : 'text-[var(--ink-soft)]'}>
                {t(locale, checkFeedback)}
              </span>
            )}
            {pwa.update && canApplyUpdate && failed && (
              <span role="alert" className="text-[var(--bad)]">{t(locale, 'pwaUpdateFailed')}</span>
            )}
            {pwa.update && canApplyUpdate && canApplyRelease(pwa.update) && (
              <button
                type="button"
                className="rd-text-action"
                data-testid="about-pwa-update-btn"
                disabled={applying}
                onClick={applyPwaUpdate}
              >
                <RefreshCw size={16} aria-hidden="true" />
                <span>{t(locale, applying ? 'pwaUpdating' : failed ? 'pwaUpdateRetry' : 'pwaUpdateNow')} ({pwa.update.version})</span>
              </button>
            )}
            {pwa.update && canApplyUpdate && !pwa.update.dismissed && (
              <button type="button" className="rd-text-action secondary" data-testid="about-pwa-later-btn"
                disabled={applying} onClick={dismissPwaUpdate}>
                {t(locale, 'pwaUpdateLater')}
              </button>
            )}
          </div>
        </div>

        {buildTimeRow}
        {(pwa.isStandalone || pwa.canInstall || pwa.isIosInstallable) && (
          <div className="rd-info-row">
            <span className="text-[var(--ink-soft)]">{t(locale, 'pwaAppLabel')}</span>
            {pwa.isStandalone && (
              <span className="rd-env-status ok" data-testid="about-pwa-status">
                <span className="rd-env-dot" aria-hidden="true" />
                {t(locale, 'pwaInstalled')}
              </span>
            )}
            {!pwa.isStandalone && pwa.canInstall && (
              <button
                type="button"
                className="rd-text-action"
                data-testid="pwa-install-btn"
                onClick={handleInstallClick}
              >
                <Download size={16} aria-hidden="true" />
                <span>{t(locale, 'pwaInstallAction')}</span>
              </button>
            )}
            {!pwa.isStandalone && !pwa.canInstall && pwa.isIosInstallable && (
              <div className="rd-settings-help-label">
                {t(locale, 'pwaInstallAction')}
                <SettingsHelp
                  locale={locale}
                  label={t(locale, 'pwaInstallAction')}
                  description={t(locale, 'pwaIosHint')}
                />
              </div>
            )}
          </div>
        )}

        <div className="rd-info-row">
          <span className="text-[var(--ink-soft)]">{t(locale, 'aboutGithub')}</span>
          <a
            href="https://github.com/suijiafeng/rustdesk-web-client"
            target="_blank"
            rel="noopener noreferrer"
            className="rd-about-link inline-flex items-center gap-1"
          >
            <span><span className="max-[400px]:sr-only">suijiafeng/</span>rustdesk-web-client</span>
            <ExternalLink size={13} aria-hidden="true" />
          </a>
        </div>

        <div className="rd-info-row">
          <span className="text-[var(--ink-soft)]">{t(locale, 'aboutWebsite')}</span>
          <a
            href="https://rustdesk.com"
            target="_blank"
            rel="noopener noreferrer"
            className="rd-about-link inline-flex items-center gap-1"
          >
            <span>rustdesk.com</span>
            <ExternalLink size={13} aria-hidden="true" />
          </a>
        </div>
      </SettingsGroup>

      <SettingsDisclosure group="diagnostics" title={t(locale, 'settingsDiagnostics')} testId="about-env-card">
        <div className="rd-info-row">
          <span className="text-[var(--ink-soft)]">{t(locale, 'aboutEnvSecureContext')}</span>
          <span className={`rd-env-status ${secureContext ? 'ok' : 'warn'}`}>
            <span className="rd-env-dot" aria-hidden="true" />
            {t(locale, secureContext ? 'aboutEnvSecureOk' : 'aboutEnvSecureWarn')}
          </span>
        </div>

        <div className="rd-info-row">
          <span className="text-[var(--ink-soft)]">{t(locale, 'aboutDecoders')}</span>
          <span
            className={`rd-env-status font-mono-tabular ${
              detectedCodecs === null
                ? 'muted'
                : detectedCodecs.length > 0
                  ? 'ok'
                  : 'bad'
            }`}
            data-testid="about-detected-codecs"
          >
            <span className="rd-env-dot" aria-hidden="true" />
            {detectedCodecs === null
              ? t(locale, 'aboutDecodersDetecting')
              : detectedCodecs.length > 0
                ? detectedCodecs.join(' · ')
                : t(locale, 'aboutDecodersNone')}
          </span>
        </div>

        <div className="rd-info-row">
          <span className="text-[var(--ink-soft)]">{t(locale, 'aboutEnvAudio')}</span>
          <span className={`rd-env-status ${audioSupported ? 'ok' : 'warn'}`}>
            <span className="rd-env-dot" aria-hidden="true" />
            {t(locale, audioSupported ? 'aboutEnvAvailable' : 'aboutEnvUnavailable')}
          </span>
        </div>

        <div className="rd-info-row">
          <span className="text-[var(--ink-soft)]">{t(locale, 'aboutEnvWebRtc')}</span>
          <span className={`rd-env-status ${webRtcSupported ? 'ok' : 'warn'}`}>
            <span className="rd-env-dot" aria-hidden="true" />
            {t(locale, webRtcSupported ? 'aboutEnvAvailable' : 'aboutEnvUnavailable')}
          </span>
        </div>
        <LogSettings locale={locale} />
      </SettingsDisclosure>
    </div>
  );
}
