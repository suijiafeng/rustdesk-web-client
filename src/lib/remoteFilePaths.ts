// Paths refer to the remote host. Windows exposes drive letters under a virtual "/" directory.
export function safeFileName(name: string, windows: boolean): boolean {
  if (!name || name === '.' || name === '..' || /[\/\x00-\x1f]/.test(name)) return false;
  if (!windows) return true;
  if (/[\\<>:"|?*]|[. ]$/.test(name)) return false;
  const stem = name.split('.', 1)[0].replace(/ +$/, '');
  return !/^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i.test(stem);
}

export function remoteChild(path: string, name: string, windows: boolean): string | null {
  if (windows && (path === '/' || path === '')) {
    return /^[A-Za-z]:[\\/]?$/.test(name) ? name.slice(0, 2) + '\\' : null;
  }
  if (!safeFileName(name, windows) || !path) return null;
  return windows ? path.replace(/[\\/]+$/, '') + '\\' + name : path.replace(/\/+$/, '') + '/' + name;
}

export function remoteParent(path: string, windows: boolean): string | null {
  if (!path || path === '/') return null;
  if (!windows) return path.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';
  const clean = path.replace(/\//g, '\\').replace(/\\+$/, '');
  if (/^[a-z]:$/i.test(clean) || /^\\\\[^\\]+\\[^\\]+$/.test(clean)) return '/';
  const parent = clean.slice(0, clean.lastIndexOf('\\'));
  return /^[a-z]:$/i.test(parent) ? parent + '\\' : parent || '/';
}
