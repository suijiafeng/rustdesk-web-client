import { Component, type ReactNode } from 'react';
import { recordIssue } from '../lib/errorLog';
import { t, type Locale } from '../lib/i18n';

interface PanelErrorBoundaryProps {
  locale: Locale;
  variant?: 'dialog' | 'panel' | 'inline';
  hideDialog?: boolean;
  onClose?: () => void;
  resetKey?: string | number | boolean | null;
  children: ReactNode;
}

interface PanelErrorBoundaryState {
  failed: boolean;
}

function openErrorDialog(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  const opener = document.activeElement;
  dialog.showModal();
  dialog.querySelector('button')?.focus({ preventScroll: true });
  return () => {
    dialog.close();
    if (document.activeElement === document.body && opener instanceof HTMLElement && opener.isConnected) {
      opener.focus({ preventScroll: true });
    }
  };
}

/** A panel failure must not unmount the active remote desktop session. */
export class PanelErrorBoundary extends Component<PanelErrorBoundaryProps, PanelErrorBoundaryState> {
  override state: PanelErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): PanelErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    void recordIssue('logRuntime', error, 'warning');
  }

  override componentDidUpdate(prevProps: PanelErrorBoundaryProps): void {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  private readonly handleAction = () => {
    this.setState({ failed: false });
    this.props.onClose?.();
  };

  override render(): ReactNode {
    const { locale, variant = 'dialog', onClose, children } = this.props;
    if (!this.state.failed) return children;

    const title = t(locale, 'lazyLoadErrorTitle');
    const action = (
      <button type="button" className="rd-text-action" onClick={this.handleAction}>
        {t(locale, onClose ? 'close' : 'retryPanel')}
      </button>
    );

    if (variant === 'inline') {
      return (
        <div
          className="restart-notice"
          role="alert"
          data-testid="lazy-load-error"
          data-session-notice
          data-input-scope="local"
          onPointerDown={e => e.stopPropagation()}
        >
          <span>{title}</span>
          {action}
        </div>
      );
    }

    const message = (
      <>
        <h2 className="text-base font-medium text-[var(--ink)] m-0 mb-2">{title}</h2>
        <div className="flex justify-end">{action}</div>
      </>
    );

    if (variant === 'panel') {
      return (
        <div className="rd-mobile-shell rd-settings-desktop flex items-center justify-center p-4" data-input-scope="local">
          <div role="alert" data-testid="lazy-load-error" className="rd-password-dialog" onPointerDown={e => e.stopPropagation()}>
            {message}
          </div>
        </div>
      );
    }

    if (this.props.hideDialog) return null;
    return (
      <dialog
        ref={openErrorDialog}
        role="alertdialog"
        aria-label={title}
        data-testid="lazy-load-error"
        className="session-confirm"
        data-session-confirm
        data-input-scope="local"
        onKeyDown={e => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Tab') {
            // The only action must stay reachable even with keyboard navigation disabled.
            e.preventDefault();
            e.currentTarget.querySelector('button')?.focus({ preventScroll: true });
          } else if (e.key === 'Escape') {
            e.preventDefault();
            if (!e.repeat && onClose) this.handleAction();
          }
        }}
        onCancel={e => {
          e.preventDefault();
          if (onClose) this.handleAction();
        }}
        onPointerDown={e => e.stopPropagation()}
        onClick={e => {
          e.stopPropagation();
          if (e.target === e.currentTarget && onClose) this.handleAction();
        }}
      >
        <div className="session-confirm-content">{message}</div>
      </dialog>
    );
  }
}
