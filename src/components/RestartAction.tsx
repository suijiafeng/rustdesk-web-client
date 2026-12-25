import { useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw } from 'lucide-react';
import { t, type Locale } from '../lib/i18n';
import { dismissOnBackdrop, useHomeStyle } from './HomeStyleContext';
import { MobileSettingsContext } from './settings/MobileSettingsContext';

export function ConfirmDialog({
  open,
  locale,
  title,
  description,
  confirmLabel,
  danger = true,
  variant,
  returnLabel,
  onClose,
  onConfirm,
}: {
  open: boolean;
  locale: Locale;
  title: string;
  description?: string;
  confirmLabel: string;
  danger?: boolean;
  variant?: 'remote-action';
  returnLabel?: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const homeStyle = useHomeStyle();
  const mobileSettings = useContext(MobileSettingsContext) !== null;
  const remoteAction = variant === 'remote-action' && !mobileSettings;
  const dialog = useRef<HTMLDialogElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    if (!open) return;
    const element = dialog.current;
    const previousFocus = document.activeElement;
    element?.showModal();
    if (returnLabel || remoteAction) backButton.current?.focus({ preventScroll: true });
    return () => {
      element?.close();
      if (document.activeElement === document.body && previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [open, returnLabel, remoteAction]);

  if (!open) return null;

  const confirmFirst = returnLabel && !mobileSettings && !remoteAction;
  const backClass = mobileSettings ? 'rd-btn' : returnLabel ? 'rd-text-action primary' : 'rd-text-action secondary';
  const confirmClass = mobileSettings
    ? (danger ? 'rd-btn danger' : 'rd-btn primary')
    : (danger ? 'rd-text-action danger' : 'rd-text-action');
  const back = (
    <button type="button" ref={backButton} className={backClass} autoFocus onClick={onClose}>
      {returnLabel ?? t(locale, 'cancel')}
    </button>
  );
  const confirm = (
    <button type="button" className={confirmClass} data-testid="confirm-action-submit" onClick={() => { onConfirm(); onClose(); }}>
      {confirmLabel}
    </button>
  );
  const heading = <h2 id={`${id}-title`}>{title}</h2>;

  return createPortal(
    <dialog
      ref={dialog}
      className={mobileSettings ? 'rd-settings-confirm rd-password-dialog' : 'session-confirm'}
      data-home-overlay={homeStyle}
      data-remote-action-confirm={remoteAction || undefined}
      data-session-confirm
      data-input-scope="local"
      data-testid="confirm-action-dialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={description ? `${id}-description` : undefined}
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
      <div className={mobileSettings ? 'rd-settings-dialog' : 'session-confirm-content'}>
        {mobileSettings ? heading : (
          <header>
            {heading}
            {!remoteAction && <button type="button" className="rd-text-action secondary" onClick={onClose}>
              {t(locale, 'close')}
            </button>}
          </header>
        )}
        {description && (
          <p id={`${id}-description`} className={mobileSettings ? 'rd-settings-dialog-hint' : undefined}
            data-dialog-scroll={mobileSettings || undefined}>{description}</p>
        )}
        <footer>
          {confirmFirst ? confirm : back}
          {confirmFirst ? back : confirm}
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
        variant="remote-action"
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
