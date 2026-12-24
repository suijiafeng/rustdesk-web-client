export function detectCoarsePointer(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(pointer: coarse)').matches ||
    (navigator.maxTouchPoints > 0 && !window.matchMedia?.('(pointer: fine)').matches)
  );
}

export interface KeyboardIsolationContext {
  phase: 'idle' | 'connecting' | 'live' | 'error';
  chromeOpen: boolean;
  insideChromeInput: boolean;
}

export function shouldEnableRemotePointerInput(
  phase: KeyboardIsolationContext['phase'],
  connectionDialogOpen: boolean,
  sessionMenuOpen: boolean,
  mobileLayout: boolean,
): boolean {
  return phase === 'live' && !connectionDialogOpen && (!sessionMenuOpen || mobileLayout);
}

/** Keep browser zoom locked while reconnecting over the last frame. */
export function shouldAllowPageZoom(
  phase: KeyboardIsolationContext['phase'],
  connectionDialogOpen: boolean,
  inStageReconnect: boolean,
): boolean {
  if (inStageReconnect) return false;
  return phase !== 'live' || connectionDialogOpen;
}

export function shouldIsolateKeyboardEvent(ctx: KeyboardIsolationContext): boolean {
  if (ctx.phase !== 'live') return false;
  if (ctx.chromeOpen || ctx.insideChromeInput) return false;
  return true;
}

/** Middle click, Back and Forward trigger local browser actions. */
export function isBrowserNavOrAuxButton(button: number): boolean {
  return button === 1 || button === 3 || button === 4;
}

/** Wheel events can also trigger browser navigation and page zoom. */
export function shouldPreventWindowWheel(
  remoteInputActive: boolean,
  insideScrollableChrome: boolean,
): boolean {
  if (!remoteInputActive) return false;
  return !insideScrollableChrome;
}

export function shouldPreventStageTouch(
  remoteInputActive: boolean,
  isStageSurfaceTarget: boolean,
): boolean {
  return remoteInputActive && isStageSurfaceTarget;
}
