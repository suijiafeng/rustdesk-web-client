// Mirrors Vite's server.fs.deny defaults. A configured list replaces them, so always start from these.
export const VITE_DEFAULT_FS_DENY = [
  '.env',
  '.env.*',
  '*.{crt,pem,key,p12,pfx,cer,der}',
  '.npmrc',
  '.yarnrc.yml',
  '**/.git/**',
] as const;

export const PRIVATE_DATA_FS_DENY = ['.data', '**/.data/**'] as const;

export function devFsDeny(extra: readonly string[] = []): string[] {
  return [...new Set([...VITE_DEFAULT_FS_DENY, ...PRIVATE_DATA_FS_DENY, ...extra])];
}
