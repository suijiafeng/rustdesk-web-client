import { useRef, useState } from 'react';
import { ChevronDown, ChevronUp, LockKeyhole, LockKeyholeOpen, SlidersHorizontal, X } from 'lucide-react';
import type { useRemotePointer } from '../hooks/useRemotePointer';
import { DEFAULT_MOUSE_PANEL, MIN_PANEL_OPACITY, type MousePanelPrefs } from '../lib/displayPrefs';
import { t, type Locale } from '../lib/i18n';
import type { Point } from '../lib/mapping';
import { MousePanelHandle } from './MousePanelHandle';

export type MouseControls = ReturnType<typeof useRemotePointer>['mousePanel'] & {
  prefs: MousePanelPrefs;
  save: (prefs: MousePanelPrefs) => void;
};

export function MousePanel({ locale, controls, onOpenToolbar }: { locale: Locale; controls: MouseControls; onOpenToolbar: () => void }) {
  const { hold, bind, prefs, layout, beginLayout, endLayout, save } = controls;
  const panelRef = useRef<HTMLElement>(null);
  const settingsPointer = useRef<number | null>(null);
  const [preview, setPreview] = useState<Point>(prefs);
  const [draft, setDraft] = useState(prefs);
  const editing = layout === 'settings';
  const visible = editing ? draft : prefs;
  const position = layout === 'move' ? preview : visible;
  const x = position.x * 100;
  const y = position.y * 100;
  const locked = hold === 'lock';
  const lockLabel = t(locale, locked ? 'releaseDrag' : 'lockDrag');
  const settingsLabel = t(locale, 'mousePanelSettings');
  const releaseSettings = (pointerId: number) => {
    if (settingsPointer.current !== pointerId) return;
    settingsPointer.current = null;
    if (layout === 'opening') endLayout();
  };

  return (
    <div className="mouse-panel-area" data-session-toolbar data-input-scope="local" data-editing={editing || undefined} onPointerDown={e => e.stopPropagation()}
      onContextMenu={e => e.preventDefault()}>
      <nav className="mouse-panel" ref={panelRef} data-testid="mouse-panel" aria-label={t(locale, 'mouseButtons')}
        data-size={visible.size} data-layout={layout ?? undefined} data-above={y > 50 || undefined}
        style={{ left: `${x}%`, top: `${y}%`, transform: `translate(-${x}%, -${y}%)` }}>
        <div className="mouse-panel-face" style={{ opacity: visible.opacity / 100 }}>
          <div className="mouse-panel-buttons" inert={Boolean(layout)}>
            <button type="button" data-testid="mouse-left" data-session-toolbar-entry aria-label={t(locale, 'mouseLeft')}
              aria-pressed={Boolean(hold)} disabled={locked} {...bind('left')} />
            <div className="mouse-wheel-slot">
              <button type="button" className="wheel-step" data-testid="mouse-wheel-up" disabled={Boolean(hold)}
                aria-label={t(locale, 'wheelUp')} {...bind('up')}>
                <ChevronUp size={15} aria-hidden="true" />
              </button>
              <button type="button" className="mouse-wheel" data-testid="mouse-wheel" disabled={Boolean(hold)}
                aria-label={t(locale, 'mouseWheelHint')} title={t(locale, 'mouseWheelHint')} {...bind('wheel')}>
                <span aria-hidden="true" />
              </button>
              <button type="button" className="wheel-step" data-testid="mouse-wheel-down" disabled={Boolean(hold)}
                aria-label={t(locale, 'wheelDown')} {...bind('down')}>
                <ChevronDown size={15} aria-hidden="true" />
              </button>
            </div>
            <button type="button" data-testid="mouse-right" aria-label={t(locale, 'mouseRight')}
              disabled={Boolean(hold)} {...bind('right')} />
          </div>
          <div className="mouse-panel-tools">
            <button type="button" data-testid="mouse-panel-settings" aria-label={settingsLabel} title={settingsLabel}
              aria-expanded={editing} disabled={Boolean(hold) || editing || layout === 'move'}
              onPointerDown={e => {
                // Reserve input immediately. Expanding before click can retarget
                // the touch's compatibility click to the newly placed Reset button.
                if (e.button === 0 && beginLayout('opening')) settingsPointer.current = e.pointerId;
              }}
              onPointerUp={e => releaseSettings(e.pointerId)}
              onPointerCancel={e => releaseSettings(e.pointerId)}
              onLostPointerCapture={e => releaseSettings(e.pointerId)}
              onPointerLeave={e => releaseSettings(e.pointerId)}
              onClick={() => { if (beginLayout('settings')) setDraft(prefs); }}>
              <SlidersHorizontal size={15} aria-hidden="true" />
            </button>
            <button type="button" data-testid="mouse-lock" disabled={hold === 'press' || Boolean(layout)}
              aria-label={lockLabel} title={lockLabel} aria-pressed={locked} {...bind('lock')}>
              {locked ? <LockKeyhole size={15} aria-hidden="true" /> : <LockKeyholeOpen size={15} aria-hidden="true" />}
            </button>
            <button type="button" data-testid="mouse-close" onClick={controls.hide} disabled={Boolean(layout)}
              aria-label={t(locale, 'close')}><X size={17} /></button>
          </div>
          <MousePanelHandle locale={locale} controls={controls} panelRef={panelRef} preview={setPreview} />
        </div>
        {editing && (
          <section className="mouse-panel-options" aria-label={settingsLabel} data-testid="mouse-panel-options">
            <label>
              <span>{t(locale, 'mousePanelOpacity')}</span>
              <input type="range" min={MIN_PANEL_OPACITY} max={100} step={5} value={draft.opacity}
                data-testid="mouse-panel-opacity" aria-label={t(locale, 'mousePanelOpacity')}
                aria-valuetext={`${draft.opacity}%`} autoFocus
                onChange={e => setDraft({ ...draft, opacity: e.target.valueAsNumber })} />
              <output>{draft.opacity}%</output>
            </label>
            <div className="mouse-panel-sizes" role="group" aria-label={t(locale, 'mousePanelSize')}>
              <span>{t(locale, 'mousePanelSize')}</span>
              {(['small', 'medium', 'large'] as const).map(size => (
                <button key={size} type="button" data-testid={`mouse-size-${size}`} aria-pressed={size === draft.size}
                  onClick={() => setDraft({ ...draft, size })}>
                  {t(locale, size === 'small' ? 'mouseSizeSmall' : size === 'medium' ? 'mouseSizeMedium' : 'mouseSizeLarge')}
                </button>
              ))}
            </div>
            <button type="button" data-testid="mouse-open-toolbar" onClick={() => {
              endLayout();
              onOpenToolbar();
            }}>{t(locale, 'openSessionMenu')}</button>
            <div className="mouse-panel-actions">
              <button type="button" data-testid="mouse-panel-reset" onClick={() => setDraft(DEFAULT_MOUSE_PANEL)}>
                {t(locale, 'resetDefaultsAction')}
              </button>
              <button type="button" data-testid="mouse-panel-cancel" onClick={endLayout}>{t(locale, 'cancel')}</button>
              <button type="button" data-testid="mouse-panel-apply" onClick={() => { save(draft); endLayout(); }}>
                {t(locale, 'confirmOk')}
              </button>
            </div>
          </section>
        )}
      </nav>
    </div>
  );
}
