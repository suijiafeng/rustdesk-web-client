import { EllipsisVertical } from 'lucide-react';
import { useContext, useRef, type PointerEvent } from 'react';
import { connectionHealth, healthLabelKeys } from '../lib/diagnostics';
import { TAP_SLOP_PX } from '../lib/gestures';
import { t } from '../lib/i18n';
import { useSessionStats, useTelemetryBadge } from '../lib/sessionStats';
import { useOpenSessionDetails } from './SessionActions';
import { SessionContext, SessionUIContext } from './SessionContext';

export function MobileConnectionBadge({ onMore }: { onMore: () => void }) {
  const { locale, telemetryStore } = useContext(SessionContext)!;
  const { diagnosticsOpen, menuOpen, mobilePanel, softKeys } = useContext(SessionUIContext)!;
  const openDetails = useOpenSessionDetails();
  const link = useTelemetryBadge(telemetryStore, false);
  const stats = useSessionStats(telemetryStore.statsStore);
  const health = connectionHealth(link?.rtt ?? 0, undefined, stats, link?.recovering);
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  const moved = useRef(false);

  function start(event: PointerEvent<HTMLDivElement>) {
    event.stopPropagation();
    const button = (event.target as Element).closest('button');
    if (!button || !event.isPrimary || event.button !== 0) return;
    // Keep capture on the original button so a tap still activates that action.
    button.setPointerCapture(event.pointerId);
    moved.current = false;
    drag.current = {
      id: event.pointerId, x: event.clientX, y: event.clientY,
      left: event.currentTarget.offsetLeft, top: event.currentTarget.offsetTop,
    };
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const origin = drag.current;
    if (origin?.id !== event.pointerId) return;
    event.stopPropagation();
    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;
    if (!moved.current && Math.hypot(dx, dy) <= TAP_SLOP_PX) return;
    moved.current = true;
    const { style } = event.currentTarget;
    style.setProperty('--badge-x', `${origin.left + dx}px`);
    style.setProperty('--badge-y', `${origin.top + dy}px`);
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    if (moved.current) {
      const badge = event.currentTarget;
      badge.style.setProperty('--badge-x', `${badge.offsetLeft}px`);
      badge.style.setProperty('--badge-y', `${badge.offsetTop}px`);
    }
  }

  return (
    <div className="mobile-link-badge" data-testid="mobile-link-badge" data-session-toolbar data-input-scope="local"
      hidden={softKeys || diagnosticsOpen || (menuOpen && mobilePanel !== 'toolbar')}
      onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
      onContextMenu={event => event.preventDefault()}
      onClickCapture={event => {
        if (moved.current && event.detail > 0) event.stopPropagation();
      }}>
      <button type="button" data-testid="mobile-link-signal" data-health={health}
        aria-label={`${t(locale, 'diagTitle')} · ${t(locale, healthLabelKeys[health])}`}
        onClick={openDetails}>
        <svg width="16" height="16" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
          <rect x="0" y="8" width="3" height="6" rx="1" />
          <rect x="5.5" y="4" width="3" height="10" rx="1" />
          <rect x="11" width="3" height="14" rx="1" />
        </svg>
      </button>
      <button type="button" data-testid="mobile-link-more" aria-label={t(locale, 'toolbarMore')} onClick={onMore}>
        <EllipsisVertical size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
