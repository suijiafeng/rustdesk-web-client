import { useEffect, useRef, useState, type RefObject } from 'react';
import { supportsModernDisplayControls } from '../../shared/peer';
import { recordIssue } from '../lib/errorLog';
import type { ClientMessage } from '../lib/protocol';

const REDUCE_AFTER_MS = 30_000;
const PAUSE_AFTER_MS = 3 * 60_000;
const RELEASE_AFTER_MS = 15 * 60_000;
const KEEP_ALIVE_MS = 10_000;

export type DesktopPower = 'active' | 'reduced' | 'paused';

interface Options {
  enabled: boolean;
  powerRef: RefObject<DesktopPower>;
  live: boolean;
  version?: string;
  display: number;
  audio: boolean;
  followWindow: boolean;
  resumeFps: () => number;
  awaitFreshFrame: () => void;
  send: (message: ClientMessage) => boolean;
  release: () => void;
  onFailure: () => void;
}

/** Watch window focus as well as tab visibility. Keep one deadline across a lost connection. */
export function useDesktopIdle(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const [power, setPower] = useState<DesktopPower>('active');
  const awaySince = useRef<number | null>(null);
  const { enabled, live, powerRef } = options;

  useEffect(() => {
    if (!enabled) {
      awaySince.current = null;
      return;
    }
    let timer: number | undefined;
    let unsubscribed = false;
    let stopped = false;
    let focusFrame: number | undefined;

    function send(message: ClientMessage) {
      if (!latest.current.send(message)) throw new Error('Desktop connection unavailable');
    }

    function changeMode(next: DesktopPower, missedPause: boolean) {
      const mode = powerRef.current;
      if (mode === next && !missedPause) return;
      const { resumeFps, audio, display, version, followWindow } = latest.current;
      powerRef.current = next;
      if (next === 'active') {
        // Packets were ignored during the pause. Invalidate the old reference
        // chain and block input before capture or refresh can reply.
        if (mode === 'paused' || missedPause) latest.current.awaitFreshFrame();
        if (unsubscribed) send({ type: 'captureDisplay', display });
        if (mode !== 'active') send({ type: 'quality', fps: resumeFps() });
        if (mode === 'paused') {
          if (followWindow) send({ type: 'followWindow', enabled: true });
          if (audio) send({ type: 'audio', enabled: true });
        }
        if (mode === 'paused' || missedPause) send({ type: 'refresh' });
        unsubscribed = false;
      } else {
        if (mode === 'active') send({ type: 'quality', fps: 5 });
        if (next === 'paused') {
          if (audio) send({ type: 'audio', enabled: false });
          if (followWindow) send({ type: 'followWindow', enabled: false });
          if (supportsModernDisplayControls(version)) {
            send({ type: 'captureDisplay', display: null });
            unsubscribed = true;
          }
        }
      }
      setPower(next);
    }

    function sync(heartbeat = false, focused = document.hasFocus()) {
      window.clearTimeout(timer);
      if (stopped) return;
      const now = Date.now();
      const away = latest.current.enabled && (!focused || document.visibilityState === 'hidden');
      if (away && awaySince.current === null) awaySince.current = now;
      const elapsed = awaySince.current === null ? 0 : Math.max(0, now - awaySince.current);
      // A frozen tab may receive focus before its overdue timers get a turn.
      if (elapsed >= RELEASE_AFTER_MS) {
        stopped = true;
        latest.current.release();
        return;
      }
      if (!away) awaySince.current = null;
      try {
        if (live && latest.current.live) {
          const next = !away || elapsed < REDUCE_AFTER_MS ? 'active'
            : elapsed < PAUSE_AFTER_MS ? 'reduced' : 'paused';
          changeMode(next, !away && elapsed >= PAUSE_AFTER_MS);
          if (away && heartbeat) send({ type: 'keepAlive' });
        }
      } catch (error) {
        stopped = true;
        void recordIssue('logConnection', error, 'warning');
        latest.current.onFailure();
        return;
      }
      if (!away) return;
      const deadline = elapsed < REDUCE_AFTER_MS ? REDUCE_AFTER_MS
        : elapsed < PAUSE_AFTER_MS ? PAUSE_AFTER_MS : RELEASE_AFTER_MS;
      timer = window.setTimeout(() => sync(true), Math.min(live ? KEEP_ALIVE_MS : RELEASE_AFTER_MS, deadline - elapsed));
    }

    function onWindowChange(event?: Event) {
      if (focusFrame !== undefined) window.cancelAnimationFrame(focusFrame);
      focusFrame = undefined;
      // Trust explicit window events immediately. Visibility can change before
      // hasFocus() catches up, without a second focus event to resume playback.
      const focused = event?.type === 'focus' || (event?.type !== 'blur' && document.hasFocus());
      sync(false, focused);
      if (!stopped && !focused && event?.type !== 'blur' && document.visibilityState === 'visible') {
        focusFrame = window.requestAnimationFrame(() => {
          focusFrame = undefined;
          sync();
        });
      }
    }
    window.addEventListener('blur', onWindowChange);
    window.addEventListener('focus', onWindowChange);
    window.addEventListener('pageshow', onWindowChange);
    document.addEventListener('visibilitychange', onWindowChange);
    onWindowChange();
    return () => {
      if (live && latest.current.live && !latest.current.enabled) sync();
      stopped = true;
      if (powerRef.current !== 'active') {
        powerRef.current = 'active';
        setPower('active');
      }
      window.clearTimeout(timer);
      if (focusFrame !== undefined) window.cancelAnimationFrame(focusFrame);
      window.removeEventListener('blur', onWindowChange);
      window.removeEventListener('focus', onWindowChange);
      window.removeEventListener('pageshow', onWindowChange);
      document.removeEventListener('visibilitychange', onWindowChange);
    };
  }, [enabled, live, powerRef]);

  return enabled && live ? power : 'active';
}
