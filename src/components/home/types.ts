import type { ReactNode, Ref } from 'react';
import type { ConnectFormModel } from '../../hooks/useConnectForm';
import type { SavedDevice } from '../../lib/devices';
import type { SavedPasswordKeys, SavedPasswordMap } from '../../lib/passwords';

export interface HomeViewProps {
  model: ConnectFormModel;
  legacyNotice?: ReactNode;
  isDesktop: boolean;
  devices: SavedDevice[];
  savedPasswords: SavedPasswordKeys | SavedPasswordMap;
  onLockScreen?: () => void;
  settingsButton: Ref<HTMLButtonElement>;
  onOpenSettings: () => void;
  onClose: () => void;
  onToggleFavorite: (key: string) => void;
  onRenameDevice?: (key: string, alias: string) => void;
  onClearSavedPassword: (deviceKey: string) => void;
  onRemoveDevice: (key: string) => void;
}
