import { useEffect, useState, type DragEvent } from 'react';
import { extractDroppedFiles, hasDraggedFiles } from '../lib/fileTransferDrop';

interface FileDropOptions {
  enabled: boolean;
  listen?: boolean;
  stopPropagation?: boolean;
  onFiles?: (files: readonly File[], skippedDirectories: number) => void;
}

export function useFileDrop({ enabled, listen = true, stopPropagation = false, onFiles }: FileDropOptions) {
  const [depth, setDepth] = useState(0);
  const active = depth > 0;
  if (active && !enabled) setDepth(0);

  function clear() {
    setDepth(0);
  }

  useEffect(() => {
    if (!active) return;
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('dragend', clear);
      window.removeEventListener('blur', clear);
    };
  }, [active]);

  function handleFiles(event: DragEvent<HTMLElement>) {
    if (!listen || !hasDraggedFiles(event.dataTransfer)) return false;
    event.preventDefault();
    if (stopPropagation) event.stopPropagation();
    return true;
  }

  const handlers = {
    onDragEnter(event: DragEvent<HTMLElement>) {
      if (handleFiles(event) && enabled) setDepth(previous => previous + 1);
    },
    onDragOver(event: DragEvent<HTMLElement>) {
      if (!handleFiles(event)) return;
      event.dataTransfer.dropEffect = enabled ? 'copy' : 'none';
      if (enabled && !active) setDepth(previous => Math.max(1, previous));
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (!active) return;
      if (stopPropagation) {
        event.preventDefault();
        event.stopPropagation();
      }
      const related = event.relatedTarget;
      if (related instanceof Node && !event.currentTarget.contains(related)) clear();
      else setDepth(previous => Math.max(0, previous - 1));
    },
    onDrop(event: DragEvent<HTMLElement>) {
      clear();
      if (!handleFiles(event) || !enabled || !onFiles) return;
      const { files, skippedDirectories } = extractDroppedFiles(event.dataTransfer);
      onFiles(files, skippedDirectories);
    },
  };

  return { active, handlers };
}
