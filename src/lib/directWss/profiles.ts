import { checkPort, RENDEZVOUS_PORT } from '../../../shared/serverAddress';
import { deviceKeyFor } from '../devices';
import { parseDirectWssEndpoints } from './endpoints';

interface ServerIdentity {
  idServer?: string;
  serverKey?: string;
}

export interface WssProfiles {
  addresses: Readonly<Record<string, string>>;
  /** Before profiles, a saved password for this server might have belonged to either route. */
  legacyServer?: string;
}

export function serverIdentity({ idServer, serverKey }: ServerIdentity): string {
  const { host, port } = checkPort(idServer ?? '', RENDEZVOUS_PORT);
  return JSON.stringify([host.toLowerCase(), port, serverKey?.trim() ?? '']);
}

export function wssForServer(profiles: WssProfiles | undefined, server: ServerIdentity): string {
  return profiles?.addresses[serverIdentity(server)] ?? '';
}

/** Keep favorites and history stable, but scope credentials to the selected route. */
export function passwordKeyFor(target: Parameters<typeof deviceKeyFor>[0], profiles?: WssProfiles): string {
  const key = deviceKeyFor(target);
  if (target.mode !== 'id' || !profiles) return key;
  const address = wssForServer(profiles, target);
  if (address) return key + ':wss:' + address;
  return profiles.legacyServer === serverIdentity(target) ? key + ':gateway' : key;
}

export function setServerWss(profiles: WssProfiles, server: ServerIdentity, address: string): WssProfiles {
  const addresses = { ...profiles.addresses };
  const key = serverIdentity(server);
  // Retain an invalid explicit value for correction. Treating it as empty would select the gateway.
  if (address.trim()) addresses[key] = parseDirectWssEndpoints(address)?.base ?? address.trim();
  else delete addresses[key];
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
