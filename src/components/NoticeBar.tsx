import { useId, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { t, type Locale } from '../lib/i18n';

type Props = {
  locale: Locale;
  id: string;
  message: string;
  description?: string;
  initiallyExpanded?: boolean;
  actionId?: string;
  dismissId?: string;
  onDismiss: () => void;
  alert?: boolean;
} & (
  | { action: string; onAction: () => void; children?: never }
  | { action?: string; onAction?: never; children: ReactNode }
);

export function NoticeBar({
  locale, id, message, description, initiallyExpanded = false, action, actionId, dismissId, onAction, onDismiss, alert, children,
}: Props) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const detailsId = useId();
  return (
    <div className="rd-notice" data-testid={id}>
      <span role={alert ? 'alert' : 'status'} title={description}>
        {message}
        {description && <span className="sr-only"> {description}</span>}
      </span>
      <div className="flex items-center ml-auto">
        <button type="button" className="rd-text-action" data-testid={actionId}
          aria-expanded={onAction ? undefined : expanded} aria-controls={onAction ? undefined : detailsId}
          onClick={onAction ?? (() => setExpanded(!expanded))}>
          {expanded ? t(locale, 'noticeCollapse') : action ?? t(locale, 'noticeHelp')}
        </button>
        <button type="button" className="rd-text-action secondary" data-testid={dismissId}
          title={t(locale, 'close')} aria-label={t(locale, 'close')} onClick={onDismiss}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      {!onAction && <div className="rd-notice-details" id={detailsId} hidden={!expanded}>{children}</div>}
    </div>
  );
}
