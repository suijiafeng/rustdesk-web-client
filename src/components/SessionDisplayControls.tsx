import { SHOW_ADVANCED_MENU_ITEMS } from './menuOptions';
import { Film, Focus, Gauge, Loader2, Monitor, Palette, RefreshCw, Scan, SlidersHorizontal } from 'lucide-react';
import { useContext, useEffect, useEffectEvent, useId, useRef, useSyncExternalStore } from 'react';
import {
  currentRemoteResolution, formatCodecLabel, frameRateOptions, normalizeCodecName, PREFERRED_CODEC_OPTIONS,
  supportsTrueColor, uniqueResolutions, type PreferredCodec,
} from '../lib/displayPrefs';
import { t } from '../lib/i18n';
import type { QualityLevel } from '../lib/protocol';
import { SessionContext, SessionUIContext } from './SessionContext';
import { AdaptiveSelect } from './AdaptiveSelect';
import { PwaOrientationSelect } from './PwaOrientationSelect';
import { SettingsHelp } from './settings/SettingsHelp';

const qualityNames = {
  low: 'qualityLow',
  balanced: 'qualityBalanced',
  best: 'qualityBest',
  custom: 'qualityCustom',
} as const;

export function SessionDisplayControls() {
  const { locale, peer, displayPrefs, display: monitor, updateDisplayPrefs, resetZoom, telemetryStore } = useContext(SessionContext)!;
  const { isTouchLayout: isMobile, showSessionTip: onNotify, closeChrome } = useContext(SessionUIContext)!;
  const { statsStore } = telemetryStore;
  const hintId = useId();
  const stats = useSyncExternalStore(statsStore.subscribeLayout, statsStore.getLayoutSnapshot, statsStore.getLayoutSnapshot);
  const { viewOnly, customBitrate: customQuality, codec: preferredCodec, trueColor, followWindow } = displayPrefs;
  const { current: display, pending: pendingDisplay, sizes, quality, targetFps, codecSupport } = monitor;
  const onChangeQuality = (level: QualityLevel, fps: number, codec: PreferredCodec, bitrate?: number) => {
    updateDisplayPrefs({
      qualityPreset: level, targetFps: fps, codec,
      ...(bitrate !== undefined && { customBitrate: bitrate }),
    });
  };
  const monitors = peer?.displays ?? [];
  const hasMultipleDisplays = monitors.length > 1;
  const visibleSizes = uniqueResolutions(sizes);
  const current = currentRemoteResolution(peer, display, stats) ?? stats;
  const resolutionIndex = visibleSizes.findIndex((s) => s.width === current.width && s.height === current.height);
  function requestResolution(value: string) {
    const size = visibleSizes[Number(value)];
    if (!size) return;
    onNotify(language => `${t(language, 'requestSent')} · ${size.width} × ${size.height}`);
    try {
      if (!monitor.setResolution(size.width, size.height)) onNotify('logAction', true);
    } catch (error) {
      onNotify('logAction', true, error);
    }
  }

  const groupClass = isMobile ? 'tool-group' : 'session-group';
  const rowClass = isMobile ? 'tool-row' : 'session-setting-row';
  const selectTone = isMobile ? 'remote' : undefined;
  const ratioInput = useRef<HTMLInputElement>(null);
  const commitRatio = useEffectEvent((value: string) => {
    onNotify(language => `${t(language, 'requestSent')} · ${t(language, 'qualityRatioLabel')} ${value}%`);
    monitor.refreshAfterQualityChange();
  });
  useEffect(() => {
    const input = ratioInput.current;
    if (!input) return;
    let previous = input.value;
    const reportRatio = () => {
      const value = input.value;
      if (value === previous) return;
      previous = value;
      commitRatio(value);
    };
    // React forwards live range input. The native change event marks a committed adjustment.
    input.addEventListener('change', reportRatio);
    return () => input.removeEventListener('change', reportRatio);
  }, [quality]);

  const showCodecActualHint = Boolean(
    stats.codec && stats.codec !== '—' && preferredCodec !== 'auto' && normalizeCodecName(stats.codec) !== preferredCodec,
  );
  const trueColorAvailable = supportsTrueColor(codecSupport, preferredCodec);

  const qualityAndFpsControls = (
    <>
      <label className={rowClass}>
        <SlidersHorizontal size={isMobile ? undefined : 18} />
        <span>{t(locale, 'qualityAndFps')}</span>
        <AdaptiveSelect
          tone={selectTone}
          label={t(locale, 'qualityAndFps')}
          testId="quality-select"
          value={quality}
          options={(['low', 'balanced', 'best', 'custom'] as const).map((level) => ({
            value: level,
            label: t(locale, qualityNames[level]),
          }))}
          onChange={(value) => {
            const level = value as QualityLevel;
            if (level === quality) return;
            onChangeQuality(level, targetFps, preferredCodec);
            onNotify(language => `${t(language, 'requestSent')} · ${t(language, qualityNames[level])}`);
            monitor.refreshAfterQualityChange();
          }}
        />
      </label>

      {quality === 'custom' && (
        <div className="rd-slider-group">
          <div className="rd-slider-row">
            <input
              ref={ratioInput}
              type="range"
              className="rd-range"
              min={20}
              max={200}
              step={2}
              value={customQuality}
              aria-label={t(locale, 'qualityRatioLabel')}
              aria-describedby={`${hintId}-quality-hint`}
              data-testid="session-custom-quality"
              onChange={(event) =>
                onChangeQuality('custom', targetFps, preferredCodec, Number(event.target.value))
              }
            />
            <span className="rd-slider-val font-mono-tabular">{customQuality}%</span>
            <span className="rd-slider-label">{t(locale, 'qualityRatioLabel')}</span>
            <SettingsHelp locale={locale} label={t(locale, 'qualityRatioLabel')}
              description={t(locale, 'qualityRatioHint')} descriptionId={`${hintId}-quality-hint`}
              testId="session-quality-help" />
          </div>
        </div>
      )}

      <label className={rowClass}>
        <Gauge size={isMobile ? undefined : 18} />
        <span>{t(locale, 'targetFps')}</span>
        <AdaptiveSelect
          tone={selectTone}
          label={t(locale, 'targetFps')}
          testId="fps-select"
          value={String(targetFps)}
          options={frameRateOptions(targetFps)}
          onChange={(value) => {
            onChangeQuality(quality, Number(value), preferredCodec);
            onNotify(language => `${t(language, 'requestSent')} · ${value} FPS`);
          }}
        />
      </label>

      {SHOW_ADVANCED_MENU_ITEMS && (
        <>
          <label className={rowClass}>
            <Film size={isMobile ? undefined : 18} />
            <span>{t(locale, 'sessionCodecLabel')}</span>
            <AdaptiveSelect
              tone={selectTone}
              label={t(locale, 'sessionCodecLabel')}
              testId="codec-select"
              value={preferredCodec}
              options={PREFERRED_CODEC_OPTIONS.map((value) => ({
                value,
                label: formatCodecLabel(value, t(locale, 'codecAuto')),
                disabled: value !== 'auto' && value !== preferredCodec && codecSupport?.[value] === false,
              }))}
              onChange={(value) => {
                const codec = value as PreferredCodec;
                onChangeQuality(quality, targetFps, codec);
                onNotify(language => `${t(language, 'requestSent')} · ${formatCodecLabel(codec, t(language, 'codecAuto'))}`);
              }}
            />
          </label>
          {showCodecActualHint && (
            <p className="m-0 pb-1 text-xs text-[var(--ink-soft)]" data-testid="codec-actual-hint">
              {t(locale, 'codecActualPrefix')}: {stats.codec}
            </p>
          )}
          <label className={rowClass}>
            <Palette size={isMobile ? undefined : 18} />
            <span>{t(locale, 'optTrueColor')}</span>
            <input
              className="ui-switch"
              type="checkbox"
              role="switch"
              data-testid="session-true-color"
              checked={trueColor && trueColorAvailable}
              disabled={!trueColorAvailable}
              onChange={(e) => {
                const next = e.target.checked;
                updateDisplayPrefs({ trueColor: next });
                onNotify(language => `${t(language, 'optTrueColor')} · ${t(language, next ? 'optionOn' : 'optionOff')}`);
              }}
            />
          </label>
        </>
      )}
    </>
  );

  return (
    <>
      {hasMultipleDisplays && (
        <div
          className={isMobile ? 'tool-group tool-options' : 'session-group session-mode-switch'}
          role={isMobile ? undefined : 'group'}
          aria-label={isMobile ? undefined : t(locale, 'displays')}
        >
          {monitors.map((d) => (
            <button
              key={d.index}
              type="button"
              data-testid={`menu-display-${d.index}`}
              aria-pressed={d.index === display}
              disabled={d.online === false}
              aria-disabled={pendingDisplay != null || undefined}
              aria-busy={pendingDisplay === d.index || undefined}
              onClick={pendingDisplay == null ? () => monitor.switchTo(d.index) : undefined}
            >
              {pendingDisplay === d.index
                ? <Loader2 size={isMobile ? undefined : 18} className="motion-safe:animate-spin" />
                : <Monitor size={isMobile ? undefined : 18} />}
              {d.name || t(locale, 'screens') + ' ' + (d.index + 1)}
            </button>
          ))}
        </div>
      )}

      {hasMultipleDisplays && (
        <div className={groupClass}>
          <label className={rowClass}>
            <Focus />
            <span>{t(locale, 'followWindow')}</span>
            <input
              className="ui-switch"
              type="checkbox"
              role="switch"
              checked={followWindow}
              onChange={() => {
                updateDisplayPrefs({ followWindow: !followWindow });
                onNotify(language => `${t(language, 'followWindow')} · ${t(language, followWindow ? 'optionOff' : 'optionOn')}`);
              }}
            />
          </label>
        </div>
      )}

      <div className={groupClass}>
        <button type="button" className={rowClass} data-testid="refresh-picture"
          disabled={!monitor.refreshPicture} aria-busy={monitor.pictureRefreshPending || undefined}
          onClick={() => { if (monitor.refreshPicture?.()) closeChrome(); }}>
          <RefreshCw />
          <span>{t(locale, monitor.pictureRefreshPending ? 'pictureRefreshWaiting' : 'refreshPicture')}</span>
        </button>
        {isMobile && (
          <button type="button" className="tool-row" data-testid="mobile-fit-screen" onClick={() => { resetZoom(); closeChrome(); }}>
            <Scan />{t(locale, 'fitToScreen')}
          </button>
        )}
        {isMobile && <PwaOrientationSelect locale={locale} session />}
        {visibleSizes.length > 0 && (
          <label className={rowClass}>
            <Monitor />
            <span>{t(locale, 'remoteResolution')}</span>
            <AdaptiveSelect
              tone={selectTone}
              label={t(locale, 'remoteResolution')}
              testId="resolution-select"
              disabled={viewOnly || pendingDisplay != null}
              value={String(resolutionIndex)}
              options={[
                ...(resolutionIndex < 0
                  ? [{ value: '-1', label: `${current.width} × ${current.height}`, disabled: true }]
                  : []),
                ...visibleSizes.map((s, i) => ({ value: String(i), label: `${s.width} × ${s.height}` })),
              ]}
              onChange={requestResolution}
            />
          </label>
        )}
      </div>
      <div className={groupClass}>
        {isMobile ? <div className="tool-quality" data-testid="mobile-quality">{qualityAndFpsControls}</div> : qualityAndFpsControls}
      </div>
    </>
  );
}
