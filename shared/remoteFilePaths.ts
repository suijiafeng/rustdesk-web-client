export const MAX_REMOTE_PATH_LENGTH = 32767;

export function safeFileName(name: string, windows: boolean): boolean {
  if (!name || name.length > MAX_REMOTE_PATH_LENGTH || name === '.' || name === '..' ||
      /[\/\p{Cc}\p{Cs}]/u.test(name)) return false;
  if (!windows) return true;
  if (/[\\<>:"|?*]|[. ]$/.test(name)) return false;
  return !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(name);
}

/** Check remote path components without rewriting the host's spelling on the wire. */
export function isValidRemotePath(value: unknown, platform: string | null | undefined, directory: boolean): value is string {
  if (typeof value !== 'string' || value.length > MAX_REMOTE_PATH_LENGTH) return false;
  // An empty directory requests the user's home. Windows lists drives under "/".
  if (value === '' || value === '/') return directory;
  const windows = platform ? /windows/i.test(platform) : /^(?:[A-Za-z]:|\\|\/\/)/.test(value);
  const path = windows ? value.replaceAll('\\', '/') : value;
  const drive = windows && /^[A-Za-z]:\//.test(path);
  const unc = windows && path.startsWith('//');
  if (windows ? (!drive && !unc) : !path.startsWith('/')) return false;
  if (!directory && path.endsWith('/')) return false;
  if (unc && path[2] === '/') return false;
  // Hosts may retain repeated separators. Never discard an empty file name or UNC host.
  const parts = path.slice(drive ? 3 : unc ? 2 : 1).split('/').filter(Boolean);
  // A UNC root consists of a host and a share, neither of which is a file.
  if (unc && parts.length < (directory ? 2 : 3)) return false;
  return parts.every(part => safeFileName(part, windows));
}
