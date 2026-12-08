import { recordIssue } from '../../lib/errorLog';
import { useEffect, useState } from 'react';
import { Download, ExternalLink, RefreshCw } from 'lucide-react';
import { probeCodecs } from '../../lib/decoder';
import { t, type Locale } from '../../lib/i18n';
import type { CodecSupport } from '../../lib/protocol';
import { applyPwaUpdate, promptPwaInstall, usePwaState } from '../../lib/pwa';
import { LogSettings } from './LogSettings';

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
}: {
  locale: Locale;
  codecSupport: CodecSupport | null;
}) {
  const pwa = usePwaState();
  const [versionClicks, setVersionClicks] = useState(0);
  const logsUnlocked = versionClicks >= 3;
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

  const handleInstallClick = () => {
    void promptPwaInstall();
  };

  return (
    <div className="flex flex-col gap-5">
      <section className="rd-settings-card" data-testid="about-rustdesk-card">
        <h3 className="rd-settings-card-title">{t(locale, 'aboutRustDeskTitle')}</h3>

        <div className="rd-info-row">
          <span className="text-[var(--ink-soft)]">{t(locale, 'aboutVersion')}</span>
          <div className="flex items-center gap-2">
            <span
              className="font-mono-tabular break-all text-[var(--ink)] select-none"
              data-testid="about-app-version"
              onClick={() => setVersionClicks((count) => count + 1)}
            >
              {__APP_VERSION__}
            </span>
            {pwa.updateAvailable && (
              <button
                type="button"
                className="rd-btn primary !h-7 !px-2.5 !text-xs inline-flex items-center gap-1"
                data-testid="about-pwa-update-btn"
                onClick={applyPwaUpdate}
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>{t(locale, 'pwaUpdateNow')}</span>
              </button>
            )}
          </div>
        </div>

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
              className="rd-btn primary !h-7 !px-2.5 !text-xs inline-flex items-center gap-1"
              data-testid="pwa-install-btn"
              onClick={handleInstallClick}
            >
              <Download size={13} aria-hidden="true" />
              <span>{t(locale, 'pwaInstallAction')}</span>
            </button>
          )}
          {!pwa.isStandalone && !pwa.canInstall && pwa.isIosInstallable && (
            <span className="rd-settings-description text-[var(--ink-soft)]" data-testid="about-pwa-ios-hint">
              {t(locale, 'pwaIosHint')}
            </span>
          )}
          {!pwa.isStandalone && !pwa.canInstall && !pwa.isIosInstallable && (
            <span className="rd-env-status muted" data-testid="about-pwa-status">
              <span className="rd-env-dot" aria-hidden="true" />
              {t(locale, 'pwaBrowserTab')}
            </span>
          )}
        </div>

        <div className="rd-info-row">
          <span className="text-[var(--ink-soft)]">{t(locale, 'aboutProtocol')}</span>
          <span className="text-[var(--ink)]">{t(locale, 'aboutProtocolValue')}</span>
        </div>

        <div className="rd-info-row">
          <span className="text-[var(--ink-soft)]">{t(locale, 'aboutGithub')}</span>
          <a
            href="https://github.com/suijiafeng/rustdesk-web-client"
            target="_blank"
            rel="noopener noreferrer"
            className="rd-about-link inline-flex items-center gap-1"
          >
            <span>suijiafeng/rustdesk-web-client</span>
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
      </section>

      {logsUnlocked && <LogSettings locale={locale} />}

      <section className="rd-settings-card" data-testid="about-env-card">
        <h3 className="rd-settings-card-title">{t(locale, 'aboutEnvTitle')}</h3>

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

        <div className="rd-about-banner">
          <div className="text-sm font-medium">{t(locale, 'appTitle')}</div>
          <div className="rd-settings-description opacity-90">{t(locale, 'aboutBannerLine2')}</div>
        </div>
      </section>
    </div>
  );
}


