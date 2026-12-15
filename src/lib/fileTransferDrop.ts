export interface DataTransferItemLike {
  kind?: string;
  getAsFile?: () => File | null;
  webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
}

export interface DataTransferLike {
  types?: ArrayLike<string>;
  items?: ArrayLike<DataTransferItemLike>;
  files?: ArrayLike<File>;
}

export function hasDraggedFiles(dataTransfer: Pick<DataTransferLike, 'types'> | null | undefined): boolean {
  if (!dataTransfer?.types) return false;
  for (let i = 0; i < dataTransfer.types.length; i += 1) {
    if (dataTransfer.types[i] === 'Files') return true;
  }
  return false;
}

export interface FileDrop {
  files: readonly File[];
  skippedDirectories: number;
}

export function extractDroppedFiles(dataTransfer: DataTransferLike | null | undefined): FileDrop {
  if (!dataTransfer) return { files: [], skippedDirectories: 0 };

  if (dataTransfer.items && dataTransfer.items.length > 0) {
    const files: File[] = [];
    let skippedDirectories = 0;
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i];
      if (!item || (item.kind && item.kind !== 'file')) continue;
      const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      if (entry?.isDirectory) {
        skippedDirectories += 1;
        continue;
      }
      const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
      if (file) files.push(file);
    }
    return { files, skippedDirectories };
  }

  const files: File[] = [];
  if (dataTransfer.files) {
    for (let i = 0; i < dataTransfer.files.length; i += 1) {
      const file = dataTransfer.files[i];
      if (file) files.push(file);
    }
  }
  return { files, skippedDirectories: 0 };
}
