import { useRef, useState } from 'react';
import { LockKeyhole, LockKeyholeOpen, Settings } from 'lucide-react';
import type { useRemotePointer } from '../hooks/useRemotePointer';
import { DEFAULT_MOUSE_PANEL, MIN_PANEL_OPACITY, type MousePanelPrefs } from '../lib/displayPrefs';
import { t, type Locale } from '../lib/i18n';
import { MousePanelHandle } from './MousePanelHandle';

export type MouseControls = ReturnType<typeof useRemotePointer>['mousePanel'] & {
  prefs: MousePanelPrefs;
  save: (prefs: MousePanelPrefs) => void;
};

export function MousePanel({ locale, controls }: { locale: Locale; controls: MouseControls }) {
  const { hold, bind, prefs, layout, beginLayout, endLayout, save } = controls;
  const panelRef = useRef<HTMLElement>(null);
  const settingsPointer = useRef<number | null>(null);
  const [draft, setDraft] = useState(prefs);
  const editing = layout === 'settings';
  const visible = editing ? draft : prefs;
  const x = visible.x * 100;
  const y = visible.y * 100;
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
        <div className="mouse-panel-face" style={{ opacity: locked ? 1 : visible.opacity / 100 }}>
          <div className="mouse-panel-buttons" inert={Boolean(layout)}>
            <button type="button" data-testid="mouse-left" aria-pressed={Boolean(hold)} title={t(locale, locked ? 'releaseDrag' : 'mouseLeft')}
              aria-label={t(locale, locked ? 'releaseDrag' : 'mouseLeftHint')} {...bind(locked ? 'lock' : 'left')}>
              {locked && t(locale, 'mouseLocked')}
            </button>
            <button type="button" className="mouse-wheel" data-testid="mouse-wheel" disabled={Boolean(hold)}
              aria-label={t(locale, 'mouseWheelHint')} title={t(locale, 'mouseWheelHint')} {...bind('wheel')}>
              <span aria-hidden="true" />
            </button>
            <button type="button" data-testid="mouse-right" disabled={Boolean(hold)}
              aria-label={t(locale, 'mouseRight')} title={t(locale, 'mouseRight')} {...bind('right')} />
          </div>
          <div className="mouse-panel-tools">
            <MousePanelHandle locale={locale} controls={controls} panelRef={panelRef} />
            <button type="button" data-testid="mouse-lock" disabled={hold === 'press' || Boolean(layout)}
              aria-label={lockLabel} title={lockLabel} aria-pressed={locked} {...bind('lock')}>
              {locked ? <LockKeyhole size={18} aria-hidden="true" /> : <LockKeyholeOpen size={17} aria-hidden="true" />}
            </button>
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
              <Settings size={18} aria-hidden="true" />
            </button>
          </div>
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
            <button type="button" data-testid="mouse-close" onClick={controls.hide}>{t(locale, 'hideMousePanel')}</button>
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
