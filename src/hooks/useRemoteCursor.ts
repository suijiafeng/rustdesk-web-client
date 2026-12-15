import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import type { DisplayPrefs } from '../lib/displayPrefs';
import { mapFromRemote, type Point, type ViewTransform } from '../lib/mapping';
import type { ClientMessage } from '../lib/protocol';

/** Suppress stale remote CursorPosition echoes briefly while the user actively moves the local cursor. */
export const LOCAL_CURSOR_ECHO_SUPPRESS_MS = 450;

export interface RemoteCursorOptions {
  send: (message: ClientMessage) => void;
  remoteInputRef: RefObject<boolean>;
  displayPrefsRef: RefObject<DisplayPrefs>;
  sizeRef: RefObject<{ width: number; height: number }>;
  cursorRef: RefObject<Point>;
  cursorElRef: RefObject<HTMLDivElement | null>;
  cursorCanvasRef: RefObject<HTMLCanvasElement | null>;
  cursorShape: { pixels: ImageData; hotX: number; hotY: number } | null;
  followCursorRef: RefObject<(x: number, y: number) => void>;
  viewRef: RefObject<ViewTransform>;
  view: ViewTransform;
  box: { w: number; h: number };
  mousePanelOpen: boolean;
  virtualCursorVisible: boolean;
}

/** Manages virtual cursor positioning, cursor bitmap painting, and rAF-throttled mouse moves. */
export function useRemoteCursor({
  send,
  remoteInputRef,
  displayPrefsRef,
  sizeRef,
  cursorRef,
  cursorElRef,
  cursorCanvasRef,
  cursorShape,
  followCursorRef,
  viewRef,
  view,
  box,
  mousePanelOpen,
  virtualCursorVisible,
}: RemoteCursorOptions) {
  const queuedMoveRef = useRef<{ x: number; y: number } | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const localCursorActiveUntilRef = useRef(0);
  // The gateway retains the original placeCursor callback for the whole session.
  const boxRef = useRef(box);
  boxRef.current = box;

  const cancelQueuedMove = useCallback(() => {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    queuedMoveRef.current = null;
  }, []);

  const flushMove = useCallback(() => {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    const pos = queuedMoveRef.current;
    queuedMoveRef.current = null;
    if (pos && remoteInputRef.current) {
      send({ type: 'mouse', action: 'move', x: pos.x, y: pos.y });
    }
  }, [remoteInputRef, send]);

  const queueMove = useCallback(
    (pos: { x: number; y: number }) => {
      queuedMoveRef.current = pos;
      if (moveRafRef.current === null) {
        moveRafRef.current = requestAnimationFrame(() => {
          moveRafRef.current = null;
          const next = queuedMoveRef.current;
          queuedMoveRef.current = null;
          if (next && remoteInputRef.current) {
            send({ type: 'mouse', action: 'move', x: next.x, y: next.y });
          }
        });
      }
    },
    [remoteInputRef, send],
  );

  const cursorPoint = useCallback(() => {
    const w = Math.max(1, sizeRef.current.width);
    const h = Math.max(1, sizeRef.current.height);
    return {
      x: Math.min(w - 1, Math.max(0, Math.round(cursorRef.current.x))),
      y: Math.min(h - 1, Math.max(0, Math.round(cursorRef.current.y))),
    };
  }, [cursorRef, sizeRef]);

  const renderCursor = useCallback((x: number, y: number, transform: ViewTransform) => {
    const el = cursorElRef.current;
    if (!el) return;
    const screen = mapFromRemote(x, y, transform);
    let position = `translate3d(${screen.x}px, ${screen.y}px, 0)`;
    // Only the fallback arrow can flip. Remote resize cursors must keep their direction.
    if (el.hasAttribute('data-mouse-panel') && !cursorCanvasRef.current) {
      const factor = displayPrefsRef.current.enlargeCursor ? 2 : 1;
      const sx = screen.x + 20 * factor > boxRef.current.w ? -1 : 1;
      const sy = screen.y + 24 * factor > boxRef.current.h ? -1 : 1;
      position += ` scale(${sx}, ${sy})`;
    }
    el.style.transform = position;
  }, [cursorElRef, cursorCanvasRef, displayPrefsRef]);

  const placeCursor = useCallback((x: number, y: number) => {
    const w = Math.max(1, sizeRef.current.width);
    const h = Math.max(1, sizeRef.current.height);
    const cx = Math.min(w - 1, Math.max(0, x));
    const cy = Math.min(h - 1, Math.max(0, y));
    cursorRef.current = { x: cx, y: cy };
    if (displayPrefsRef.current.followRemoteCursor) followCursorRef.current(cx, cy);
    if (window.__rd) {
      window.__rd.cursorX = Math.round(cx);
      window.__rd.cursorY = Math.round(cy);
    }
    if (cursorElRef.current?.style.visibility) cursorElRef.current.style.removeProperty('visibility');
    renderCursor(cx, cy, viewRef.current);
  }, [cursorElRef, cursorRef, displayPrefsRef, followCursorRef, sizeRef, viewRef, renderCursor]);

  const placeLocalCursor = useCallback((x: number, y: number) => {
    localCursorActiveUntilRef.current = performance.now() + LOCAL_CURSOR_ECHO_SUPPRESS_MS;
    placeCursor(x, y);
  }, [placeCursor]);

  const enlarged = displayPrefsRef.current.enlargeCursor;
  useLayoutEffect(() => {
    renderCursor(cursorRef.current.x, cursorRef.current.y, view);
  }, [renderCursor, cursorRef, view.scale, view.panX, view.panY, virtualCursorVisible, mousePanelOpen, box.w, box.h, cursorShape, enlarged]);

  useLayoutEffect(() => {
    if (cursorShape) {
      cursorCanvasRef.current?.getContext('2d')?.putImageData(cursorShape.pixels, 0, 0);
    }
  }, [cursorCanvasRef, cursorShape]);

  return {
    moveRafRef,
    localCursorActiveUntilRef,
    cancelQueuedMove,
    flushMove,
    queueMove,
    cursorPoint,
    placeCursor,
    placeLocalCursor,
  };
}
