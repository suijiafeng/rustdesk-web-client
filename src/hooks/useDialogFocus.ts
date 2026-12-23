import { useLayoutEffect, useRef } from 'react';

// These dialogs mount only while open; preserve their opener across renders.
export function useDialogFocus(onClose: () => void, opener?: Element | null) {
  const dialogRef = useRef<HTMLFormElement>(null);
  const openerRef = useRef(opener ?? document.activeElement);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // Layout effect: focus and the Escape/Tab handlers must exist as soon as the dialog is in the
  // DOM, otherwise a key pressed right after it appears (before paint) is silently lost.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusable = () => Array.from(dialog.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]',
    )).filter(element => element.getClientRects().length > 0);
    if (!dialog.contains(document.activeElement)) (focusable()[0] ?? dialog).focus();
    const onKeyDown = (event: KeyboardEvent) => {
      // A nested native confirmation owns Escape and Tab while it is open.
      if (event.isComposing || (event.target instanceof Element && event.target.closest('dialog[open]'))) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      } else if (event.key === 'Tab') {
        const items = focusable();
        const first = items[0] ?? dialog;
        const last = items.at(-1) ?? dialog;
        if (!dialog.contains(document.activeElement) ||
            (!event.shiftKey && document.activeElement === last) ||
            (event.shiftKey && document.activeElement === first)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
    };
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
      if (!dialog.contains(event.target as Node)) (focusable()[0] ?? dialog).focus();
    };
    // Keyboard opening or rotation can clip an already focused field without a new focus event.
    const resize = new ResizeObserver(() => {
      const input = document.activeElement;
      if (!(input instanceof HTMLInputElement) || !dialog.contains(input)) return;
      const field = input.getBoundingClientRect();
      const bounds = dialog.getBoundingClientRect();
      if (field.top < bounds.top || field.bottom > bounds.bottom) input.scrollIntoView({ block: 'center' });
    });
    resize.observe(dialog);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocus);
    return () => {
      resize.disconnect();
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocus);
      const opener = openerRef.current;
      // Opening the next dialog may already have moved focus to its input.
      if (opener instanceof HTMLElement && opener.isConnected &&
          (document.activeElement === document.body || dialog.contains(document.activeElement))) opener.focus();
    };
  }, []);
  return dialogRef;
}
