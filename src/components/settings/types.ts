import type { WebRtcMode } from '../../lib/webRtcMode';
import type { LegacyMigration } from '../../hooks/useSavedDevices';
import type { DisplayPrefs } from '../../lib/displayPrefs';
import type { GatewayHealth } from '../../hooks/useGatewayHealth';
import type { DesktopWallpaper, HomeStyle } from '../../lib/homeStyles';
import type { GatewayLoginOptions, GatewayLoginResult } from '../../lib/gatewayAuth';
import type { Locale, LocalePreference } from '../../lib/i18n';
import type { ThemePreference } from '../../lib/theme';
import type { VaultAutoLockMinutes, VaultStatus } from '../../lib/vault';
import type { VaultModalMode } from '../VaultModal';

export type SettingsSection = 'general' | 'network' | 'display' | 'about';
export type ServerField = 'id' | 'relay' | 'wss';

export interface SettingsHeaderProps {
  locale: Locale;
  disabled: boolean;
  onBack: () => void;
}

export interface SettingsViewProps {
  canApplyUpdate: boolean;
  locale: Locale;
  localePreference: LocalePreference;
  theme: ThemePreference;
  homeStyle: HomeStyle;
  desktopWallpaper: DesktopWallpaper | undefined;
  onChangeDesktopWallpaper: (value: DesktopWallpaper) => void;
  displayPrefs: DisplayPrefs;
  section: SettingsSection;
  directIpEnabled: boolean;
  webRtcMode: WebRtcMode;
  directWssUrl?: string;
  gatewayHealth: GatewayHealth;
  idServer: string;
  relayServer?: string;
  forceRelay?: boolean;
  authRequired: boolean;
  gatewayAuthenticated: boolean;
  initialAction?: 'login' | 'cleanup';
  onAuthenticateGateway: (token: string, options?: GatewayLoginOptions) => Promise<GatewayLoginResult>;
  onLogoutGateway: () => Promise<boolean>;
  vaultStatus: VaultStatus;
  migration?: LegacyMigration;
  vaultAutoLockMinutes: VaultAutoLockMinutes;
  onChangeVaultAutoLock: (minutes: VaultAutoLockMinutes) => void;
  onOpenVaultModal: (mode: VaultModalMode) => void;
  onLockVault?: () => void;
  onResetVault: () => void;
  touchMode: boolean;
  isDesktop: boolean;
  isTouchLayout: boolean;
  savedPasswordCount?: number;
  modalOpen?: boolean;
  onChangeSection: (next: SettingsSection) => void;
  onChangeLocale: (next: LocalePreference) => void;
  onChangeTheme: (next: ThemePreference) => void;
  onChangeHomeStyle: (next: HomeStyle) => void;
  onUpdateDisplayPrefs: (patch: Partial<DisplayPrefs>) => void;
  onToggleDirectIp: () => void;
  onChangeWebRtcMode: (mode: WebRtcMode) => void;
  onToggleTouchMode: () => void;
  onOpenServerDialog: (field: ServerField) => void;
  onClearAllSavedPasswords?: () => Promise<void>;
  onResetDefaults?: () => void;
  onBack: () => void;
}
