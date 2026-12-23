import { useEffect, useState, type DragEvent } from 'react';
import { extractDroppedFiles, hasDraggedFiles } from '../lib/fileTransferDrop';

interface FileDropOptions {
  enabled: boolean;
  listen?: boolean;
  stopPropagation?: boolean;
  onFiles?: (files: readonly File[], skippedDirectories: number) => void;
}

export function useFileDrop({ enabled, listen = true, stopPropagation = false, onFiles }: FileDropOptions) {
  // A dragover can arrive without a dragenter. Zero still shows the drop target.
  const [depth, setDepth] = useState<number | null>(null);
  const active = depth !== null;
  if (active && !enabled) setDepth(null);

  function clear() {
    setDepth(null);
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
      if (handleFiles(event) && enabled) setDepth(previous => (previous ?? 0) + 1);
    },
    onDragOver(event: DragEvent<HTMLElement>) {
      if (!handleFiles(event)) return;
      event.dataTransfer.dropEffect = enabled ? 'copy' : 'none';
      if (enabled && !active) setDepth(previous => previous ?? 0);
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (!active) return;
      if (stopPropagation) {
        event.preventDefault();
        event.stopPropagation();
      }
      const related = event.relatedTarget as Node | null;
      if (!related || !event.currentTarget.contains(related)) clear();
      else setDepth(previous => previous !== null && previous > 1 ? previous - 1 : null);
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
