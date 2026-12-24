import { deviceKeyFor } from '../devices';
import { canonicalProfileKey, serverParts, type ServerIdentity } from '../serverIdentity';
import { parseDirectWssEndpoints } from './endpoints';

export interface WssProfiles {
  addresses: Readonly<Record<string, string>>;
  /** Before profiles, a saved password for this server might have belonged to either route. */
  legacyServer?: string;
}

export function serverIdentity(server: ServerIdentity): string {
  return JSON.stringify(serverParts(server));
}

// Keep the original bindings until the user explicitly replaces them. A conflict
// must be nonempty and invalid so it can never select the gateway or a proxy.
export const WSS_PROFILE_CONFLICT = 'wss://<conflict>';

export function wssAddressesFor(profiles: WssProfiles | undefined, key: string): string[] {
  if (!profiles) return [];
  const matches = new Set<string>();
  for (const [stored, address] of Object.entries(profiles.addresses)) {
    if (stored === key || canonicalProfileKey(stored) === key) matches.add(address);
  }
  return [...matches];
}

export function wssForServer(profiles: WssProfiles | undefined, server: ServerIdentity): string {
  const addresses = wssAddressesFor(profiles, serverIdentity(server));
  return addresses.length > 1 ? WSS_PROFILE_CONFLICT : addresses[0] ?? '';
}

/** Keep favorites and history stable, but scope credentials to the selected route. */
export function passwordKeyFor(target: Parameters<typeof deviceKeyFor>[0], profiles?: WssProfiles): string {
  const key = deviceKeyFor(target);
  if (target.mode !== 'id' || !profiles) return key;
  const address = wssForServer(profiles, target);
  if (address) return key + ':wss:' + address;
  return profiles.legacyServer && canonicalProfileKey(profiles.legacyServer) === serverIdentity(target)
    ? key + ':gateway' : key;
}

export function setServerWss(profiles: WssProfiles, server: ServerIdentity, address: string): WssProfiles {
  const addresses = { ...profiles.addresses };
  const key = serverIdentity(server);
  for (const stored of Object.keys(addresses)) {
    if (canonicalProfileKey(stored) === key) delete addresses[stored];
  }
  // Retain an invalid explicit value for correction. Treating it as empty would select the gateway.
  if (address.trim()) addresses[key] = parseDirectWssEndpoints(address)?.base ?? address.trim();
  return { ...profiles, addresses };
}

export function loadWssProfiles(prefs: ServerIdentity & { directWssUrl?: string; directWssProfiles?: WssProfiles }): WssProfiles {
  const saved = prefs.directWssProfiles;
  if (saved?.addresses && typeof saved.addresses === 'object') {
    const addresses = Object.fromEntries(Object.entries(saved.addresses).filter(([, address]) => typeof address === 'string'));
    return { addresses, legacyServer: typeof saved.legacyServer === 'string' ? saved.legacyServer : undefined };
  }
  if (typeof prefs.directWssUrl !== 'string' || !prefs.directWssUrl.trim() || typeof prefs.idServer !== 'string') {
    return { addresses: {} };
  }
  const server = { idServer: prefs.idServer, serverKey: typeof prefs.serverKey === 'string' ? prefs.serverKey : '' };
  return setServerWss({ addresses: {}, legacyServer: serverIdentity(server) }, server, prefs.directWssUrl);
}
