import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { deviceKeyFor, formatPrimaryId, isValidDeviceAlias, type SavedDevice } from '../lib/devices';
import type { ConnectFormModel } from '../hooks/useConnectForm';
import { t, type Locale } from '../lib/i18n';
import { DeviceIdentifier } from './DeviceIdentifier';
import { useHomeStyle } from './HomeStyleContext';
import { ConfirmDialog } from './RestartAction';

export function ClearSavedPasswordDialog({ locale, device, onConfirm, onClose }: {
  locale: Locale;
  device: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return <ConfirmDialog
    open
    locale={locale}
    title={t(locale, 'confirmClearDevicePassword')}
    description={t(locale, 'clearDevicePasswordHint').replace('{device}', () => device)}
    confirmLabel={t(locale, 'clearSavedPassword')}
    onConfirm={onConfirm}
    onClose={onClose}
  />;
}

interface DeviceDialogProps {
  locale: Locale;
  title: string;
  testId: string;
  descriptionId?: string;
  onClose: () => void;
  children: ReactNode;
}

function DeviceDialog({ locale, title, testId, descriptionId, children, onClose }: DeviceDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const homeStyle = useHomeStyle();

  useLayoutEffect(() => {
    const el = dialogRef.current;
    el?.showModal();
    const input = el?.querySelector('input');
    (input ?? el?.querySelector('button[data-server-option], footer button'))?.focus();
    input?.select();
    return () => el?.close();
  }, []);

  return createPortal(
    <dialog
      ref={dialogRef}
      className="session-confirm"
      data-session-confirm
      data-input-scope="local"
      data-home-overlay={homeStyle}
      data-testid={testId}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onKeyDown={event => {
        if (event.key === 'Enter' && event.repeat && !event.nativeEvent.isComposing) event.preventDefault();
      }}
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="session-confirm-content">
        <header>
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="rd-text-action secondary" onClick={onClose}>
            {t(locale, 'close')}
          </button>
        </header>
        {children}
      </div>
    </dialog>,
    document.fullscreenElement ?? document.body,
  );
}

export function ServerChoiceDialog({ model }: { model: ConnectFormModel }) {
  const { locale, serverChoice, closeServerChoice, selectServer } = model;
  if (!serverChoice) return null;
  const { options, currentKey, action } = serverChoice;
  return (
    <DeviceDialog locale={locale} title={t(locale, 'chooseConnectionServer')} testId="server-choice" onClose={closeServerChoice}>
      <p>{formatPrimaryId(options[0])}</p>
      <div className="flex flex-col gap-2 mb-4 overflow-y-auto max-h-[45dvh]">
        {options.map(target => {
          const key = deviceKeyFor(target);
          const sameAddress = options.some(other => other !== target && other.idServer === target.idServer);
          return (
            <button key={key} type="button" className="rd-btn min-h-11" data-server-option
              data-testid={key === currentKey ? 'server-current' : 'server-saved'}
              onClick={() => {
                flushSync(() => selectServer(target));
                if (action === 'select') document.querySelector<HTMLInputElement>('[data-login-entry]')?.focus();
              }}>
              <span className="whitespace-normal [overflow-wrap:anywhere]">
                <bdi>{target.idServer || t(locale, 'serverNotConfigured')}</bdi>
                {sameAddress && target.serverKey && <span> · {t(locale, 'serverPublicKey')} …{target.serverKey.slice(-8)}</span>}
                {key === currentKey && <span> · {t(locale, 'currentServer')}</span>}
              </span>
            </button>
          );
        })}
      </div>
      <footer>
        <button type="button" className="rd-text-action secondary" onClick={closeServerChoice}>{t(locale, 'cancel')}</button>
      </footer>
    </DeviceDialog>
  );
}

interface ManualCopyDialogProps {
  locale: Locale;
  label: string;
  text: string;
  onClose: () => void;
}

export function ManualCopyDialog({ locale, label, text, onClose }: ManualCopyDialogProps) {
  const descId = useId();
  return (
    <DeviceDialog locale={locale} title={label} testId="device-copy-dialog" descriptionId={descId} onClose={onClose}>
      <p id={descId}>{t(locale, 'copyDeviceManually')}</p>
      <input
        type="text"
        autoComplete="off"
        className="rd-input mb-5"
        readOnly
        value={text}
        aria-label={label}
        aria-describedby={descId}
        data-testid="device-copy-text"
        onClick={event => event.currentTarget.select()}
      />
      <footer>
        <button type="button" className="rd-text-action" onClick={onClose}>{t(locale, 'close')}</button>
      </footer>
    </DeviceDialog>
  );
}

interface DeviceTargetProps {
  locale: Locale;
  device: SavedDevice;
  onClose: () => void;
}

interface RenameDeviceDialogProps extends DeviceTargetProps {
  onSave: (key: string, alias: string) => void;
}

export function RenameDeviceDialog({ locale, device, onSave, onClose }: RenameDeviceDialogProps) {
  const [draft, setDraft] = useState(device.alias || '');
  const descId = useId();
  const input = useRef<HTMLInputElement>(null);
  const invalid = !isValidDeviceAlias(draft);

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (invalid) {
      input.current?.focus();
      return;
    }
    onSave(device.key, draft);
    onClose();
  };

  return (
    <DeviceDialog locale={locale} title={t(locale, 'editAliasAction')} testId="device-rename-dialog" onClose={onClose}>
      <form autoComplete="off" onSubmit={handleSubmit}>
        <div className="mt-3 mb-5">
          <div className="flex items-center gap-1 text-xs text-[var(--ink-soft)] mb-2 font-mono-tabular" id={descId}>
            {device.hostname && <><bdi className="truncate" title={device.hostname}>{device.hostname}</bdi> · </>}
            <DeviceIdentifier device={device} className={device.hostname ? 'shrink-0 max-w-[70%]' : 'max-w-full'} />
          </div>
          <input
            ref={input}
            type="text"
            autoComplete="off"
            className={invalid ? 'rd-input has-error' : 'rd-input'}
            data-testid="device-rename-input"
            aria-label={t(locale, 'editAliasAction')}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? `${descId} ${descId}-error` : descId}
            value={draft}
            placeholder={t(locale, 'editAliasPlaceholder')}
            onChange={event => setDraft(event.target.value)}
          />
          {invalid && (
            <span id={`${descId}-error`} role="alert" className="text-[13px] leading-5 text-[var(--bad)]">
              {t(locale, 'deviceAliasInvalid')}
            </span>
          )}
        </div>
        <footer>
          <button type="button" className="rd-btn" onClick={onClose}>
            {t(locale, 'cancel')}
          </button>
          <button type="submit" className="rd-btn primary" data-testid="device-rename-save">
            {t(locale, 'saveAction')}
          </button>
        </footer>
      </form>
    </DeviceDialog>
  );
}

interface RemoveDeviceDialogProps extends DeviceTargetProps {
  onConfirm: (key: string) => void;
}

export function RemoveDeviceDialog({ locale, device, onConfirm, onClose }: RemoveDeviceDialogProps) {
  const descId = useId();
  const [beforeDevice, afterDevice] = t(locale, 'confirmRemoveDeviceBody').split('{device}');

  return (
    <DeviceDialog
      locale={locale}
      title={t(locale, 'confirmRemoveDeviceTitle')}
      testId="device-remove-dialog"
      descriptionId={descId}
      onClose={onClose}
    >
      <p id={descId}>
        {beforeDevice}<bdi>{formatPrimaryId(device)}</bdi>{afterDevice}
      </p>
      <footer>
        <button type="button" className="rd-text-action secondary" onClick={onClose}>
          {t(locale, 'cancel')}
        </button>
        <button
          type="button"
          className="rd-text-action danger"
          data-testid="device-remove-confirm"
          onClick={() => { onConfirm(device.key); onClose(); }}
        >
          {t(locale, 'removeDevice')}
        </button>
      </footer>
    </DeviceDialog>
  );
}
