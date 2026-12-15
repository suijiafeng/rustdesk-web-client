import { MAX_CLIPBOARD_IMAGE_BYTES } from '../../shared/clipboardLimits';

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

const GENERIC_CLIPBOARD_IMAGE_NAME = /^(?:image|clipboard)\.(?:png|jpe?g|webp|gif|bmp)$/i;

function hasDataType(dataTransfer: Pick<DataTransferLike, 'types'> | null | undefined, target: string): boolean {
  if (!dataTransfer?.types) return false;
  for (let i = 0; i < dataTransfer.types.length; i += 1) {
    if (dataTransfer.types[i] === target) return true;
  }
  return false;
}

export function hasDraggedFiles(dataTransfer: Pick<DataTransferLike, 'types'> | null | undefined): boolean {
  return hasDataType(dataTransfer, 'Files');
}

export interface FileDrop {
  files: readonly File[];
  skippedDirectories: number;
}

export interface ExtractPastedFilesOptions {
  /** Keep a single browser-copied screenshot/image on the image clipboard path when sync is active. */
  preferImageClipboard?: boolean;
  maxClipboardImageBytes?: number;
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

export function extractPastedFiles(
  clipboardData: DataTransferLike | null | undefined,
  options?: ExtractPastedFilesOptions,
): FileDrop {
  const result = extractDroppedFiles(clipboardData);
  if (!options?.preferImageClipboard || result.skippedDirectories > 0 || result.files.length !== 1) {
    return result;
  }
  const [file] = result.files;
  const maxImageBytes = options.maxClipboardImageBytes ?? MAX_CLIPBOARD_IMAGE_BYTES;
  if (!file.type.startsWith('image/') || file.size > maxImageBytes) {
    return result;
  }
  const isGenericImage = !file.name || GENERIC_CLIPBOARD_IMAGE_NAME.test(file.name);
  if (isGenericImage || hasDataType(clipboardData, 'text/html')) {
    return { files: [], skippedDirectories: 0 };
  }
  return result;
}
