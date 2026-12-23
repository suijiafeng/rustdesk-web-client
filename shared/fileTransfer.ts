import { Buffer } from 'buffer';
import { decompress } from 'fzstd';
import { zstdFrameSize } from './compression.ts';
import type { DecodedHostMessage, HostMessage } from './protoTypes.ts';
import { isValidRemotePath } from './remoteFilePaths.ts';

export const FILE_BLOCK_BYTES = 128 * 1024;
// Despite its name, RustDesk seeks to offset_blk as a uint32 byte position.
export const MAX_RESUME_OFFSET = 0xffffffff;
export const RESUME_OVERLAP_BYTES = 64 * 1024;

export interface RemoteFileEntry {
  name: string;
  kind: 'file' | 'directory' | 'link' | 'drive';
  size: number;
  modified: number;
  hidden: boolean;
}

export type FileTransferCommand = { type: 'fileCommand' } & (
  | { action: 'list'; path: string; includeHidden?: boolean }
  | { action: 'download'; id: number; path: string }
  | { action: 'upload'; id: number; path: string; size: number; modified: number }
  | { action: 'confirm'; id: number; skip: boolean; offset?: number }
  | { action: 'block'; id: number; offset: number; data: string | Uint8Array }
  | { action: 'finish' | 'cancel'; id: number }
);

export type FileTransferEvent = { type: 'fileEvent' } & (
  | { action: 'directory'; id: number; path: string; entries: RemoteFileEntry[] }
  | { action: 'block'; id: number; fileNum: number; data: string }
  | { action: 'digest'; id: number; fileNum: number; size: number; modified: number; upload: boolean }
  | { action: 'confirm'; id: number; fileNum: number; skip: boolean }
  | { action: 'done'; id: number; fileNum: number }
  | { action: 'error'; id: number; fileNum: number; message: string }
  | { action: 'ack'; id: number; offset: number }
);

function requireInteger(value: number, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid file transfer ${label}.`);
  return value;
}

const COMMAND_FIELDS: Record<FileTransferCommand['action'], readonly string[]> = {
  list: ['path', 'includeHidden'],
  download: ['id', 'path'],
  upload: ['id', 'path', 'size', 'modified'],
  confirm: ['id', 'skip', 'offset'],
  block: ['id', 'offset', 'data'],
  finish: ['id'],
  cancel: ['id'],
};

// An empty block is the native EOF marker. Callers decide when EOF is valid.
export function decodeFileBlock(data: unknown): Buffer | null {
  if (typeof data !== 'string' || data.length > 4 * Math.ceil(FILE_BLOCK_BYTES / 3)) return null;
  if (data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return null;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > FILE_BLOCK_BYTES) return null;
  // Only the final quartet can have noncanonical padding bits.
  if (data.endsWith('=')) {
    const tail = bytes.subarray(bytes.length - (data.endsWith('==') ? 1 : 2));
    if (tail.toString('base64') !== data.slice(-4)) return null;
  }
  return bytes;
}

export function fileCommandMessages(command: FileTransferCommand, platform?: string): HostMessage[] {
  if (command?.type !== 'fileCommand' || typeof command.action !== 'string' || !Object.hasOwn(COMMAND_FIELDS, command.action)) {
    throw new Error('Unknown file transfer command.');
  }
  const fields = COMMAND_FIELDS[command.action];
  if (Object.keys(command).some(key => key !== 'type' && key !== 'action' && !fields.includes(key))) {
    throw new Error('Invalid file transfer command fields.');
  }
  if ((command.action === 'list' || command.action === 'download' || command.action === 'upload') &&
      !isValidRemotePath(command.path, platform, command.action === 'list')) {
    throw new Error('Invalid remote file path.');
  }
  if (command.action === 'list') {
    if (command.includeHidden !== undefined && typeof command.includeHidden !== 'boolean') {
      throw new Error('Invalid hidden file option.');
    }
    return [{ file_action: { read_dir: { path: command.path, include_hidden: command.includeHidden === true } } }];
  }
  const id = requireInteger(command.id, 'job ID', 1, 0x7fffffff);
  switch (command.action) {
    case 'download':
      return [{ file_action: { send: { id, path: command.path } } }];
    case 'upload': {
      const path = command.path;
      const size = requireInteger(command.size, 'size');
      const modified = requireInteger(command.modified, 'modification time');
      // For an individual file RustDesk uses the full destination path and an
      // empty relative entry name. Wait for the host's digest decision before writing.
      return [
        { file_action: { receive: { id, path, total_size: size, files: [{ entry_type: 4, size, modified_time: modified }] } } },
        { file_response: { digest: { id, file_size: size, last_modified: modified } } },
      ];
    }
    case 'confirm': {
      if (typeof command.skip !== 'boolean') throw new Error('Invalid file transfer confirmation.');
      const offset = command.offset === undefined ? 0 : requireInteger(command.offset, 'download offset', 0, MAX_RESUME_OFFSET);
      if (command.skip && offset) throw new Error('Skipped files cannot have a download offset.');
      return [{ file_action: { send_confirm: command.skip ? { id, skip: true } : { id, offset_blk: offset } } }];
    }
    case 'block': {
      requireInteger(command.offset, 'block offset');
      const data = command.data instanceof Uint8Array ? command.data : decodeFileBlock(command.data);
      if (!data?.length || data.length > FILE_BLOCK_BYTES) throw new Error('Invalid file block.');
      requireInteger(command.offset + data.length, 'block end');
      return [{ file_response: { block: { id, data } } }];
    }
    case 'finish':
      // The empty EOF block also creates an empty destination file.
      return [{ file_response: { block: { id } } }, { file_response: { done: { id, file_num: 1 } } }];
    case 'cancel':
      return [{ file_action: { cancel: { id } } }];
    default:
      throw new Error('Unknown file transfer command.');
  }
}

function sizeField(value: string | undefined): number {
  return requireInteger(Number(value ?? 0), 'metadata');
}

export class InvalidFileBlock extends Error {
  constructor(readonly id: number, message: string) {
    super(message);
  }
}

function blockBytes(id: number, data: Uint8Array, compressed: boolean): Uint8Array {
  if (data.length > FILE_BLOCK_BYTES) throw new InvalidFileBlock(id, 'Remote file block exceeds the protocol limit.');
  if (!compressed) return data;
  const size = zstdFrameSize(data, FILE_BLOCK_BYTES);
  if (size === null) throw new InvalidFileBlock(id, 'Invalid compressed file block.');
  try {
    return decompress(data, new Uint8Array(size));
  } catch {
    throw new InvalidFileBlock(id, 'Invalid compressed file block.');
  }
}

export type NativeFileBlock = Omit<Extract<FileTransferEvent, { action: 'block' }>, 'data'> & { data: Uint8Array };
export type FileBlockHandler = (block: NativeFileBlock) => void | Promise<void>;

export function decodeFileEvent(message: DecodedHostMessage, onBlock?: FileBlockHandler): FileTransferEvent | null {
  const confirm = message.file_action?.send_confirm;
  if (confirm) {
    if (confirm.offset_blk !== 0 && typeof confirm.skip !== 'boolean') throw new Error('Unsupported file transfer confirmation.');
    return { type: 'fileEvent', action: 'confirm', id: confirm.id ?? 0, fileNum: confirm.file_num ?? 0, skip: confirm.skip === true };
  }
  const r = message.file_response;
  if (!r) return null;
  if (r.dir) {
    const entries: RemoteFileEntry[] = (r.dir.entries ?? []).map(entry => {
      const type = entry.entry_type ?? 0;
      return {
        name: entry.name ?? '',
        kind: type === 0 ? 'directory' : type === 3 ? 'drive' : type === 4 ? 'file' : 'link',
        size: sizeField(entry.size), modified: sizeField(entry.modified_time), hidden: entry.is_hidden === true,
      };
    });
    return { type: 'fileEvent', action: 'directory', id: r.dir.id ?? 0, path: r.dir.path ?? '', entries };
  }
  if (r.error) {
    return { type: 'fileEvent', action: 'error', id: r.error.id ?? 0, fileNum: r.error.file_num ?? 0,
      message: r.error.error || 'Remote file operation failed.' };
  }
  if (r.done) return { type: 'fileEvent', action: 'done', id: r.done.id ?? 0, fileNum: r.done.file_num ?? 0 };
  if (r.digest) {
    return { type: 'fileEvent', action: 'digest', id: r.digest.id ?? 0, fileNum: r.digest.file_num ?? 0,
      size: sizeField(r.digest.file_size), modified: sizeField(r.digest.last_modified), upload: r.digest.is_upload === true };
  }
  if (r.block) {
    const { id = 0, file_num: fileNum = 0 } = r.block;
    if (id <= 0) return null;
    if (fileNum < 0) return { type: 'fileEvent', action: 'error', id, fileNum: 0, message: 'Invalid file number.' };
    const data = blockBytes(id, r.block.data ?? new Uint8Array(), r.block.compressed === true);
    const block = { type: 'fileEvent', action: 'block', id, fileNum } as const;
    if (onBlock) {
      onBlock({ ...block, data });
      return null;
    }
    return { ...block,
      data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64') };
  }
  return null;
}
