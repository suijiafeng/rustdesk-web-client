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

export interface RemoteBreadcrumb {
  label: string;
  path: string;
  isRoot?: boolean;
}

export function remoteParent(path: string, windows: boolean): string | null {
  if (!path || path === '/') return null;
  if (!windows) return path.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';
  const clean = path.replace(/\//g, '\\').replace(/\\+$/, '');
  if (/^[a-z]:$/i.test(clean) || /^\\\\[^\\]+\\[^\\]+$/.test(clean)) return '/';
  const parent = clean.slice(0, clean.lastIndexOf('\\'));
  return /^[a-z]:$/i.test(parent) ? parent + '\\' : parent || '/';
}

export function remoteBreadcrumbs(path: string, windows: boolean): RemoteBreadcrumb[] {
  if (!path) return [];
  if (path === '/') return [{ label: '/', path: '/', isRoot: true }];

  if (!windows) {
    const trimmed = path.replace(/\/+$/, '');
    if (!trimmed) return [{ label: '/', path: '/', isRoot: true }];
    const parts = trimmed.split('/').filter(Boolean);
    const crumbs: RemoteBreadcrumb[] = [{ label: '/', path: '/', isRoot: true }];
    let acc = '';
    for (const part of parts) {
      acc += '/' + part;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  const normalized = path.replace(/\//g, '\\').replace(/\\+$/, '');
  const crumbs: RemoteBreadcrumb[] = [{ label: '/', path: '/', isRoot: true }];

  const uncMatch = /^(\\\\[^\\]+\\[^\\]+)(.*)$/.exec(normalized);
  if (uncMatch) {
    const shareRoot = uncMatch[1];
    crumbs.push({ label: shareRoot, path: shareRoot });
    const rest = uncMatch[2].split('\\').filter(Boolean);
    let acc = shareRoot;
    for (const part of rest) {
      acc += '\\' + part;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  const driveMatch = /^([A-Za-z]:)(.*)$/.exec(normalized);
  if (driveMatch) {
    const drive = driveMatch[1];
    const drivePath = drive + '\\';
    crumbs.push({ label: drive, path: drivePath });
    const rest = driveMatch[2].split('\\').filter(Boolean);
    let acc = drive;
    for (const part of rest) {
      acc += '\\' + part;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  crumbs.push({ label: normalized, path: normalized });
  return crumbs;
}
