import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { isValidDevicePassword, isValidGatewayToken } from '../../shared/connectionInput';
import { formatConnectionError } from '../lib/errors';
import { staySignedInLabel, supportsPersistentSession, type GatewayLoginOptions, type GatewayLoginResult } from '../lib/gatewayAuth';
import type { FileTransferView } from '../lib/fileTransferTypes';
import { t, type Locale } from '../lib/i18n';
import { dismissOnBackdrop, useHomeStyle } from './HomeStyleContext';

export function FileResumeCredentials({ locale, paused, credential, onAuthenticateGateway, persistentSessionDays, onSubmit, onClose }: {
  locale: Locale;
  paused: boolean;
  credential: NonNullable<FileTransferView['credentialRequired']>;
  onAuthenticateGateway: (token: string, options?: GatewayLoginOptions) => Promise<GatewayLoginResult>;
  persistentSessionDays?: number;
  onSubmit: (password?: string) => void;
  onClose: () => void;
}) {
  const homeStyle = useHomeStyle();
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [rememberSession, setRememberSession] = useState(true);
  const [error, setError] = useState('');
  const id = useId();
  const token = credential === 'token';
  const action = paused ? 'fileResume' : 'reconnect';
  const canPersistSession = token && supportsPersistentSession(persistentSessionDays);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector('input')?.focus();
    return () => {
      pending.current?.abort();
      element.close();
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const value = new FormData(event.currentTarget).get('credential');
    if (typeof value !== 'string' || !value) return;
    if (token ? !isValidGatewayToken(value) : !isValidDevicePassword(value)) {
      setError(t(locale, token ? 'errGatewayTokenFormat' : 'errDevicePasswordFormat'));
      dialog.current?.querySelector('input')?.focus();
      return;
    }
    if (!token) return onSubmit(value);

    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setError('');
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    const auth = await onAuthenticateGateway(value, {
      remember: canPersistSession && rememberSession,
      signal,
    }).catch(() => null);
    if (request.signal.aborted) return;
    pending.current = null;
    if (auth?.ok && !signal.aborted) return onSubmit();
    setBusy(false);
    setError(formatConnectionError(locale, auth?.error ?? {
      code: 'GATEWAY_UNAVAILABLE', stage: 'admission', detail: '',
    }).message);
    const input = dialog.current?.querySelector('input');
    input?.focus();
    input?.select();
  }

  return createPortal(
    <dialog ref={dialog} className="session-confirm" data-session-confirm data-input-scope="local" data-home-overlay={homeStyle}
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
      <form className="session-confirm-content" autoComplete="off" aria-busy={busy} onSubmit={submit}>
        <header>
          <h2 id={id}>{t(locale, action)}</h2>
          <button type="button" className="dialog-close" aria-label={t(locale, 'close')} onClick={onClose}><X size={18} /></button>
        </header>
        <p id={id + '-hint'}>{t(locale, paused ? 'fileResumeCredentialHint' : 'fileCredentialHint')}</p>
        <label className="flex flex-col gap-1 text-sm mb-4">
          {t(locale, token ? 'gatewayToken' : 'password')}
          <input type="password" name="credential" className="rd-input text-base" required autoComplete="off"
            data-testid="file-resume-credential" readOnly={busy} onChange={() => setError('')}
            aria-invalid={!!error} aria-describedby={error ? id + '-error' : undefined} />
        </label>
        {canPersistSession && (
          <label className="rd-check-row mb-3">
            <input
              type="checkbox"
              data-testid="file-resume-remember"
              checked={rememberSession}
              disabled={busy}
              onChange={event => setRememberSession(event.target.checked)}
            />
            <span>{staySignedInLabel(locale, persistentSessionDays)}</span>
          </label>
        )}
        {error && <p id={id + '-error'} role="alert" className="text-sm text-[var(--bad)]">{error}</p>}
        <footer>
          <button type="button" className="rd-btn" onClick={onClose}>{t(locale, 'cancel')}</button>
          <button type="submit" className="rd-btn primary" data-testid="file-resume-submit" disabled={busy}>
            {t(locale, busy ? 'gatewaySessionLoggingIn' : action)}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
