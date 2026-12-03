// Small status pill and spinner shared by the chat cards and the inspector.
import type { ReactNode } from 'react';
import { LoaderCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

export function Pill({ tone = 'muted', children, className, title }: { tone?: 'ok' | 'err' | 'warn' | 'info' | 'muted'; children: ReactNode; className?: string; title?: string }) {
  const tones = {
    ok: 'bg-ok/15 text-ok', err: 'bg-err/15 text-err', warn: 'bg-warn/15 text-warn', info: 'bg-info/15 text-info', muted: 'bg-surface-3 text-text-2',
  };
  return <span title={title} className={cn('inline-flex items-center rounded px-1.5 py-px text-[10.5px] leading-4 font-medium whitespace-nowrap', tones[tone], className)}>{children}</span>;
}

export const Spinner = ({ className }: { className?: string }) => <LoaderCircle className={cn('size-3.5 shrink-0 animate-spin text-info', className)} />;

