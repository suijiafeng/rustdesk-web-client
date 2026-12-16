import type { FileTransferEvent, RemoteFileEntry } from '../../shared/fileTransfer';
import type { TransferEntry } from './fileTransferTypes';
import { remoteBreadcrumbs, remoteChild, remoteParent, safeFileName, type RemoteBreadcrumb } from './remoteFilePaths';

type DirectoryEvent = Extract<FileTransferEvent, { action: 'directory' }>;

export class RemoteFileDirectory {
  readonly path: string;
  readonly entries: TransferEntry[] = [];
  readonly parent: string | null;
  readonly breadcrumbs: readonly RemoteBreadcrumb[];
  readonly writableLocation: boolean;
  private readonly windows: boolean;
  private readonly mac: boolean;
  private readonly listing: RemoteFileEntry[];

  constructor(platform: string, event: DirectoryEvent) {
    if (!Array.isArray(event.entries) || typeof event.path !== 'string') throw new Error('Invalid directory');
    this.windows = /windows/i.test(platform);
    this.mac = /mac|darwin|ios/i.test(platform);
    // Some directory replies spell the drive root as "D:". Never send a drive-relative request.
    const path = this.windows && !event.path ? '/' : event.path;
    this.path = this.windows && /^[A-Za-z]:$/.test(path) ? path + '\\' : path;
    this.parent = remoteParent(this.path, this.windows);
    this.breadcrumbs = remoteBreadcrumbs(this.path, this.windows);
    this.writableLocation = !!this.path && !(this.windows && this.path === '/');
    this.listing = event.entries;
    for (const entry of this.listing) {
      if (!entry || typeof entry.name !== 'string' || !Number.isSafeInteger(entry.size) || entry.size < 0) {
        throw new Error('Invalid directory entry');
      }
      if (entry.hidden || !this.child(entry.name)) continue;
      if (entry.kind === 'directory' || entry.kind === 'drive' || entry.kind === 'file') {
        this.entries.push({ name: entry.name, size: entry.size, kind: entry.kind === 'file' ? 'file' : 'directory' });
      }
    }
  }

  acceptsName(name: string) { return safeFileName(name, this.windows); }
  child(name: string) { return remoteChild(this.path, name, this.windows); }

  hasAncestor(targetPath: string): boolean {
    if (this.breadcrumbs.length < 2) return false;
    for (let i = 0; i < this.breadcrumbs.length - 1; i += 1) {
      if (this.breadcrumbs[i].path === targetPath) return true;
    }
    return false;
  }

  private folded(name: string) {
    if (this.mac) return name.normalize('NFC');
    return this.windows ? name.toLowerCase() : name;
  }

  samePath(other: string) {
    // A listing may collapse internal separators. Keep a leading UNC prefix distinct.
    const normalize = (path: string) => (this.windows ? path.replaceAll('\\', '/') : path)
      .replace(/([^/])\/{2,}/g, '$1/').replace(/\/+$/, '');
    return this.folded(normalize(this.path)) === this.folded(normalize(other));
  }

  containsName(name: string) {
    const fold = (value: string) => this.mac ? this.folded(value).toLowerCase() : this.folded(value);
    return this.listing.some(entry => fold(entry.name) === fold(name));
  }

  confirmsFile(name: string, size: number) {
    const exact = this.listing.find(entry => entry.name === name);
    const matches = exact ? [exact] : this.listing.filter(entry => this.folded(entry.name) === this.folded(name));
    return matches.length === 1 && matches[0].kind === 'file' && matches[0].size === size;
  }
}
