import { useId, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { FileTransferView } from '../lib/fileTransferTypes';
import { t, type Locale } from '../lib/i18n';
import { dismissOnBackdrop, useHomeStyle } from './HomeStyleContext';

export function FileResumeCredentials({ locale, credential, onSubmit, onClose }: {
  locale: Locale;
  credential: NonNullable<FileTransferView['credentialRequired']>;
  onSubmit: (value: string) => void;
  onClose: () => void;
}) {
  const homeStyle = useHomeStyle();
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const token = credential === 'token';
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector('input')?.focus();
    return () => element.close();
  }, []);

  return createPortal(
    <dialog ref={dialog} className="session-confirm" data-session-confirm data-home-overlay={homeStyle}
      data-testid="file-resume-credentials" aria-labelledby={id} aria-describedby={id + '-hint'}
      onCancel={event => { event.preventDefault(); onClose(); }}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation();
        if (dismissOnBackdrop[homeStyle] && event.target === event.currentTarget) onClose();
      }}
      onKeyDown={event => {
        if (event.key === 'Enter' && event.repeat) event.preventDefault();
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          // A single native close request can otherwise dismiss both stacked dialogs.
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}>
      <form className="session-confirm-content" onSubmit={event => {
        event.preventDefault();
        const value = new FormData(event.currentTarget).get('credential');
        if (typeof value === 'string' && value) onSubmit(value);
      }}>
        <header>
          <h2 id={id}>{t(locale, 'fileResume')}</h2>
          <button type="button" className="dialog-close" aria-label={t(locale, 'close')} onClick={onClose}><X size={18} /></button>
        </header>
        <p id={id + '-hint'}>{t(locale, 'fileResumeCredentialHint')}</p>
        <label className="flex flex-col gap-1 text-sm mb-4">
          {t(locale, token ? 'gatewayToken' : 'password')}
          <input type="password" name="credential" className="rd-input text-base" required autoComplete="off"
            data-testid="file-resume-credential" />
        </label>
        <footer>
          <button type="button" className="rd-btn" onClick={onClose}>{t(locale, 'cancel')}</button>
          <button type="submit" className="rd-btn primary" data-testid="file-resume-submit">{t(locale, 'fileResume')}</button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
