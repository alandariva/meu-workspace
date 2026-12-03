// Small square icon button with a tooltip, used in the sidebar section headers.
import { forwardRef, type ComponentProps, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

type Props = ComponentProps<'button'> & { tip: ReactNode; side?: 'top' | 'bottom' | 'left' | 'right' };

export const IconButton = forwardRef<HTMLButtonElement, Props>(function IconButton({ tip, side = 'bottom', className, children, ...rest }, ref) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          ref={ref}
          type="button"
          className={cn(
            'inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground focus-visible:outline-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-3.5',
            className,
          )}
          aria-label={typeof tip === 'string' ? tip : undefined}
          {...rest}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side={side} className="max-w-[300px] whitespace-pre-line">{tip}</TooltipContent>
    </Tooltip>
  );
});

export function SectionTitle({ title, children, className }: { title: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex h-7 shrink-0 items-center justify-between gap-2 pr-2.5 pl-3.5 text-[11px] font-medium tracking-[.8px] text-muted-foreground uppercase', className)}>
      <span className="min-w-0 truncate">{title}</span>
      <span className="flex shrink-0 items-center gap-0.5">{children}</span>
    </div>
  );
}
