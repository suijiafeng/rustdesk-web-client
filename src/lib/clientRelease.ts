import { fetchGatewayStatus } from './gatewayAuth';

export interface ClientRelease {
  build: string;
  version: string;
  builtAt?: number;
}

export function parseRelease(release: Partial<ClientRelease> | null): ClientRelease {
  if (typeof release?.build !== 'string' || !/^[\w-]{8,64}$/.test(release.build) ||
      typeof release.version !== 'string' || release.version.length > 64 ||
      !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(release.version) ||
      (release.builtAt !== undefined && (!Number.isSafeInteger(release.builtAt) || release.builtAt <= 0))) {
    throw new Error('Invalid client version');
  }
  return { build: release.build, version: release.version, ...(release.builtAt && { builtAt: release.builtAt }) };
}

// Entry hashes identify builds but have no ordering. Compare version numbers first,
// then the build time shared by the page, manifest and worker for rebuilds.
export function isNewer(candidate: ClientRelease, current: ClientRelease) {
  if (candidate.build === current.build) return false;
  const version = (value: string) => value.split('+')[0].split(/[.-]/, 4);
  const a = version(candidate.version);
  const b = version(current.version);
  for (let i = 0; i < 3; i++) {
    if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  }
  if (Boolean(a[3]) !== Boolean(b[3])) return !a[3];
  return (candidate.builtAt ?? 0) > (current.builtAt ?? 0);
}

export async function fetchClientRelease(): Promise<ClientRelease> {
  const response = await fetch(`/version.json?_rd_check=${Date.now()}`, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error('Client version check failed');
  // A static host may return index.html for a missing file.
  return parseRelease(await response.json());
}

// Share the startup POST with useGatewayHealth without consuming its body. On
// gateway deployments subsequent POSTs bypass proxies that cache even unique GETs.
export function createReleaseProbe(startup = window.__rdStartupHealth?.response) {
  let gateway = Boolean(startup);
  return async (): Promise<{ originBuild?: string; release: ClientRelease }> => {
    let originBuild;
    if (gateway) {
      const initial = startup;
      startup = undefined;
      try {
        const response = initial ? await initial : await fetchGatewayStatus('/api/health', AbortSignal.timeout(5_000));
        const build = response?.ok && response.headers.get('X-RustDesk-Client');
        if (build && /^[\w-]{8,64}$/.test(build)) {
          originBuild = build;
          const version = response.headers.get('X-RustDesk-Client-Version');
          if (version) {
            const builtAt = Number(response.headers.get('X-RustDesk-Client-Time'));
            return { originBuild: build, release: parseRelease({ build, version, builtAt }) };
          }
        } else if (response && (response.ok || [403, 404, 405].includes(response.status))) gateway = false;
      } catch {
        // A temporarily unreachable gateway must not disable static checks.
      }
    }
    // Older gateways can still confirm the entry hash of a static release.
    return { originBuild, release: await fetchClientRelease() };
  };
}
