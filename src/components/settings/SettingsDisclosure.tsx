import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

export function SettingsDisclosure({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <details className="rd-settings-card rd-settings-disclosure">
      <summary data-testid={testId}>
        {title}
        <ChevronRight size={16} aria-hidden="true" />
      </summary>
      {children}
    </details>
  );
}
