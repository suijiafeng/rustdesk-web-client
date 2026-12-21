import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw, X } from 'lucide-react';
import { t, type Locale } from '../lib/i18n';
import { dismissOnBackdrop, useHomeStyle } from './HomeStyleContext';

export function ConfirmDialog({
  open,
  locale,
  title,
  description,
  confirmLabel,
  danger = true,
  returnLabel,
  onClose,
  onConfirm,
}: {
  open: boolean;
  locale: Locale;
  title: string;
  description: string;
  confirmLabel: string;
  danger?: boolean;
  returnLabel?: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const homeStyle = useHomeStyle();
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    if (!open) return;
    const element = dialog.current;
    const previousFocus = document.activeElement;
    element?.showModal();
    if (returnLabel) element?.querySelector<HTMLButtonElement>('footer .primary')?.focus({ preventScroll: true });
    return () => {
      element?.close();
      if (document.activeElement === document.body && previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [open, returnLabel]);

  if (!open) return null;

  const back = <button type="button" className={returnLabel ? 'rd-btn primary' : 'rd-btn'}
    autoFocus onClick={onClose}>{returnLabel ?? t(locale, 'cancel')}</button>;
  const confirm = <button type="button"
    className={returnLabel ? 'rd-btn' : `rd-btn ${danger ? 'danger' : 'primary'}`}
    data-testid="confirm-action-submit" onClick={() => { onConfirm(); onClose(); }}>{confirmLabel}</button>;

  return createPortal(
    <dialog
      ref={dialog}
      className="session-confirm"
      data-home-overlay={homeStyle}
      data-session-confirm
      data-input-scope="local"
      data-testid="confirm-action-dialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) onClose();
        } else if (event.key === 'Enter' && event.repeat) event.preventDefault();
      }}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (dismissOnBackdrop[homeStyle] && event.target === event.currentTarget) onClose();
      }}
    >
      <div className="session-confirm-content">
        <header>
          <h2 id={`${id}-title`}>{title}</h2>
          <button
            type="button"
            className="dialog-close"
            aria-label={t(locale, 'close')}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>
        <p id={`${id}-description`}>{description}</p>
        <footer>
          {returnLabel ? confirm : back}
          {returnLabel ? back : confirm}
        </footer>
      </div>
    </dialog>,
    document.body,
  );
}

export function RestartAction({ locale, className, onConfirm }: {
  locale: Locale;
  className: string;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  return (
    <>
      <button ref={trigger} type="button" className={className} onClick={() => setOpen(true)}>
        <RotateCcw /><span>{t(locale, 'restartDevice')}</span>
      </button>
      <ConfirmDialog
        open={open}
        locale={locale}
        title={t(locale, 'restartDevice')}
        description={t(locale, 'confirmRestart')}
        confirmLabel={t(locale, 'restartDevice')}
        onClose={() => {
          setOpen(false);
          trigger.current?.focus({ preventScroll: true });
        }}
        onConfirm={onConfirm}
      />
    </>
  );
}
