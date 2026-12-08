import type { DisplayPrefs } from '../../lib/displayPrefs';
import type { GatewayHealth } from '../../hooks/useGatewayHealth';
import type { Locale, LocalePreference } from '../../lib/i18n';
import type { ThemePreference } from '../../lib/theme';

export type SettingsSection = 'general' | 'network' | 'display' | 'logs' | 'about';

export interface SettingsViewProps {
  locale: Locale;
  localePreference: LocalePreference;
  theme: ThemePreference;
  displayPrefs: DisplayPrefs;
  section: SettingsSection;
  directIpEnabled: boolean;
  webRtcOptIn: boolean;
  gatewayHealth: GatewayHealth;
  idServer: string;
  relayServer?: string;
  serverKey?: string;
  forceRelay?: boolean;
  gatewayToken: string;
  gatewayTokenReadFailed: boolean;
  onSaveGatewayToken: (value: string) => Promise<boolean>;
  touchMode: boolean;
  diagnosticsOpen: boolean;
  savedPasswordCount?: number;
  modalOpen?: boolean;
  onChangeSection: (next: SettingsSection) => void;
  onChangeLocale: (next: LocalePreference) => void;
  onChangeTheme: (next: ThemePreference) => void;
  onUpdateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
  onToggleDirectIp: () => void;
  onChangeWebRtcOptIn: (checked: boolean) => void;
  onToggleTouchMode: () => void;
  onToggleDiagnostics: () => void;
  onOpenServerDialog: () => void;
  onClearAllSavedPasswords?: () => void;
  onResetDefaults?: () => void;
  onBack: () => void;
}

