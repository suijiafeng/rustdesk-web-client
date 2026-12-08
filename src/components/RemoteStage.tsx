import { useLayoutEffect } from 'react';
import type React from 'react';
import { MousePointer2 } from 'lucide-react';
import type { DisplayPrefs } from '../lib/displayPrefs';
import type { ViewTransform } from '../lib/mapping';

interface RemoteStageProps {
  stageRef: React.RefObject<HTMLElement | null>;
  live: boolean;
  stageViewport: { left: number; top: number; width: number; height: number } | null;
  keyboardAvoiding: boolean;
  remoteInput: boolean;
  pointer: {
    handlePointerDown: (event: React.PointerEvent<HTMLElement>) => void;
    handlePointerMove: (event: React.PointerEvent<HTMLElement>) => void;
    handlePointerUpOrCancel: (event: React.PointerEvent<HTMLElement>) => void;
    handleLostPointerCapture: (event: React.PointerEvent<HTMLElement>) => void;
  };
  canvas: {
    canvasRef: React.RefObject<HTMLCanvasElement | null>;
    label?: string;
    remoteW: number;
    remoteH: number;
    view: ViewTransform;
  };
  cursor: {
    cursorElRef: React.RefObject<HTMLDivElement | null>;
    cursorCanvasRef: React.RefObject<HTMLCanvasElement | null>;
    cursorShape: { pixels: ImageData; hotX: number; hotY: number } | null;
    showRemoteCursor: boolean;
    enlargeCursor: boolean;
    canvasCursor?: string;
  };
  capture: {
    captureRef: React.RefObject<HTMLInputElement | null>;
    captureComposingRef: React.RefObject<boolean>;
    lastCompositionEndAtRef: React.RefObject<number>;
    displayPrefsRef: React.RefObject<DisplayPrefs>;
    useRemoteIme?: boolean;
    sendText: (text: string) => void;
  };
  children: React.ReactNode;
}

export function RemoteStage({
  stageRef, live, stageViewport, keyboardAvoiding, remoteInput,
  pointer, canvas, cursor, capture, children,
}: RemoteStageProps) {
  const { handlePointerDown, handlePointerMove, handlePointerUpOrCancel, handleLostPointerCapture } = pointer;
  const { canvasRef, remoteW, remoteH, view } = canvas;
  const { cursorElRef, cursorCanvasRef, cursorShape, showRemoteCursor, enlargeCursor, canvasCursor } = cursor;
  const { captureRef, captureComposingRef, lastCompositionEndAtRef, displayPrefsRef, useRemoteIme = false, sendText } = capture;

  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (!el || el.dataset.offscreenTransferred === 'true') return;
    if (el.width !== remoteW) el.width = remoteW;
    if (el.height !== remoteH) el.height = remoteH;
  }, [canvasRef, remoteW, remoteH]);

  return (
    <section
      ref={stageRef}
      className="stage"
      style={live && stageViewport ? {
        position: 'fixed', inset: 'auto', left: stageViewport.left, top: stageViewport.top,
        width: stageViewport.width, height: stageViewport.height,
      } : undefined}
      data-testid="stage"
      data-keyboard-avoiding={keyboardAvoiding ? 'true' : undefined}
      data-remote-active={remoteInput ? 'true' : 'false'}
      onPointerDown={handlePointerDown}
      onMouseDown={(e) => {
        if (remoteInput && (e.target === stageRef.current || e.target === canvasRef.current)) {
          e.preventDefault();
        }
      }}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUpOrCancel}
      onPointerCancel={handlePointerUpOrCancel}
      onLostPointerCapture={handleLostPointerCapture}
      onContextMenu={(e) => {
        if (remoteInput || e.target === stageRef.current || e.target === canvasRef.current) {
          e.preventDefault();
        }
      }}
    >
      <canvas
        ref={canvasRef}
        tabIndex={useRemoteIme ? -1 : undefined}
        aria-label={canvas.label}
        data-testid="canvas"
        hidden={!live}
        style={{
          left: 0,
          top: 0,
          width: remoteW,
          height: remoteH,
          transform: `translate3d(${view.panX}px, ${view.panY}px, 0) scale(${view.scale})`,
          transformOrigin: '0 0',
          cursor: canvasCursor,
        }}
      />

      <div
        ref={cursorElRef}
        className="remote-cursor"
        style={{ left: 0, top: 0 }}
        data-testid="remote-cursor"
        hidden={!showRemoteCursor}
        aria-hidden="true"
      >
        <div style={{ transform: `scale(${enlargeCursor ? 2 : 1})`, transformOrigin: '0 0' }}>
        {cursorShape ? (
          <canvas
            ref={cursorCanvasRef}
            width={cursorShape.pixels.width}
            height={cursorShape.pixels.height}
            style={{ left: -cursorShape.hotX, top: -cursorShape.hotY }}
          />
        ) : (
          <MousePointer2 size={18} fill="#fff" stroke="#171717" />
        )}
        </div>
      </div>

      <input
        ref={captureRef}
        type="text"
        className="capture"
        data-testid="capture"
        disabled={useRemoteIme}
        aria-hidden="true"
        tabIndex={-1}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onBlur={(e) => {
          captureComposingRef.current = false;
          e.currentTarget.value = '';
        }}
        onCompositionStart={() => {
          captureComposingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          captureComposingRef.current = false;
          lastCompositionEndAtRef.current = performance.now();
          const committed = e.data || e.currentTarget.value;
          e.currentTarget.value = '';
          if (committed && !displayPrefsRef.current.viewOnly && !displayPrefsRef.current.useRemoteIme) {
            sendText(committed);
          }
        }}
        onInput={(e) => {
          if (captureComposingRef.current) return;
          const val = e.currentTarget.value;
          if (val) {
            e.currentTarget.value = '';
            if (!displayPrefsRef.current.viewOnly && !displayPrefsRef.current.useRemoteIme) {
              sendText(val);
            }
          }
        }}
      />

      {children}
    </section>
  );
}
