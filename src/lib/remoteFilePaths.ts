import { MAX_REMOTE_PATH_LENGTH, safeFileName } from '../../shared/remoteFilePaths.ts';

export { safeFileName };

export function remoteChild(path: string, name: string, windows: boolean): string | null {
  if (windows && (path === '/' || path === '')) {
    return /^[A-Za-z]:[\\/]?$/.test(name) ? name.slice(0, 2) + '\\' : null;
  }
  if (!safeFileName(name, windows) || !path) return null;
  const child = windows ? path.replace(/[\\/]+$/, '') + '\\' + name : path.replace(/\/+$/, '') + '/' + name;
  return child.length <= MAX_REMOTE_PATH_LENGTH ? child : null;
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
  if (/^[a-z]:$/i.test(clean) || /^\\\\[^\\]+\\+[^\\]+$/.test(clean)) return '/';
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

  const uncMatch = /^(\\\\[^\\]+\\+[^\\]+)(.*)$/.exec(normalized);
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
