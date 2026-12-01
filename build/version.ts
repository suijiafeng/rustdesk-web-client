import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

type BuildEnvironment = Readonly<Record<string, string | undefined>>;

export function resolveBuildVersion(
  baseVersion: string,
  env: BuildEnvironment,
  readCheckout: () => string | undefined,
): string {
  const shortSha = (candidate: string | undefined) => {
    const sha = candidate?.trim();
    return sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha) ? sha.slice(0, 12).toLowerCase() : undefined;
  };
  const sha = shortSha(env.RUSTDESK_BUILD_SHA) || shortSha(env.RENDER_GIT_COMMIT)
    || shortSha(env.GITHUB_SHA) || shortSha(readCheckout());
  if (!sha) return baseVersion;
  return `${baseVersion}${baseVersion.includes('+') ? '.' : '+'}g${sha}`;
}

export function readCheckoutSha(root: string): string | undefined {
  if (!existsSync(path.join(root, '.git'))) return undefined;
  try {
    return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    });
  } catch {
    return undefined;
  }
}
