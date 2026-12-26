import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { usePreferences, type SensitiveConnectionProfile } from '../../src/hooks/usePreferences';
import { GeneralSettings } from '../../src/components/settings/GeneralSettings';
import { DisplaySettings } from '../../src/components/settings/DisplaySettings';
import { useSessionDevicePrefs } from '../../src/hooks/useSessionDevicePrefs';
import type { ConnectionPhase } from '../../src/types';

const result = { status: 'running', violations: [] as string[] };
Object.assign(window, { preferencesResult: result });
document.addEventListener('securitypolicyviolation', event => result.violations.push(event.violatedDirective));
const mount = document.createElement('main');
document.body.append(mount);

const profileUpdates: SensitiveConnectionProfile[] = [];
function Fixture() {
  const isTouchLayout = navigator.maxTouchPoints > 0;
  const prefs = usePreferences(isTouchLayout, profile => profileUpdates.push(profile));
  const [phase, setPhase] = useState<ConnectionPhase>('idle');
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const { updateGlobalDefaults: updateDisplay } = useSessionDevicePrefs({
    phase, phaseRef, useTouchDefaults: isTouchLayout,
    globalDisplayPrefs: prefs.displayPrefs, setGlobalDisplayPrefs: prefs.setDisplayPrefs,
    displayPrefsRef: prefs.displayPrefsRef, defaultTouchMode: prefs.touchMode, setDefaultTouchMode: prefs.setTouchMode,
    devices: [], devicesRef: useRef([]), setDevices() {}, setQuality() {}, setTargetFps() {}, send() {}, actionsRef: useRef(null),
  });
  Object.assign(window, { preferencesFixture: {
    snapshot: () => ({ homeStyle: prefs.homeStyle, touchMode: prefs.touchMode, display: prefs.displayPrefs,
      directIpEnabled: prefs.directIpEnabled, webRtcMode: prefs.webRtcMode, phase }),
    updateDisplay, setPhase, setDirectIpEnabled: prefs.setDirectIpEnabled, setWebRtcMode: prefs.setWebRtcMode,
    setVaultAutoLockMinutes: prefs.setVaultAutoLockMinutes, resetDefaults: prefs.resetDefaults,
    setTouchMode: prefs.setTouchMode,
    setConnectionField: prefs.setConnectionField,
    profile: () => prefs.profileRef.current,
    applyAuthenticatedDevice: prefs.applyAuthenticatedDevice,
    profileUpdates,
  } });
  useEffect(() => { result.status = 'passed'; }, []);
  return <>
    <GeneralSettings locale="en" localePreference="en" theme={prefs.theme}
      displayPrefs={prefs.displayPrefs}
      homeStyle={prefs.homeStyle} onChangeHomeStyle={prefs.changeHomeStyle}
      desktopWallpaper={prefs.desktopWallpaper} onChangeDesktopWallpaper={prefs.changeDesktopWallpaper}
      onChangeTheme={prefs.changeTheme} onChangeLocale={prefs.changeLocale}
      onUpdateDisplayPrefs={updateDisplay} />
    <DisplaySettings locale="en" displayPrefs={prefs.displayPrefs} onUpdateDisplayPrefs={updateDisplay} />
  </>;
}
createRoot(mount).render(<Fixture />);
