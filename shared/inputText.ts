// The browser splits longer IME and paste input at code point boundaries.
export const TEXT_CHUNK_SIZE = 64;

export function isTextChunk(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= TEXT_CHUNK_SIZE * 2 &&
    !/[\0\p{Cs}]/u.test(value) && (value.length <= TEXT_CHUNK_SIZE || Array.from(value).length <= TEXT_CHUNK_SIZE);
}
