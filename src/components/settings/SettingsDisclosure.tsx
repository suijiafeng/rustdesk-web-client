import { createContext, useContext, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

export type SettingsGroupId = 'style' | 'input' | 'security' | 'lock' | 'storage' | 'diagnostics';

export const SettingsGroups = createContext<{
  expanded?: SettingsGroupId;
  toggle: (group: SettingsGroupId) => void;
} | null>(null);

export function SettingsGroup({ title, testId, children }: {
  title: string;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <section className="rd-settings-group" data-testid={testId}>
      <h3>{title}</h3>
      <div className="rd-settings-rows">{children}</div>
    </section>
  );
}

export function SettingsDisclosure({ title, testId, group, status, children }: {
  title: string;
  testId: string;
  group: SettingsGroupId;
  status?: string;
  children: ReactNode;
}) {
  const groups = useContext(SettingsGroups);
  const open = groups ? groups.expanded === group : undefined;
  return (
    <details className="rd-settings-disclosure" data-group={group} open={open}>
      <summary
        data-testid={testId}
        onClick={event => {
          if (!groups) return;
          event.preventDefault();
          groups.toggle(group);
        }}
        onKeyDown={event => {
          if (!groups) return;
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          if (open !== (event.key === 'ArrowRight')) groups.toggle(group);
        }}
      >
        <span>{title}</span>
        <span className="rd-setting-value">{!open && status}</span>
        <ChevronRight size={16} aria-hidden="true" />
      </summary>
      <div className="rd-settings-children">{children}</div>
    </details>
  );
}
