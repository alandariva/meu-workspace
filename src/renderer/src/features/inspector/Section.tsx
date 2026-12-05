// Building blocks of the inspector: collapsible sections (open/closed state lives in the
// Inspector component and survives session switches), key/value grids, notes and bars.
import { createContext, useContext, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';

export interface CollapseState { collapsed: Set<string>; toggle: (key: string) => void }
export const CollapseContext = createContext<CollapseState>({ collapsed: new Set(), toggle: () => {} });
export const useCollapse = () => useContext(CollapseContext);

/** `summary`: shown in place of the content while the section is closed; clicking it opens it. */
export function Section({ id, title, actions, summary, children, className }: { id: string; title: ReactNode; actions?: ReactNode; summary?: ReactNode; children: ReactNode; className?: string }) {
  const { collapsed, toggle } = useCollapse();
  const open = !collapsed.has(id);
  return (
    <Collapsible open={open} onOpenChange={() => toggle(id)} asChild>
      <section className={cn('border-b border-border px-3.5 py-2.5', className)} data-section={id}>
        <div className="flex min-h-6 items-center justify-between gap-2">
          <CollapsibleTrigger className="-ml-1 flex min-w-0 items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium tracking-[0.08em] text-muted-foreground uppercase hover:text-foreground">
            {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
            <span className="truncate">{title}</span>
          </CollapsibleTrigger>
          {actions ? <div className="flex shrink-0 items-center gap-0.5">{actions}</div> : null}
        </div>
        {!open && summary ? <CollapsibleTrigger className="mt-1 block w-full rounded text-left hover:bg-surface-hover">{summary}</CollapsibleTrigger> : null}
        <CollapsibleContent className="pt-2">{children}</CollapsibleContent>
      </section>
    </Collapsible>
  );
}

/** Two-column key / value grid. Rows with an empty value are skipped. */
export function KV({ rows, className, keyWidth = 110 }: { rows: [ReactNode, ReactNode, ('mono' | 'sans')?][]; className?: string; keyWidth?: number }) {
  const shown = rows.filter(([, v]) => v != null && v !== '' && v !== false);
  if (!shown.length) return null;
  return (
    <div className={cn('grid gap-x-2 gap-y-[3px] text-xs', className)} style={{ gridTemplateColumns: `${keyWidth}px minmax(0,1fr)` }}>
      {shown.map(([k, v, font], i) => (
        <div key={i} className="contents">
          <span className="text-muted-foreground">{k}</span>
          <span className={font === 'sans' ? 'text-xs break-words text-text-2' : 'font-mono text-[11.5px] break-all text-text-2'}>{v}</span>
        </div>
      ))}
    </div>
  );
}

export function Note({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('text-xs text-muted-foreground', className)}>{children}</div>;
}

export function SubLabel({ children, className, onClick }: { children: ReactNode; className?: string; onClick?: () => void }) {
  const cls = cn('mb-1 flex items-center gap-1 text-[10.5px] tracking-[0.06em] text-muted-foreground uppercase', onClick && 'cursor-pointer hover:text-foreground', className);
  return onClick
    ? <button type="button" className={cls} onClick={onClick}>{children}</button>
    : <div className={cls}>{children}</div>;
}

/** A row of small inline facts ("turno: 3 s", "ferramentas: 2"…). */
export function Facts({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-text-2', className)}>{children}</div>;
}

/** Thin meter: `pct` filled in `color` over a neutral track. */
export function Meter({ pct, color, className, title }: { pct: number; color: string; className?: string; title?: string }) {
  return (
    <div className={cn('h-[5px] w-full overflow-hidden rounded-full bg-surface-3', className)} title={title}>
      <div className="h-full rounded-full transition-[width]" style={{ width: `${Math.max(0, Math.min(100, pct))}%`, background: color }} />
    </div>
  );
}
