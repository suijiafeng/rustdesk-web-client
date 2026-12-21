import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type React from 'react';
import { ArrowUpFromLine, MousePointer2 } from 'lucide-react';
import { cursorInk, type CursorShape } from '../lib/cursorDetect';
import type { DisplayPrefs } from '../lib/displayPrefs';
import { extractDroppedFiles, hasDraggedFiles } from '../lib/fileTransferDrop';
import { isStageSurfaceTarget } from '../lib/inputScope';
import { IME_CONFIRM_WINDOW_MS } from '../lib/keys';
import { mapFromRemote, type ViewTransform } from '../lib/mapping';
import type { TouchFeedback } from '../hooks/useTouchButtons';

interface RemoteStageProps {
  stageRef: React.RefObject<HTMLElement | null>;
  live: boolean;
  canvasVisible?: boolean;
  stageViewport: { left: number; top: number; width: number; height: number } | null;
  keyboardAvoiding: boolean;
  pageZoomLocked?: boolean;
  remoteInput: boolean;
  pointer: {
    mousePanel: { open: boolean };
    feedback: TouchFeedback | null;
    clearFeedback: () => void;
    handlePointerDown: (event: React.PointerEvent<HTMLElement>) => void;
    handlePointerMove: (event: React.PointerEvent<HTMLElement>) => void;
    handlePointerUpOrCancel: (event: React.PointerEvent<HTMLElement>) => void;
    handleLostPointerCapture: (event: React.PointerEvent<HTMLElement>) => void;
  };
  canvas: {
    canvasRef: React.RefObject<HTMLCanvasElement | null>;
    canvasKey?: number;
    label?: string;
    remoteW: number;
    remoteH: number;
    view: ViewTransform;
  };
  cursor: {
    cursorElRef: React.RefObject<HTMLDivElement | null>;
    cursorCanvasRef: React.RefObject<HTMLCanvasElement | null>;
    cursorShape: CursorShape | null;
    showRemoteCursor: boolean;
    enlargeCursor: boolean;
    canvasCursor?: string;
  };
  capture: {
    label: string;
    captureRef: React.RefObject<HTMLInputElement | null>;
    captureComposingRef: React.RefObject<boolean>;
    lastCompositionEndAtRef: React.RefObject<number>;
    displayPrefsRef: React.RefObject<DisplayPrefs>;
    sendText: (text: string, literal?: boolean) => void;
  };
  fileDrop?: {
    enabled: boolean;
    prompt: string;
    hint: string;
    onDropFiles: (files: readonly File[], skippedDirectories: number) => void;
  };
  children: React.ReactNode;
}

export function RemoteStage({
  stageRef, live, canvasVisible = live, stageViewport, keyboardAvoiding, pageZoomLocked = false, remoteInput,
  pointer, canvas, cursor, capture, fileDrop, children,
}: RemoteStageProps) {
  const { handlePointerDown, handlePointerMove, handlePointerUpOrCancel, handleLostPointerCapture } = pointer;
  const { canvasRef, remoteW, remoteH, view } = canvas;
  const { feedback } = pointer;
  const marker = feedback && mapFromRemote(feedback.point.x, feedback.point.y, view);
  const { cursorElRef, cursorCanvasRef, cursorShape, showRemoteCursor, enlargeCursor, canvasCursor } = cursor;
  const { captureRef, captureComposingRef, lastCompositionEndAtRef, displayPrefsRef, sendText } = capture;
  const lastCommittedText = useRef('');
  const sendCapturedText = (text: string) => {
    if (text && remoteInput && !displayPrefsRef.current.viewOnly) sendText(text, true);
  };
  const [stageDropActive, setStageDropActive] = useState(false);
  const stageDragDepth = useRef(0);
  const canDropOnStage = Boolean(fileDrop?.enabled);

  useLayoutEffect(() => {
    if (!canDropOnStage) {
      stageDragDepth.current = 0;
      setStageDropActive(false);
    }
  }, [canDropOnStage]);

  useEffect(() => {
    if (!stageDropActive) return;
    const clearDrop = () => {
      stageDragDepth.current = 0;
      setStageDropActive(false);
    };
    window.addEventListener('dragend', clearDrop);
    window.addEventListener('blur', clearDrop);
    return () => {
      window.removeEventListener('dragend', clearDrop);
      window.removeEventListener('blur', clearDrop);
    };
  }, [stageDropActive]);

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
      style={(live || canvasVisible) && stageViewport ? {
        position: 'fixed', inset: 'auto', left: stageViewport.left, top: stageViewport.top,
        width: stageViewport.width, height: stageViewport.height,
      } : undefined}
      data-testid="stage"
      data-input-scope="remote"
      data-keyboard-avoiding={keyboardAvoiding ? 'true' : undefined}
      data-page-zoom-locked={pageZoomLocked ? 'true' : 'false'}
      data-remote-active={remoteInput ? 'true' : 'false'}
      onPointerDown={handlePointerDown}
      onMouseDown={(e) => {
        if (remoteInput && isStageSurfaceTarget(e.target, stageRef.current, canvasRef.current)) {
          e.preventDefault();
        }
      }}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUpOrCancel}
      onPointerCancel={handlePointerUpOrCancel}
      onLostPointerCapture={handleLostPointerCapture}
      onContextMenu={(e) => {
        if (remoteInput || isStageSurfaceTarget(e.target, stageRef.current, canvasRef.current)) {
          e.preventDefault();
        }
      }}
      onDragEnter={(e) => {
        if (!live || !hasDraggedFiles(e.dataTransfer)) return;
        e.preventDefault();
        if (!canDropOnStage) return;
        stageDragDepth.current += 1;
        setStageDropActive(true);
      }}
      onDragOver={(e) => {
        if (!live || !hasDraggedFiles(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = canDropOnStage ? 'copy' : 'none';
        if (canDropOnStage && !stageDropActive) setStageDropActive(true);
      }}
      onDragLeave={(e) => {
        if (!stageDropActive) return;
        const related = e.relatedTarget as Node | null;
        if (!related || !e.currentTarget.contains(related)) {
          stageDragDepth.current = 0;
          setStageDropActive(false);
          return;
        }
        stageDragDepth.current = Math.max(0, stageDragDepth.current - 1);
        if (stageDragDepth.current === 0) setStageDropActive(false);
      }}
      onDrop={(e) => {
        stageDragDepth.current = 0;
        setStageDropActive(false);
        if (!live || !hasDraggedFiles(e.dataTransfer)) return;
        e.preventDefault();
        if (!canDropOnStage || !fileDrop) return;
        const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer);
        fileDrop.onDropFiles(files, skippedDirectories);
      }}
    >
      <canvas
        key={canvas.canvasKey}
        ref={canvasRef}
        aria-label={canvas.label}
        data-testid="canvas"
        data-input-scope="remote"
        aria-hidden={!canvasVisible || undefined}
        style={{
          left: 0,
          top: 0,
          width: remoteW,
          height: remoteH,
          transform: `translate3d(${view.panX}px, ${view.panY}px, 0) scale(${view.scale})`,
          transformOrigin: '0 0',
          visibility: canvasVisible ? 'visible' : 'hidden',
          pointerEvents: live ? undefined : 'none',
          cursor: canvasCursor,
        }}
      />

      {live && feedback && marker && <span
        key={feedback.id} aria-hidden="true" className="touch-feedback" data-testid="touch-feedback"
        data-button={feedback.button} style={{ left: marker.x, top: marker.y }}
        onAnimationEnd={pointer.clearFeedback}
      />}
      <div
        ref={cursorElRef}
        className="remote-cursor"
        data-mouse-panel={pointer.mousePanel.open || undefined}
        style={{ left: 0, top: 0 }}
        data-testid="remote-cursor"
        hidden={!showRemoteCursor}
        aria-hidden="true"
      >
        <div style={{ transform: `scale(${enlargeCursor ? 2 : 1})`, transformOrigin: '0 0' }}>
          {cursorShape ? (
            <canvas
              ref={cursorCanvasRef}
              data-outline={pointer.mousePanel.open ? cursorInk(cursorShape.pixels)?.outline : undefined}
              width={cursorShape.pixels.width}
              height={cursorShape.pixels.height}
              style={{ left: -cursorShape.hotX, top: -cursorShape.hotY }}
            />
          ) : pointer.mousePanel.open ? (
            <svg className="mouse-panel-pointer" data-testid="mouse-panel-pointer" width="20" height="24"
              viewBox="0 0 20 24" aria-hidden="true">
              <path d="M0 0 18 12.5 10.5 13.5 14 21 10 23 6.5 15.5 1 21Z"
                fill="white" stroke="#102039" strokeWidth="1.5" strokeLinejoin="round" />
            </svg>
          ) : <MousePointer2 size={18} fill="#fff" stroke="#171717" />}
        </div>
      </div>

      <input
        ref={captureRef}
        type="text"
        className="capture"
        data-testid="capture"
        data-input-scope="remote"
        data-remote-capture="true"
        aria-label={capture.label}
        aria-hidden={!live || undefined}
        tabIndex={-1}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onBlur={(e) => {
          captureComposingRef.current = false;
          lastCommittedText.current = '';
          e.currentTarget.value = '';
        }}
        onCompositionStart={() => {
          lastCommittedText.current = '';
          captureComposingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          const wasComposing = captureComposingRef.current;
          captureComposingRef.current = false;
          e.currentTarget.value = '';
          if (!wasComposing) return;
          lastCompositionEndAtRef.current = performance.now();
          lastCommittedText.current = e.data;
          sendCapturedText(e.data);
        }}
        onInput={(e) => {
          const event = e.nativeEvent as InputEvent;
          if (event.isComposing) return;
          // Text outside a composition proves an earlier compositionend was lost.
          captureComposingRef.current = false;
          const text = e.currentTarget.value;
          e.currentTarget.value = '';
          const duplicateCommit = text === lastCommittedText.current &&
            event.inputType !== 'insertFromPaste' && lastCompositionEndAtRef.current > 0 &&
            performance.now() - lastCompositionEndAtRef.current < IME_CONFIRM_WINDOW_MS;
          lastCommittedText.current = '';
          if (!duplicateCommit) sendCapturedText(text);
        }}
      />

      {children}
      {stageDropActive && fileDrop && (
        <div className="stage-file-drop-overlay" data-testid="stage-file-drop-overlay" aria-hidden="true">
          <div className="stage-file-drop-card">
            <div className="stage-file-drop-icon"><ArrowUpFromLine size={24} /></div>
            <strong>{fileDrop.prompt}</strong>
            <span>{fileDrop.hint}</span>
          </div>
        </div>
      )}
    </section>
  );
}
