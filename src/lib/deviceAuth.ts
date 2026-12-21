import type { Dispatch, SetStateAction } from 'react';
import { deviceKeyFor, upsertRecentDevice, type ConnectionTarget, type SavedDevice } from './devices';
import { passwordKeyFor, wssForServer, type WssProfiles } from './directWss/profiles';
import type { PeerMessage } from './protocol';

const DEFAULT_DIRECT_PORT = '21118';

export function normalizeAuthenticatedTarget(target: ConnectionTarget): ConnectionTarget {
  if (target.mode === 'direct') {
    return {
      mode: 'direct',
      host: target.host?.trim(),
      port: target.port?.trim() || DEFAULT_DIRECT_PORT,
    };
  }
  return {
    mode: 'id',
    peerId: target.peerId?.trim(),
    idServer: target.idServer?.trim(),
    relayServer: target.relayServer?.trim(),
    serverKey: target.serverKey?.trim(),
    forceRelay: target.forceRelay,
  };
}

export interface AuthenticatedDeviceEffects {
  setDevices: Dispatch<SetStateAction<SavedDevice[]>>;
  setGatewayTokenRejected: Dispatch<SetStateAction<boolean>>;
  setGatewayAuthenticated: Dispatch<SetStateAction<boolean>>;
  rememberDevicePassword: (key: string, password: string) => void;
  clearSavedPassword: (key: string, rejectedPassword?: string) => void;
  onPeerSaved?: (deviceKey: string) => void;
}

export interface RecordAuthenticatedDeviceOptions {
  target: ConnectionTarget;
  directWssProfiles?: WssProfiles;
  directWssUrl?: string;
  password?: string;
  passwordKey?: string;
  remember?: boolean;
  peer?: Partial<Pick<PeerMessage, 'hostname' | 'platform'>>;
  /** When false, only saves peer metadata without touching gateway auth or password state. */
  authenticated?: boolean;
  now?: number;
}

/**
 * Shared post-authentication rule for both desktop sessions and standalone file transfers.
 * Keeps target normalization, device history keys, route-scoped password keys, gateway auth
 * flags, and password save/clear semantics consistent across every entry point.
 */
export function recordAuthenticatedDevice(
  options: RecordAuthenticatedDeviceOptions,
  effects: AuthenticatedDeviceEffects,
): { target: ConnectionTarget; deviceKey: string; passwordKey: string } {
  const target = normalizeAuthenticatedTarget(options.target);
  const deviceKey = deviceKeyFor(target);
  const passwordKey = options.passwordKey ?? passwordKeyFor(target, options.directWssProfiles);
  const directWssUrl = (
    options.directWssUrl ?? (target.mode === 'id' ? wssForServer(options.directWssProfiles, target) : '')
  ).trim();
  if (options.peer) {
    const hostname = options.peer.hostname || '';
    const platform = options.peer.platform || '';
    effects.setDevices((previous) =>
      upsertRecentDevice(previous, { ...target, hostname, platform }, options.now ?? Date.now()),
    );
    effects.onPeerSaved?.(deviceKey);
  }
  if (options.authenticated !== false) {
    if (!directWssUrl) {
      effects.setGatewayTokenRejected(false);
      effects.setGatewayAuthenticated(true);
    }
    if (options.remember && options.password) {
      effects.rememberDevicePassword(passwordKey, options.password);
    } else if (options.remember === false) {
      effects.clearSavedPassword(passwordKey);
    }
  }
  return { target, deviceKey, passwordKey };
}
