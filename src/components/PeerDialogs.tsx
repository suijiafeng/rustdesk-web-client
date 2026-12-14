import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { formatPrimaryId, type SavedDevice } from '../lib/devices';
import { t, type Locale } from '../lib/i18n';
import { DeviceIdentifier } from './DeviceIdentifier';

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

  useLayoutEffect(() => {
    const el = dialogRef.current;
    el?.showModal();
    const input = el?.querySelector('input');
    (input ?? el?.querySelector('footer button'))?.focus();
    input?.select();
    return () => el?.close();
  }, []);

  return createPortal(
    <dialog
      ref={dialogRef}
      className="session-confirm"
      data-session-confirm
      data-testid={testId}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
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
          <button type="button" className="dialog-close" aria-label={t(locale, 'close')} onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        {children}
      </div>
    </dialog>,
    document.fullscreenElement ?? document.body,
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
        className="rd-input mb-5"
        readOnly
        value={text}
        aria-label={label}
        aria-describedby={descId}
        data-testid="device-copy-text"
        onClick={event => event.currentTarget.select()}
      />
      <footer>
        <button type="button" className="rd-btn primary" onClick={onClose}>{t(locale, 'close')}</button>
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

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    onSave(device.key, draft);
    onClose();
  };

  return (
    <DeviceDialog locale={locale} title={t(locale, 'editAliasAction')} testId="device-rename-dialog" onClose={onClose}>
      <form onSubmit={handleSubmit}>
        <div className="mt-3 mb-5">
          <div className="flex items-center gap-1 text-xs text-[var(--ink-soft)] mb-2 font-mono-tabular" id={descId}>
            {device.hostname && <><bdi className="truncate" title={device.hostname}>{device.hostname}</bdi> · </>}
            <DeviceIdentifier device={device} className={device.hostname ? 'shrink-0 max-w-[70%]' : 'max-w-full'} />
          </div>
          <input
            type="text"
            className="rd-input"
            data-testid="device-rename-input"
            aria-label={t(locale, 'editAliasAction')}
            aria-describedby={descId}
            value={draft}
            placeholder={t(locale, 'editAliasPlaceholder')}
            maxLength={64}
            onChange={event => setDraft(event.target.value)}
          />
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
        <button type="button" className="rd-btn" onClick={onClose}>
          {t(locale, 'cancel')}
        </button>
        <button
          type="button"
          className="rd-btn danger"
          data-testid="device-remove-confirm"
          onClick={() => { onConfirm(device.key); onClose(); }}
        >
          {t(locale, 'removeDevice')}
        </button>
      </footer>
    </DeviceDialog>
  );
}
