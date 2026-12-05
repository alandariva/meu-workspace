// Building blocks of "Configurações": a group of rows with a title, and one row (title,
// description and its control). Rows hide themselves when a search is on and they don't match.
import { createContext, useContext, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** The ids of the rows the search matched; null when there is no search. */
export const SettingsFilter = createContext<Set<string> | null>(null);

export function useRowVisible(id: string): boolean {
  const filter = useContext(SettingsFilter);
  return !filter || filter.has(id);
}

export function SettingGroup({ title, ids, children, action }: { title: string; ids: string[]; children: ReactNode; action?: ReactNode }) {
  const filter = useContext(SettingsFilter);
  if (filter && !ids.some((id) => filter.has(id))) return null;
  return (
    <section className="mb-8 last:mb-2" aria-label={title}>
      <div className="mb-1 flex min-h-7 items-center justify-between gap-3">
        <h3 className="text-[13px] font-semibold text-foreground">{title}</h3>
        {action}
      </div>
      <div className="divide-y divide-border">{children}</div>
    </section>
  );
}

interface RowProps {
  id: string;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  /** 'stacked': the control goes under the text, full width (previews, lists). */
  layout?: 'inline' | 'stacked';
  className?: string;
}

export function SettingRow({ id, title, description, children, layout = 'inline', className }: RowProps) {
  if (!useRowVisible(id)) return null;
  const text = (
    <div className="min-w-0">
      <div className="text-[13px] text-foreground">{title}</div>
      {description && <div className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</div>}
    </div>
  );
  if (layout === 'stacked') {
    return (
      <div className={cn('py-4', className)} data-setting={id}>
        {text}
        <div className="mt-3">{children}</div>
      </div>
    );
  }
  return (
    <div className={cn('flex items-center justify-between gap-8 py-3.5', className)} data-setting={id}>
      {text}
      <div className="flex shrink-0 items-center">{children}</div>
    </div>
  );
}
