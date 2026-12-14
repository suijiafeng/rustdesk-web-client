import { RESUME_OVERLAP_BYTES } from '../../shared/fileTransfer';

export function resumeOffset(committed: number) {
  return committed <= 1 ? 0 : committed - Math.min(RESUME_OVERLAP_BYTES, Math.floor(committed / 2));
}

// Blocks do not carry reliable byte positions. Track both candidates across
// blocks to distinguish an ignored offset from a changed file.
export class DownloadCheckpoint {
  private compared = 0;
  private matchesHead = true;
  private matchesTail = true;

  private constructor(readonly offset: number, private head: Uint8Array, private tail: Uint8Array) {}

  static async read(file: Blob, committed: number) {
    if (file.size !== committed) throw new Error('Incomplete partial download');
    const offset = resumeOffset(committed);
    const length = committed - offset;
    const [head, tail] = await Promise.all([
      file.slice(0, length).arrayBuffer(), file.slice(offset).arrayBuffer(),
    ]);
    if (head.byteLength !== length || tail.byteLength !== length) throw new Error('Short local read');
    return new DownloadCheckpoint(offset, new Uint8Array(head), new Uint8Array(tail));
  }

  get committed() { return this.offset + this.tail.length; }
  get verified() { return this.compared === this.tail.length && this.matchesTail; }

  consume(bytes: Uint8Array): Uint8Array | 'fileResumeMismatch' | 'fileResumeUnsupported' {
    if (this.verified) return bytes;
    if (!bytes.length) return 'fileResumeMismatch';
    const count = Math.min(bytes.length, this.tail.length - this.compared);
    for (let i = 0; i < count; i++, this.compared++) {
      if (bytes[i] !== this.head[this.compared]) this.matchesHead = false;
      if (bytes[i] !== this.tail[this.compared]) this.matchesTail = false;
      if (!this.matchesHead && !this.matchesTail) return 'fileResumeMismatch';
    }
    if (this.compared === this.tail.length && !this.matchesTail) {
      return 'fileResumeUnsupported';
    }
    return bytes.subarray(count);
  }
}
