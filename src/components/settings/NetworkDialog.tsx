import { Server, X } from 'lucide-react';
import { useContext, useId, type FormEventHandler, type ReactNode } from 'react';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { t, type Locale } from '../../lib/i18n';
import { MobileSettingsContext } from './MobileSettingsContext';

export function NetworkDialog({
  locale, title, testId, submitLabel, submitTestId, cancelTestId, onClose, onSubmit, children,
  changed = false, busy = false, cancelDisabled = false, submitDisabled = false, fromHome = false,
}: {
  locale: Locale;
  title: string;
  testId: string;
  submitLabel: string;
  submitTestId: string;
  cancelTestId?: string;
  onClose: () => void;
  onSubmit: FormEventHandler<HTMLFormElement>;
  children: ReactNode;
  changed?: boolean;
  busy?: boolean;
  cancelDisabled?: boolean;
  submitDisabled?: boolean;
  fromHome?: boolean;
}) {
  const mobileSettings = useContext(MobileSettingsContext) !== null;
  const titleId = useId();
  const dialogRef = useDialogFocus(onClose);
  const heading = <h2 id={titleId} className="text-base font-semibold text-[var(--ink)] m-0">{title}</h2>;

  return (
    <div
      className={fromHome ? 'rd-password-scrim' : 'rd-password-scrim rd-server-editor'}
      data-input-scope="local"
      onClick={event => {
        if (event.target === event.currentTarget && !changed && !busy) onClose();
      }}
    >
      <form
        ref={dialogRef}
        autoComplete="off"
        tabIndex={-1}
        className={mobileSettings ? 'rd-password-dialog rd-settings-dialog' : 'rd-password-dialog'}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy}
        data-testid={testId}
        data-input-scope="local"
        onSubmit={onSubmit}
      >
        {mobileSettings ? heading : (
          <div className="flex items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-2">
              {fromHome && <Server size={17} className="text-[var(--accent)]" />}
              {heading}
            </div>
            <button
              type="button"
              className="w-9 h-9 inline-flex items-center justify-center rounded-lg border-0 bg-transparent text-[var(--ink-soft)] hover:bg-[var(--rd-hover-bg)]"
              aria-label={t(locale, 'close')}
              disabled={cancelDisabled}
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </div>
        )}

        <div className="rd-server-fields flex flex-col gap-3" data-dialog-scroll={mobileSettings || undefined}>
          {children}
        </div>

        <footer className={mobileSettings ? undefined : 'flex items-center justify-end gap-2 mt-4'}>
          <button
            type="button"
            className={mobileSettings ? 'rd-btn' : 'rd-btn min-h-[42px]'}
            data-dialog-initial-focus={mobileSettings || undefined}
            data-testid={cancelTestId}
            disabled={cancelDisabled}
            onClick={onClose}
          >
            {t(locale, 'cancel')}
          </button>
          <button
            type="submit"
            className={mobileSettings ? 'rd-btn primary' : 'rd-btn primary min-h-[42px] min-w-[88px]'}
            data-testid={submitTestId}
            disabled={busy || submitDisabled}
          >
            {submitLabel}
          </button>
        </footer>
      </form>
    </div>
  );
}
