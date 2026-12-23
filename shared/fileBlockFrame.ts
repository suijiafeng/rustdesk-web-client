import { FILE_BLOCK_BYTES, type FileTransferCommand, type NativeFileBlock } from './fileTransfer.ts';

type UploadBlock = Extract<FileTransferCommand, { action: 'block' }> & { data: Uint8Array };

// RDU1 / RDD1, job ID, byte offset (upload) or file number (download), then raw bytes.
const UPLOAD = 0x31554452;
const DOWNLOAD = 0x31444452;
const HEADER_BYTES = 16;

export function encodeFileBlockFrame(block: UploadBlock | NativeFileBlock): Uint8Array<ArrayBuffer> {
  const upload = block.type === 'fileCommand';
  const value = upload ? block.offset : block.fileNum;
  validate(block.id, value, block.data.length, upload);
  const frame = new Uint8Array(HEADER_BYTES + block.data.length);
  const view = new DataView(frame.buffer);
  view.setUint32(0, upload ? UPLOAD : DOWNLOAD, true);
  view.setUint32(4, block.id, true);
  view.setBigUint64(8, BigInt(value), true);
  frame.set(block.data, HEADER_BYTES);
  return frame;
}

function validate(id: number, value: number, length: number, upload: boolean) {
  if (!Number.isInteger(id) || id < 1 || id > 0x7fffffff || !Number.isSafeInteger(value) || value < 0 ||
      length > FILE_BLOCK_BYTES || (upload ? !length || !Number.isSafeInteger(value + length) : value > 0x7fffffff)) {
    throw new Error('Invalid file block');
  }
}

export function decodeFileBlockFrame(frame: Uint8Array, direction: 'upload'): UploadBlock;
export function decodeFileBlockFrame(frame: Uint8Array, direction: 'download'): NativeFileBlock;
export function decodeFileBlockFrame(frame: Uint8Array, direction: 'upload' | 'download'): UploadBlock | NativeFileBlock {
  const upload = direction === 'upload';
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (frame.length < HEADER_BYTES || view.getUint32(0, true) !== (upload ? UPLOAD : DOWNLOAD)) {
    throw new Error('Unexpected file frame');
  }
  const id = view.getUint32(4, true);
  const value = Number(view.getBigUint64(8, true));
  const data = frame.subarray(HEADER_BYTES);
  validate(id, value, data.length, upload);
  return upload
    ? { type: 'fileCommand', action: 'block', id, offset: value, data }
    : { type: 'fileEvent', action: 'block', id, fileNum: value, data };
}
