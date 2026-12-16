import { lazy, type ComponentType } from 'react';
import type { HomeStyle } from '../../lib/homeStyles';
import type { Locale } from '../../lib/i18n';
import type { LockScreenViewProps } from './HomeLockScreen';
import type { HomeViewProps } from './types';
import { ClassicHomeView } from './classic/ClassicHomeView';
import { ClassicLockScreen } from './classic/ClassicLockScreen';
import { WindowsLockScreen } from './windows/WindowsLockScreen';
import { WindowsScreenSaver } from './windows/WindowsScreenSaver';

interface HomePresentation {
  HomeView: ComponentType<HomeViewProps>;
  LockScreen: ComponentType<LockScreenViewProps>;
  StartupScreen?: ComponentType<{ locale: Locale; onWake: () => void }>;
  inlineLogin: boolean;
  shellClassName: string;
  settingsClassName: string;
}

export const homeViews: Record<HomeStyle, HomePresentation> = {
  classic: {
    HomeView: ClassicHomeView,
    LockScreen: ClassicLockScreen,
    inlineLogin: false,
    shellClassName: 'rd-mobile-shell',
    settingsClassName: 'contents',
  },
  windows: {
    HomeView: lazy(() => import('./windows/WindowsHomeView').then(m => ({ default: m.WindowsHomeView }))),
    LockScreen: WindowsLockScreen,
    StartupScreen: WindowsScreenSaver,
    inlineLogin: true,
    shellClassName: 'rd-mobile-shell rd-desktop-home',
    settingsClassName: 'rd-windows-workspace',
  },
};
