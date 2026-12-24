import { Check } from 'lucide-react';
import { windowsWallpapers, type WindowsWallpaper } from '../../../lib/homeStyles';
import { t, type Locale } from '../../../lib/i18n';

interface WindowsWallpaperPickerProps {
  locale: Locale;
  value: WindowsWallpaper;
  onChange: (value: WindowsWallpaper) => void;
}

export function WindowsWallpaperPicker({ locale, value, onChange }: WindowsWallpaperPickerProps) {
  return (
    <fieldset className="rd-windows-wallpapers" data-testid="settings-windows-wallpaper">
      <legend>{t(locale, 'desktopWallpaper')}</legend>
      <div>
        {windowsWallpapers.map(({ id, label }) => (
          <label key={id} title={t(locale, label)}>
            <input type="radio" className="sr-only" name="windows-wallpaper" value={id}
              aria-label={t(locale, label)} checked={value === id} onChange={() => onChange(id)} />
            <span data-windows-wallpaper={id}>
              {id === value && <Check size={18} strokeWidth={2.5} aria-hidden="true" />}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
