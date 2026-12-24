import type { ComponentType } from 'react';
import type { HomeStyle } from '../../lib/homeStyles';
import type { Locale } from '../../lib/i18n';
import type { LockScreenViewProps } from './HomeLockScreen';
import type { HomeViewProps } from './types';
import { ClassicHomeView } from './classic/ClassicHomeView';
import { ClassicLockScreen } from './classic/ClassicLockScreen';
import { DesktopHomeView } from './desktop/DesktopHomeView';
import { DesktopLockScreen } from './desktop/DesktopLockScreen';
import { DesktopScreenSaver } from './desktop/DesktopScreenSaver';

interface HomePresentation {
  HomeView: ComponentType<HomeViewProps>;
  LockScreen: ComponentType<LockScreenViewProps>;
  StartupScreen?: ComponentType<{ locale: Locale; onWake: () => void }>;
  inlineLogin: boolean;
  shellClassName: string;
  settingsClassName: string;
}

const desktop = {
  HomeView: DesktopHomeView,
  LockScreen: DesktopLockScreen,
  StartupScreen: DesktopScreenSaver,
  inlineLogin: true,
  shellClassName: 'rd-mobile-shell rd-desktop-home',
};

export const homeViews: Record<HomeStyle, HomePresentation> = {
  classic: {
    HomeView: ClassicHomeView,
    LockScreen: ClassicLockScreen,
    inlineLogin: false,
    shellClassName: 'rd-mobile-shell',
    settingsClassName: 'contents',
  },
  windows: { ...desktop, settingsClassName: 'rd-windows-workspace' },
  macos: { ...desktop, settingsClassName: 'rd-mac-workspace' },
};
