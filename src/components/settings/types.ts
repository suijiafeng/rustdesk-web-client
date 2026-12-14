import type { DisplayPrefs } from '../../lib/displayPrefs';
import type { GatewayHealth } from '../../hooks/useGatewayHealth';
import type { HomeStyle } from '../../hooks/usePreferences';
import type { Locale, LocalePreference } from '../../lib/i18n';
import type { ThemePreference } from '../../lib/theme';

export type SettingsSection = 'general' | 'network' | 'display' | 'about';

export interface SettingsViewProps {
  locale: Locale;
  localePreference: LocalePreference;
  theme: ThemePreference;
  homeStyle: HomeStyle;
  displayPrefs: DisplayPrefs;
  section: SettingsSection;
  directIpEnabled: boolean;
  webRtcOptIn: boolean;
  directWssUrl?: string;
  gatewayHealth: GatewayHealth;
  idServer: string;
  relayServer?: string;
  serverKey?: string;
  forceRelay?: boolean;
  gatewayToken: string;
  gatewayTokenReadFailed: boolean;
  prioritizeGatewayToken: boolean;
  onSaveGatewayToken: (value: string) => Promise<boolean>;
  touchMode: boolean;
  isTouchLayout: boolean;
  savedPasswordCount?: number;
  modalOpen?: boolean;
  onChangeSection: (next: SettingsSection) => void;
  onChangeLocale: (next: LocalePreference) => void;
  onChangeTheme: (next: ThemePreference) => void;
  onChangeHomeStyle: (next: HomeStyle) => void;
  onUpdateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
  onToggleDirectIp: () => void;
  onChangeWebRtcOptIn: (checked: boolean) => void;
  onChangeDirectWssUrl?: (value: string) => void;
  onToggleTouchMode: () => void;
  onOpenServerDialog: () => void;
  onClearAllSavedPasswords?: () => void;
  onResetDefaults?: () => void;
  onBack: () => void;
}

