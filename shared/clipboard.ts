import { decompress } from 'fzstd';
import { MAX_CLIPBOARD_BYTES } from './clipboardLimits.ts';
import { zstdFrameSize } from './compression.ts';
import { ClipboardFormatValues } from './protos.ts';
import type { HostMessage } from './protoTypes.ts';

export { MAX_CLIPBOARD_BYTES };

export function decodeClipboard(clip: HostMessage['clipboard']): string | null {
  if (!clip || (clip.format ?? ClipboardFormatValues.Text) !== ClipboardFormatValues.Text) return null;
  let bytes = clip.content ?? new Uint8Array();
  if (bytes.byteLength > MAX_CLIPBOARD_BYTES) return null;
  try {
    if (clip.compress) {
      const size = zstdFrameSize(bytes, MAX_CLIPBOARD_BYTES);
      if (size === null) return null;
      bytes = decompress(bytes, new Uint8Array(size));
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
