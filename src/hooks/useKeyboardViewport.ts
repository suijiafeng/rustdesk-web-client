import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  keyboardBarHeight, keyboardSpaceToReserve, keyboardView, landscapeKeyboardView,
  NATIVE_KEYBOARD_VISIBLE_PX, resizedKeyboardHeight, virtualKeyboardHeight, visibleKeyboardAnchor,
} from '../lib/keyboardViewport';
import { fitScale, type Point, type ViewMode, type ViewTransform } from '../lib/mapping';
import { readSafeArea, type SafeAreaInsets } from '../lib/safeArea';

interface ViewState {
  mode: ViewMode;
  zoom: number;
  view: ViewTransform;
}
export type SoftKeyboardMode = 'system' | 'virtual';
export type KeyboardLayoutMode = SoftKeyboardMode | 'floating' | null;

const NATIVE_KEYBOARD_HIDDEN_PX = 24;
const VIEWPORT_SETTLE_MS = 160;
const KEYBOARD_SWITCH_TIMEOUT_MS = 900;

interface InsetSample {
  changedAt: number;
  inset: number;
}

interface Options {
  enabled: boolean;
  mode: KeyboardLayoutMode;
  stage: RefObject<HTMLElement | null>;
  read: (snapshot?: 'beforeKeyboard') => ViewState & { remoteW: number; remoteH: number; anchor: Point };
  onSystemDismiss: () => void;
  onRotateReset?: (landscape: boolean) => void;
  apply: (box: { w: number; h: number; safeArea: SafeAreaInsets }, state: ViewState) => void;
}
interface KeyboardSession {
  before: ViewState & { anchor: Point | null };
  height: number;
  estimatedHeight: boolean;
  width: number;
  origin: Point;
  offset: Point;
  shown: boolean;
  systemHeights: { portrait?: number; landscape?: number };
  nativeShown: boolean;
  sample?: InsetSample;
  switchUntil?: number;
  manual: ViewState | null;
}
interface ViewportRect {
  left: number;
  top: number;
  width: number;
  height: number;
  fullHeight: number;
  bottomInset: number;
}

export function useKeyboardViewport(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const session = useRef<KeyboardSession | null>(null);
  const [viewport, setViewport] = useState<ViewportRect | null>(null);
  const active = useRef(false);
  const [reservedSpace, setReservedSpace] = useState(0);
  const [waitingForIme, setWaitingForIme] = useState(false);
  const [singleRow, setSingleRow] = useState(false);
  const docked = options.mode === 'system' || options.mode === 'virtual';
  const bottomInset = docked ? viewport?.bottomInset ?? keyboardBarHeight(singleRow) : 0;
  const cancelFallback = useRef<(() => void) | undefined>(undefined);

  // The remote blink arrives after the touch gesture. Focus can succeed without
  // bringing up an IME. Only fall back while the original request is untouched.
  function watchSystemKeyboard(input: HTMLInputElement, onBlocked: () => void) {
    cancelFallback.current?.();
    const current = session.current;
    if (!current || current.nativeShown) return;
    const events = new AbortController();
    const cancel = () => {
      clearTimeout(timer);
      events.abort();
      cancelFallback.current = undefined;
    };
    const timer = setTimeout(() => {
      cancel();
      if (session.current === current && input.isConnected && !document.hidden && !current.nativeShown) onBlocked();
    }, KEYBOARD_SWITCH_TIMEOUT_MS);
    cancelFallback.current = cancel;
    for (const event of ['pointerdown', 'keydown', 'beforeinput', 'input', 'compositionstart', 'wheel', 'pagehide']) {
      window.addEventListener(event, cancel, { capture: true, signal: events.signal });
    }
    window.addEventListener('blur', cancel, { signal: events.signal });
    input.addEventListener('blur', cancel, { signal: events.signal });
    document.addEventListener('visibilitychange', cancel, { signal: events.signal });
  }

  function switchMode(mode: SoftKeyboardMode) {
    const current = session.current;
    if (!current) return;
    // A tap can interrupt an IME animation. Only sync() commits settled measurements.
    current.sample = undefined;
    current.switchUntil = mode === 'system' || current.nativeShown
      ? performance.now() + KEYBOARD_SWITCH_TIMEOUT_MS : undefined;
    current.nativeShown = false;
  }

  function markManual(view: ViewTransform, mode: ViewMode, zoom: number) {
    if (session.current && active.current) session.current.manual = { view, mode, zoom };
  }

  useLayoutEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    if (!session.current && !docked) return;
    let frame = 0;
    let transitionTimer: ReturnType<typeof setTimeout> | undefined;
    let safeArea = readSafeArea();
    let safeAreaDirty = false;
    const closeDeadline = options.mode === null ? performance.now() + KEYBOARD_SWITCH_TIMEOUT_MS : 0;
    const sync = () => {
      frame = 0;
      clearTimeout(transitionTimer);
      const { enabled, mode: keyboardMode, read, apply, stage, onSystemDismiss } = latest.current;
      if (!enabled || (!docked && vv.scale > 1.02)) {
        active.current = false;
        session.current = null;
        setViewport(null);
        setReservedSpace(0);
        setWaitingForIme(false);
        setSingleRow(false);
        return;
      }
      // Rotation can briefly report a zoomed or empty viewport. Resume on the
      // next valid measurement without losing the keyboard session.
      if (vv.scale > 1.02 || !vv.width || !vv.height) return;
      if (safeAreaDirty || (session.current && Math.abs(vv.width - session.current.width) >= 1)) {
        safeArea = readSafeArea();
        safeAreaDirty = false;
      }
      if (!session.current) {
        const rect = stage.current?.getBoundingClientRect();
        if (!docked || !rect) return;
        // Opening the bar flushes layout effects before focusing the native keyboard.
        const before = read('beforeKeyboard');
        const view = { ...before.view,
          panX: before.view.panX + rect.left - vv.offsetLeft,
          panY: before.view.panY + rect.top - vv.offsetTop };
        const anchor = visibleKeyboardAnchor(vv.width, vv.height, view, before.anchor, safeArea);
        session.current = {
          before: { ...before, anchor }, height: vv.height, estimatedHeight: false, width: vv.width,
          origin: { x: rect.left, y: rect.top }, offset: { x: vv.offsetLeft, y: vv.offsetTop },
          shown: false, nativeShown: false, systemHeights: {}, manual: null,
        };
      }
      const current = session.current;
      const nowMs = performance.now();
      const resized = Math.abs(vv.width - current.width) >= 1;
      if (resized && docked) {
        cancelFallback.current?.();
        // Rotation may coincide with the very first IME resize, before nativeShown is set.
        const mayHaveIme = keyboardMode === 'system' || (current.switchUntil ?? 0) > nowMs;
        const { height, estimated } = resizedKeyboardHeight(current, vv, window.innerHeight, mayHaveIme);
        const rotated = (current.width > current.height) !== (vv.width > height);
        current.width = vv.width;
        current.height = height;
        current.estimatedHeight = estimated;
        current.sample = undefined;
        if (rotated) {
          latest.current.onRotateReset?.(current.width > current.height);
          // Android may tear down and recreate the IME during rotation.
          if (current.nativeShown) current.switchUntil = nowMs + KEYBOARD_SWITCH_TIMEOUT_MS;
          const now = read();
          current.before = {
            ...now, mode: 'fit', zoom: 1,
            view: keyboardView(current.width, current.height, now.remoteW, now.remoteH, 'fit', now.view, now.anchor, safeArea),
          };
          current.origin = { x: vv.offsetLeft, y: vv.offsetTop };
          current.manual = null;
        }
      }
      if (keyboardMode === 'virtual') {
        // Only an outgoing IME can occupy part of the virtual keyboard. Once it
        // has gone, window resizes (including height-only resizes) are real space.
        const remaining = (current.switchUntil ?? 0) - nowMs;
        const remainingInset = Math.max(0, current.height - vv.height);
        if (remaining > 0 && remainingInset >= 1 && (!current.estimatedHeight || remainingInset > NATIVE_KEYBOARD_VISIBLE_PX)) {
          if (remainingInset <= NATIVE_KEYBOARD_VISIBLE_PX) {
            if (!current.sample || Math.abs(remainingInset - current.sample.inset) >= 1) {
              current.sample = { inset: remainingInset, changedAt: nowMs };
            }
            const quiet = current.sample.changedAt + VIEWPORT_SETTLE_MS - nowMs;
            if (quiet <= 0) {
              current.switchUntil = undefined;
              current.sample = undefined;
              current.height = vv.height;
              current.estimatedHeight = false;
              current.width = vv.width;
            } else {
              transitionTimer = setTimeout(schedule, Math.min(remaining, quiet));
            }
          } else {
            current.sample = undefined;
            transitionTimer = setTimeout(schedule, remaining);
          }
        } else {
          current.switchUntil = undefined;
          current.sample = undefined;
          current.height = vv.height;
          current.estimatedHeight = false;
          current.width = vv.width;
        }
      }
      const nativeInset = Math.max(0, current.height - vv.height);
      // System bars can leave a small discrepancy in the swapped height after
      // dismissal. Only a measured baseline can support the tighter threshold.
      const obscured = nativeInset > (current.shown && !current.estimatedHeight
        ? NATIVE_KEYBOARD_HIDDEN_PX : NATIVE_KEYBOARD_VISIBLE_PX);
      setWaitingForIme(keyboardMode === 'virtual' && obscured);
      // The IME can make a portrait visual viewport wider than it is tall.
      const landscape = current.width > current.height;
      setSingleRow(docked && landscape);
      const orientation = landscape ? 'landscape' : 'portrait';
      let settling = false;
      let dismissing = false;
      if (keyboardMode === 'system') {
        if (!current.sample || Math.abs(nativeInset - current.sample.inset) >= 1) {
          current.sample = { inset: nativeInset, changedAt: nowMs };
        }
        const quiet = current.sample.changedAt + VIEWPORT_SETTLE_MS - nowMs;
        const remaining = (current.switchUntil ?? 0) - nowMs;
        // Remember that the IME appeared even if the user immediately presses Back.
        if (nativeInset > NATIVE_KEYBOARD_VISIBLE_PX) {
          cancelFallback.current?.();
          current.nativeShown = true;
          if (quiet > 0) transitionTimer = setTimeout(schedule, quiet);
          else if (!current.estimatedHeight) current.systemHeights[orientation] = nativeInset;
        } else if (current.nativeShown && !obscured) {
          const wait = Math.max(quiet, remaining);
          if (wait <= 0) {
            current.nativeShown = false;
            onSystemDismiss();
            return;
          }
          dismissing = true;
          transitionTimer = setTimeout(schedule, wait);
        } else if (remaining > 0) {
          transitionTimer = setTimeout(schedule, remaining);
        }
        settling = remaining > 0 && (nativeInset <= NATIVE_KEYBOARD_VISIBLE_PX || quiet > 0);
        if (!settling) current.switchUntil = undefined;
      }

      const preferredHeight = virtualKeyboardHeight(current.height, landscape, current.systemHeights[orientation]);
      const holdSpace = keyboardMode === 'virtual' || settling || dismissing;
      // Keep the toolbar anchored until the real IME is taller than expected.
      // Never extend the stage behind it, even during the settling interval.
      const reserve = holdSpace ? keyboardSpaceToReserve(current.height, vv.height, preferredHeight) : 0;
      setReservedSpace(reserve);
      // An explicit close may never get a final IME resize. Bound the wait so
      // the stage's ResizeObserver always gets control back.
      const closing = !resized && current.shown && obscured && nowMs < closeDeadline;
      if (closing) transitionTimer = setTimeout(schedule, closeDeadline - nowMs);
      if ((!docked && !closing) || (!holdSpace && current.shown && !obscured)) {
        // The floating panel releases the stage to its parent while the native keyboard can still be closing.
        const container = keyboardMode === 'floating' ? stage.current?.parentElement : null;
        const size = { w: container?.clientWidth ?? vv.width, h: container?.clientHeight ?? vv.height, safeArea };
        const now = read();
        let state: ViewState = current.shown ? current.before : now;
        if (resized && !docked) {
          state = { mode: 'fit', zoom: 1, view: keyboardView(size.w, size.h, now.remoteW, now.remoteH, 'fit', now.view, now.anchor, safeArea) };
        } else if (current.manual && !landscape) {
          const view = { ...current.manual.view, panX: current.manual.view.panX + current.offset.x - current.origin.x,
            panY: current.manual.view.panY + current.offset.y - current.origin.y };
          state = { mode: 'custom', zoom: view.scale / fitScale(size.w, size.h, now.remoteW, now.remoteH, safeArea), view };
        }
        active.current = false;
        session.current = docked ? {
          ...current,
          before: { ...state, anchor: visibleKeyboardAnchor(vv.width, vv.height, state.view, now.anchor, safeArea) },
          height: vv.height, estimatedHeight: false, width: vv.width,
          origin: { x: vv.offsetLeft, y: vv.offsetTop }, offset: { x: vv.offsetLeft, y: vv.offsetTop },
          shown: false, nativeShown: false, manual: null,
        } : null;
        setViewport(null);
        apply(size, state);
        return;
      }
      if (!holdSpace && !obscured && !current.shown) return;
      current.shown = true;
      active.current = true;
      const barHeight = docked ? keyboardBarHeight(landscape) : 0;
      const visibleHeight = Math.max(1, vv.height - barHeight - reserve);
      // Keep landscape zoom and gesture bounds relative to the whole desktop,
      // even on WebViews where the IME also shrinks the layout viewport.
      const size = { w: vv.width, h: landscape ? current.height : visibleHeight, safeArea };
      // The portrait fit box already ends above the keyboard and its gesture area.
      const fitArea = landscape ? safeArea : { ...safeArea, bottom: 0 };
      const rect = {
        left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height,
        fullHeight: current.height,
        bottomInset: Math.max(0, size.h - visibleHeight),
      };
      current.offset = { x: rect.left, y: rect.top };
      const now = read();
      let view: ViewTransform;
      let mode: ViewMode;
      if (current.manual) {
        mode = current.manual.mode === 'fit' ? 'custom' : current.manual.mode;
        view = current.manual.view;
      } else {
        mode = current.before.mode;
        const previous = { ...current.before.view,
          panX: current.before.view.panX + current.origin.x - rect.left,
          panY: current.before.view.panY + current.origin.y - rect.top };
        if (landscape) {
          const base = mode === 'fit'
            ? keyboardView(size.w, size.h, now.remoteW, now.remoteH, mode, previous, current.before.anchor, fitArea)
            : previous;
          const anchor = visibleKeyboardAnchor(size.w, size.h, base, now.anchor, fitArea);
          view = anchor ? landscapeKeyboardView(size.w, visibleHeight, base, anchor) : base;
          if (mode === 'fit' && view.panY !== base.panY) mode = 'custom';
        } else {
          view = keyboardView(size.w, size.h, now.remoteW, now.remoteH, mode, previous, current.before.anchor, fitArea);
        }
      }
      setViewport(previous => previous && previous.left === rect.left && previous.top === rect.top &&
        previous.width === rect.width && previous.height === rect.height &&
        previous.fullHeight === rect.fullHeight && previous.bottomInset === rect.bottomInset
        ? previous : rect);
      apply(size, { mode, zoom: view.scale / fitScale(size.w, size.h, now.remoteW, now.remoteH, fitArea), view });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(sync);
    };
    const onLayoutChange = () => {
      safeAreaDirty = true;
      schedule();
    };
    sync();
    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);
    window.addEventListener('resize', onLayoutChange);
    window.screen.orientation?.addEventListener('change', onLayoutChange);
    return () => {
      cancelFallback.current?.();
      cancelAnimationFrame(frame);
      clearTimeout(transitionTimer);
      vv.removeEventListener('resize', schedule);
      vv.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', onLayoutChange);
      window.screen.orientation?.removeEventListener('change', onLayoutChange);
    };
  }, [options.enabled, options.mode, docked]);

  return { viewport, reservedSpace, waitingForIme, singleRow, bottomInset, active, pending: session,
    watchSystemKeyboard, switchMode, markManual };
}
