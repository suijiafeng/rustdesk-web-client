import { MAX_CLIPBOARD_BYTES } from '../../shared/clipboardLimits';
import { recordIssue } from '../lib/errorLog';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { I18nKey } from '../lib/i18n';

interface Options {
  enabled: boolean;
  canSend: () => boolean;
  send: (text: string) => boolean;
  notify: (key: I18nKey, error?: boolean) => void;
}

const TEXT_ENCODER = new TextEncoder();
const PASTE_READ_TIMEOUT_MS = 2000;

const isWithinTextLimit = (text: string) =>
  text.length * 3 <= MAX_CLIPBOARD_BYTES || TEXT_ENCODER.encode(text).length <= MAX_CLIPBOARD_BYTES;

const newSession = () => ({
  lastText: null as string | null,
  remote: null as string | null,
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
      current.lastText = null;
    }
    setPending(null);
  };

  const sendLocal = useCallback((text: string, skipUnchanged = false) => {
    if (!latest.current.enabled || !latest.current.canSend() || !text) return false;
    if (!isWithinTextLimit(text)) {
      latest.current.notify('clipTooLarge', true);
      return false;
    }
    const current = session.current;
    const unchanged = skipUnchanged && text === current.lastText && current.remote === null;
    if (!unchanged && !latest.current.send(text)) {
      latest.current.notify('clipSendFailed', true);
      return false;
    }
    current.lastText = text;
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
      if (!navigator.clipboard?.readText) throw new Error('Clipboard unavailable');
      const read = navigator.clipboard.readText();
      const text = source === 'paste' ? await Promise.race([
        read,
        new Promise<null>(resolve => { timeout = window.setTimeout(() => resolve(null), PASTE_READ_TIMEOUT_MS); }),
      ]) : await read;
      if (!valid()) return false;
      if (text === null) {
        latest.current.notify('clipReadTimeout', true);
        return false;
      }
      // An image-only clipboard invalidates the last match, but not a pending remote copy.
      if (!text) {
        current.lastText = null;
        setPending(value => value === 'read' ? null : value);
        if (source === 'enable') latest.current.notify('clipSyncOn');
        if (source === 'paste' || source === 'manual') latest.current.notify('clipEmpty', true);
        return false;
      }
      // Remote image changes are invisible here. Only deduplicate automatic reads on focus.
      if (!sendLocal(text, source === 'return')) return false;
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
        const text: string = current.remote;
        try {
          if (!navigator.clipboard?.writeText || !document.hasFocus()) throw new Error('Clipboard unavailable');
          await navigator.clipboard.writeText(text);
        } catch {
          if (session.current !== current || !latest.current.enabled) return;
          if (current.remote !== text) continue;
          setPending('write');
          if (requested === text) latest.current.notify('clipDenied', true);
          else void recordIssue('clipDenied', undefined, 'warning');
          return;
        }
        if (session.current !== current || !latest.current.enabled) return;
        // The browser cannot cancel a write. Ignore its result after dismissal or replacement.
        if (current.remote !== text) continue;
        current.lastText = text;
        current.remote = null;
        setPending(null);
        if (requested === text) latest.current.notify('clipCopied');
      }
    } finally {
      current.writing = false;
    }
  }, []);

  const receive = useCallback((text: string) => {
    if (!latest.current.enabled || !isWithinTextLimit(text)) return;
    const current = session.current;
    if (current.lastText === text && current.remote === null) return;
    current.remote = text;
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
