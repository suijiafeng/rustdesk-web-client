export interface KeyboardLockLike {
  lock?: (keyCodes?: string[]) => Promise<void>;
  unlock?: () => void;
}

export function getNavigatorKeyboard(): KeyboardLockLike | undefined {
  if (typeof navigator === 'undefined') return undefined;
  const nav = navigator as Navigator & { keyboard?: KeyboardLockLike };
  return nav.keyboard;
}

/**
 * Manages the W3C Keyboard Lock API while a remote session is in fullscreen.
 * Prevents local browser/OS shortcuts (such as Esc, Alt+Tab, Ctrl/Cmd+W) from
 * escaping the remote session, and safely releases the lock on exit, blur/hide,
 * view-only mode, or whenever local chrome dialogs open.
 */
export class KeyboardLockController {
  private desired = false;
  private locked = false;
  private pendingPromise: Promise<boolean> | null = null;
  private generation = 0;

  constructor(private readonly keyboard: KeyboardLockLike | undefined = getNavigatorKeyboard()) {}

  get isLocked(): boolean {
    return this.locked;
  }

  sync(shouldLock: boolean): Promise<boolean> {
    this.desired = shouldLock;
    const kb = this.keyboard;
    if (!kb || typeof kb.lock !== 'function' || typeof kb.unlock !== 'function') {
      this.locked = false;
      this.pendingPromise = null;
      return Promise.resolve(false);
    }

    if (!shouldLock) {
      this.generation += 1;
      const hadLock = this.locked || this.pendingPromise !== null;
      this.locked = false;
      this.pendingPromise = null;
      if (hadLock) {
        try {
          kb.unlock();
        } catch {
          // Ignore unlock errors when the browser already released the lock.
        }
      }
      return Promise.resolve(false);
    }

    if (this.locked) {
      return Promise.resolve(true);
    }
    if (this.pendingPromise) {
      return this.pendingPromise;
    }

    const gen = ++this.generation;
    const attempt = (async () => {
      try {
        await kb.lock!();
        if (gen !== this.generation || !this.desired) {
          if (!this.desired) {
            this.locked = false;
            try {
              kb.unlock!();
            } catch {
              // Ignore unlock errors during race cleanup.
            }
          }
          return false;
        }
        this.locked = true;
        return true;
      } catch {
        if (gen === this.generation) {
          this.locked = false;
        }
        return false;
      } finally {
        if (gen === this.generation) {
          this.pendingPromise = null;
        }
      }
    })();

    this.pendingPromise = attempt;
    return attempt;
  }

  dispose(): void {
    void this.sync(false);
  }
}
