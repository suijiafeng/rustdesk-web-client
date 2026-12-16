export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export const NO_INSETS: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/** Read the same CSS pixels used by the shell and by overlays mounted on body. */
export function readSafeArea(): SafeAreaInsets {
  const style = getComputedStyle(document.documentElement);
  const inset = (edge: keyof SafeAreaInsets) => Math.max(0, parseFloat(style.getPropertyValue('--view-' + edge)) || 0);
  return { top: inset('top'), right: inset('right'), bottom: inset('bottom'), left: inset('left') };
}

export function safeViewportBounds(gap: number) {
  const safe = readSafeArea();
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  return {
    left: left + safe.left + gap,
    top: top + safe.top + gap,
    right: left + (viewport?.width ?? window.innerWidth) - safe.right - gap,
    bottom: Math.min(top + (viewport?.height ?? window.innerHeight), window.innerHeight - safe.bottom) - gap,
  };
}
