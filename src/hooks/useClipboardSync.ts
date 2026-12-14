import { MAX_CLIPBOARD_BYTES, MAX_CLIPBOARD_IMAGE_BYTES } from '../../shared/clipboardLimits';
import { recordIssue } from '../lib/errorLog';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { I18nKey } from '../lib/i18n';

export type ClipboardContent =
  | { kind: 'text'; text: string }
  | { kind: 'image'; image: string };

interface Options {
  enabled: boolean;
  canSend: () => boolean;
  send: (content: ClipboardContent) => boolean;
  notify: (key: I18nKey, error?: boolean) => void;
}

const TEXT_ENCODER = new TextEncoder();
const PASTE_READ_TIMEOUT_MS = 2000;
const MAX_BASE64_IMAGE_CHARS = Math.ceil(MAX_CLIPBOARD_IMAGE_BYTES / 3) * 4 + 4;

const isWithinTextLimit = (text: string) =>
  text.length * 3 <= MAX_CLIPBOARD_BYTES || TEXT_ENCODER.encode(text).length <= MAX_CLIPBOARD_BYTES;

const isWithinImageLimit = (base64: string) =>
  base64.length > 0 && base64.length <= MAX_BASE64_IMAGE_CHARS;

const normalizeContent = (input: string | ClipboardContent): ClipboardContent =>
  typeof input === 'string' ? { kind: 'text', text: input } : input;

const sameContent = (a: ClipboardContent | null, b: ClipboardContent | null): boolean => {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === 'text' ? a.text === (b as { kind: 'text'; text: string }).text : a.image === (b as { kind: 'image'; image: string }).image;
};

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToPngBlob(base64: string): Blob | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: 'image/png' });
  } catch {
    return null;
  }
}

async function convertImageBlobToPng(blob: Blob): Promise<Blob | null> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

type LocalReadResult =
  | ClipboardContent
  | { kind: 'tooLarge'; image: true }
  | { kind: 'empty' };

async function readLocalClipboardContent(): Promise<LocalReadResult> {
  if (typeof navigator.clipboard?.read === 'function') {
    try {
      const items = await navigator.clipboard.read();
      let textItem: ClipboardItem | null = null;
      for (const item of items) {
        const pngType = item.types.includes('image/png') ? 'image/png' : item.types.find(type => type.startsWith('image/'));
        if (pngType) {
          const blob = await item.getType(pngType);
          const pngBlob = pngType === 'image/png' ? blob : await convertImageBlobToPng(blob);
          if (pngBlob) {
            if (pngBlob.size > MAX_CLIPBOARD_IMAGE_BYTES) return { kind: 'tooLarge', image: true };
            const bytes = new Uint8Array(await pngBlob.arrayBuffer());
            if (bytes.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) return { kind: 'tooLarge', image: true };
            if (bytes.byteLength > 0) return { kind: 'image', image: bytesToBase64(bytes) };
          }
        }
        if (!textItem && item.types.includes('text/plain')) {
          textItem = item;
        }
      }
      if (textItem) {
        const blob = await textItem.getType('text/plain');
        return { kind: 'text', text: await blob.text() };
      }
      return { kind: 'empty' };
    } catch (error) {
      const name = error instanceof DOMException || error instanceof Error ? error.name : '';
      if (name === 'NotAllowedError' || name === 'SecurityError' || typeof navigator.clipboard?.readText !== 'function') {
        throw error;
      }
    }
  }
  if (!navigator.clipboard?.readText) throw new Error('Clipboard unavailable');
  return { kind: 'text', text: await navigator.clipboard.readText() };
}

const newSession = () => ({
  lastContent: null as ClipboardContent | null,
  remote: null as ClipboardContent | null,
  revision: 0,
  writing: false,
});

export function useClipboardSync(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const session = useRef(newSession());
  const [pending, setPending] = useState<'read' | 'write' | null>(null);

  const cancelLocalRead = useCallback(() => {
    // Discard in-flight reads even if control resumes before the browser responds.
    session.current.revision++;
    setPending(value => value === 'read' ? null : value);
  }, []);

  const dismiss = () => {
    const current = session.current;
    current.revision++;
    if (pending === 'write') {
      // The remote clipboard changed without updating the local copy.
      current.remote = null;
      current.lastContent = null;
    }
    setPending(null);
  };

  const sendLocal = useCallback((input: string | ClipboardContent) => {
    if (!latest.current.enabled || !latest.current.canSend()) return false;
    const content = normalizeContent(input);
    if (content.kind === 'text' && !isWithinTextLimit(content.text)) {
      latest.current.notify('clipTooLarge', true);
      return false;
    }
    if (content.kind === 'image' && !isWithinImageLimit(content.image)) {
      latest.current.notify('clipImageTooLarge', true);
      return false;
    }
    const current = session.current;
    if ((!sameContent(content, current.lastContent) || current.remote !== null) && !latest.current.send(content)) {
      latest.current.notify('clipSendFailed', true);
      return false;
    }
    current.lastContent = content;
    current.remote = null;
    current.revision++;
    setPending(null);
    return true;
  }, []);

  const readLocal = useCallback(async (
    source: 'manual' | 'enable' | 'return' | 'paste' = 'manual',
    pasteIsCurrent?: () => boolean,
  ) => {
    if (!latest.current.enabled || !latest.current.canSend()) return false;
    const current = session.current;
    const revision = ++current.revision;
    const valid = () => session.current === current && current.revision === revision &&
      latest.current.enabled && latest.current.canSend() && (!pasteIsCurrent || pasteIsCurrent());
    let timeout: number | undefined;
    try {
      // Race only the browser read. A late result must never reach sendLocal.
      const read = readLocalClipboardContent();
      const result = source === 'paste' ? await Promise.race([
        read,
        new Promise<null>(resolve => { timeout = window.setTimeout(() => resolve(null), PASTE_READ_TIMEOUT_MS); }),
      ]) : await read;
      if (!valid()) return false;
      if (result === null) {
        latest.current.notify('clipReadTimeout', true);
        return false;
      }
      if (result.kind === 'tooLarge') {
        latest.current.notify('clipImageTooLarge', true);
        return false;
      }
      if (result.kind === 'empty' || (result.kind === 'text' && !result.text)) {
        if (source === 'enable') latest.current.notify('clipSyncOn');
        if (source === 'paste' || source === 'manual') latest.current.notify('clipEmpty', true);
        return false;
      }
      if (!sendLocal(result)) return false;
      if (source === 'manual') latest.current.notify('clipSent');
      if (source === 'enable') latest.current.notify('clipSyncOn');
      return true;
    } catch {
      if (!valid()) return false;
      if (source !== 'paste') setPending('read');
      if (source !== 'return') latest.current.notify('clipReadDenied', true);
      else void recordIssue('clipReadDenied', undefined, 'warning');
      return false;
    } finally {
      window.clearTimeout(timeout);
    }
  }, [sendLocal]);

  const writeRemote = useCallback(async (explicit = true) => {
    const current = session.current;
    if (!latest.current.enabled || current.writing || current.remote === null) return;
    const requested = explicit ? current.remote : null;
    current.writing = true;
    try {
      // Serialize writes so a slower, older clipboard update cannot replace a newer one.
      while (session.current === current && latest.current.enabled && current.remote !== null) {
        const content: ClipboardContent = current.remote;
        try {
          if (!document.hasFocus()) throw new Error('Clipboard unavailable');
          if (content.kind === 'text') {
            if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
            await navigator.clipboard.writeText(content.text);
          } else {
            if (typeof navigator.clipboard?.write !== 'function' || typeof ClipboardItem === 'undefined') {
              throw new Error('Clipboard image unavailable');
            }
            const blob = base64ToPngBlob(content.image);
            if (!blob) throw new Error('Invalid clipboard image');
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          }
        } catch {
          if (session.current !== current || !latest.current.enabled) return;
          if (current.remote !== content) continue;
          setPending('write');
          if (requested === content) latest.current.notify('clipDenied', true);
          else void recordIssue('clipDenied', undefined, 'warning');
          return;
        }
        if (session.current !== current || !latest.current.enabled) return;
        // The browser cannot cancel a write. Ignore its result after dismissal or replacement.
        if (current.remote !== content) continue;
        current.lastContent = content;
        current.remote = null;
        setPending(null);
        if (requested === content) latest.current.notify('clipCopied');
      }
    } finally {
      current.writing = false;
    }
  }, []);

  const receive = useCallback((input: string | ClipboardContent) => {
    if (!latest.current.enabled) return;
    const content = normalizeContent(input);
    if (content.kind === 'text' ? !isWithinTextLimit(content.text) : !isWithinImageLimit(content.image)) return;
    const current = session.current;
    if (sameContent(current.lastContent, content) && current.remote === null) return;
    current.remote = content;
    current.revision++;
    setPending(null);
    void writeRemote(false);
  }, [writeRemote]);

  useEffect(() => {
    session.current = newSession();
    setPending(null);
    if (!options.enabled) return;
    const syncOnReturn = async () => {
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      const current = session.current;
      const revision = current.revision;
      if (current.remote !== null) {
        setPending('write');
        return;
      }
      if (!latest.current.enabled || !latest.current.canSend()) return;
      const valid = () => session.current === current && current.revision === revision &&
        latest.current.enabled && latest.current.canSend();
      // Only read automatically with an existing grant. Safari instead gets a tap action.
      try {
        const permission = await navigator.permissions.query({ name: 'clipboard-read' as PermissionName });
        if (!valid()) return;
        if (permission.state === 'granted') {
          await readLocal('return');
          return;
        }
      } catch {
        // Browsers without this permission API still support an explicit paste gesture.
      }
      if (valid()) setPending('read');
    };
    window.addEventListener('focus', syncOnReturn);
    document.addEventListener('visibilitychange', syncOnReturn);
    return () => {
      session.current = newSession();
      window.removeEventListener('focus', syncOnReturn);
      document.removeEventListener('visibilitychange', syncOnReturn);
    };
  }, [options.enabled, readLocal]);

  return { pending, receive, readLocal, writeRemote, sendLocal, cancelLocalRead, dismiss };
}
