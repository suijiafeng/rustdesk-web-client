import { Check } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { desktopWallpapers, type DesktopWallpaper } from '../../lib/homeStyles';
import { t, type Locale } from '../../lib/i18n';

interface DesktopWallpaperPickerProps {
  locale: Locale;
  value: DesktopWallpaper;
  onChange: (value: DesktopWallpaper) => void;
}

export function DesktopWallpaperPicker({ locale, value, onChange }: DesktopWallpaperPickerProps) {
  const strip = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; x: number; left: number } | null>(null);

  // A collapsed <details> can keep its children's layout size. Observe the group itself.
  useLayoutEffect(() => {
    const row = strip.current;
    if (!row) return;
    const group = row.closest('details');
    const observer = new ResizeObserver(() => {
      if (group && !group.open) return;
      const selected = row.querySelector('input:checked')?.parentElement;
      if (!selected || !row.clientWidth) return;
      const left = selected.offsetLeft;
      const right = left + selected.offsetWidth;
      const inset = parseFloat(getComputedStyle(row).paddingInlineStart);
      if (left < row.scrollLeft + inset || right > row.scrollLeft + row.clientWidth - inset) {
        row.scrollLeft = (left + right - row.clientWidth) / 2;
      }
    });
    observer.observe(group ?? row);
    return () => observer.disconnect();
  }, [value]);

  function endDrag() {
    drag.current = null;
  }

  return (
    <fieldset className="rd-desktop-wallpapers" data-testid="settings-desktop-wallpaper">
      <legend className="sr-only">{t(locale, 'desktopWallpaper')}</legend>
      <div
        ref={strip}
        onPointerDown={event => {
          if (event.pointerType !== 'mouse' || event.button !== 0) return;
          drag.current = { pointer: event.pointerId, x: event.clientX, left: event.currentTarget.scrollLeft };
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (start?.pointer !== event.pointerId || !(event.buttons & 1)) return;
          const row = event.currentTarget;
          const delta = event.clientX - start.x;
          // Capture only after a drag starts so a normal click still reaches the radio.
          if (!row.hasPointerCapture(event.pointerId)) {
            if (Math.abs(delta) < 5) return;
            row.setPointerCapture(event.pointerId);
          }
          row.scrollLeft = start.left - delta;
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
      >
        {desktopWallpapers.map(({ id, label }) => (
          <label key={id} title={t(locale, label)}>
            <input type="radio" className="sr-only" name="desktop-wallpaper" value={id}
              aria-label={t(locale, label)} checked={value === id} onChange={() => onChange(id)} />
            <span data-desktop-wallpaper={id}>
              {id === value && <Check size={18} strokeWidth={2.5} aria-hidden="true" />}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
