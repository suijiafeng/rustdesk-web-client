export const MAX_CLIPBOARD_BYTES = 256 * 1024;
const TEXT_ENCODER = new TextEncoder();

export function clipboardTextError(value: unknown): 'clipInvalidText' | 'clipTooLarge' | null {
  if (typeof value !== 'string') return 'clipInvalidText';
  if (value.length > MAX_CLIPBOARD_BYTES) return 'clipTooLarge';
  if (/[\0\p{Cs}]/u.test(value)) return 'clipInvalidText';
  // Each UTF-16 code unit costs at most three UTF-8 bytes. Only encode near the limit.
  if (value.length * 3 > MAX_CLIPBOARD_BYTES && TEXT_ENCODER.encode(value).byteLength > MAX_CLIPBOARD_BYTES) {
    return 'clipTooLarge';
  }
  return null;
}

export function isValidClipboardText(value: unknown): value is string {
  return clipboardTextError(value) === null;
}
