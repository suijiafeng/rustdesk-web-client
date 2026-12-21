import { Component, Suspense, type ReactNode } from 'react';
import { recordIssue } from '../lib/errorLog';
import { t, type Locale } from '../lib/i18n';

export interface LazyBoundaryProps {
  locale: Locale;
  fallback?: ReactNode;
  variant?: 'dialog' | 'panel' | 'inline';
  onClose?: () => void;
  resetKey?: string | number | boolean | null;
  children: ReactNode;
}

interface LazyBoundaryState {
  failed: boolean;
}

/**
 * Isolates dynamic-import chunk load failures so stale tabs or PWA sessions
 * never crash the whole page or interrupt an active remote desktop session.
 */
export class LazyBoundary extends Component<LazyBoundaryProps, LazyBoundaryState> {
  override state: LazyBoundaryState = { failed: false };

  static getDerivedStateFromError(): LazyBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    void recordIssue('logRuntime', error, 'warning');
  }

  override componentDidUpdate(prevProps: LazyBoundaryProps): void {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  private readonly handleDismiss = () => {
    this.setState({ failed: false });
    this.props.onClose?.();
  };

  override render(): ReactNode {
    const { locale, fallback = null, variant = 'dialog', onClose, children } = this.props;
    if (!this.state.failed) {
      return <Suspense fallback={fallback}>{children}</Suspense>;
    }

    const title = t(locale, 'lazyLoadErrorTitle');
    const body = t(locale, 'lazyLoadErrorBody');
    const refreshLabel = t(locale, 'refreshPage');
    const closeLabel = t(locale, 'close');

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
          <button type="button" className="rd-text-action" onClick={() => window.location.reload()}>
            {refreshLabel}
          </button>
          {onClose && (
            <button type="button" className="rd-text-action secondary" onClick={this.handleDismiss}>
              {closeLabel}
            </button>
          )}
        </div>
      );
    }

    const card = (
      <div
        role="alert"
        data-testid="lazy-load-error"
        className="rd-password-dialog"
        onPointerDown={e => e.stopPropagation()}
      >
        <h2 className="text-base font-medium text-[var(--ink)] m-0 mb-2">{title}</h2>
        <p className="mt-0 mb-4 text-[13px] leading-5 text-[var(--ink-soft)]">{body}</p>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {onClose && (
            <button type="button" className="rd-text-action secondary" onClick={this.handleDismiss}>
              {closeLabel}
            </button>
          )}
          <button type="button" className="rd-text-action" onClick={() => window.location.reload()}>
            {refreshLabel}
          </button>
        </div>
      </div>
    );

    if (variant === 'panel') {
      return (
        <div className="rd-mobile-shell rd-settings-desktop flex items-center justify-center p-4" data-input-scope="local">
          {card}
        </div>
      );
    }

    return (
      <div
        className="rd-password-scrim"
        data-input-scope="local"
        onClick={e => {
          if (e.target === e.currentTarget && onClose) this.handleDismiss();
        }}
      >
        {card}
      </div>
    );
  }
}
