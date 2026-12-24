import { Check } from 'lucide-react';
import { desktopWallpapers, type DesktopWallpaper } from '../../lib/homeStyles';
import { t, type Locale } from '../../lib/i18n';

interface DesktopWallpaperPickerProps {
  locale: Locale;
  value: DesktopWallpaper;
  onChange: (value: DesktopWallpaper) => void;
}

export function DesktopWallpaperPicker({ locale, value, onChange }: DesktopWallpaperPickerProps) {
  return (
    <fieldset className="rd-desktop-wallpapers" data-testid="settings-desktop-wallpaper">
      <legend>{t(locale, 'desktopWallpaper')}</legend>
      <div>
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
