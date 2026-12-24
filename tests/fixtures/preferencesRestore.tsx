import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { usePreferences, type SensitiveConnectionProfile } from '../../src/hooks/usePreferences';
import { GeneralSettings } from '../../src/components/settings/GeneralSettings';
import { DisplaySettings } from '../../src/components/settings/DisplaySettings';
import { persistDisplayPrefs, type DisplayPrefs } from '../../src/lib/displayPrefs';

const result = { status: 'running', violations: [] as string[] };
Object.assign(window, { preferencesResult: result });
document.addEventListener('securitypolicyviolation', event => result.violations.push(event.violatedDirective));
const mount = document.createElement('main');
document.body.append(mount);

const profileUpdates: SensitiveConnectionProfile[] = [];
function Fixture() {
  const isTouchLayout = navigator.maxTouchPoints > 0;
  const prefs = usePreferences(isTouchLayout, profile => profileUpdates.push(profile));
  const updateDisplay = (patch: Partial<DisplayPrefs>) => prefs.setDisplayPrefs(previous => {
    const next = { ...previous, ...patch };
    persistDisplayPrefs(next);
    return next;
  });
  Object.assign(window, { preferencesFixture: {
    snapshot: () => ({ homeStyle: prefs.homeStyle, touchMode: prefs.touchMode, display: prefs.displayPrefs }),
    updateDisplay,
    setConnectionField: prefs.setConnectionField,
    profile: () => prefs.profileRef.current,
    applyAuthenticatedDevice: prefs.applyAuthenticatedDevice,
    profileUpdates,
  } });
  useEffect(() => { result.status = 'passed'; }, []);
  return <>
    <GeneralSettings locale="en" localePreference="en" theme={prefs.theme} homeStyle={prefs.homeStyle}
      displayPrefs={prefs.displayPrefs} touchMode={prefs.touchMode} isTouchLayout={isTouchLayout}
      onChangeTheme={prefs.changeTheme} onChangeLocale={prefs.changeLocale} onChangeHomeStyle={prefs.changeHomeStyle}
      onUpdateDisplayPrefs={updateDisplay}
      onToggleTouchMode={() => prefs.setTouchMode(previous => !previous)} />
    <DisplaySettings locale="en" displayPrefs={prefs.displayPrefs} onUpdateDisplayPrefs={updateDisplay}
      homeStyle={prefs.homeStyle} windowsWallpaper={prefs.windowsWallpaper}
      onChangeWindowsWallpaper={prefs.changeWindowsWallpaper} />
  </>;
}
createRoot(mount).render(<Fixture />);
