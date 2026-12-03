// "Linha do tempo": the last 80 timeline entries, newest first. The reducer stores emoji
// icons; they map to lucide icons here (unknown ones are shown as text).
import { memo } from 'react';
import {
  Brain, CircleX, Cog, Dot, Hand, Info, Play, Plug, Puzzle, RadioTower, Rocket, SquareCheck, TriangleAlert, Wrench,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { fmtClock, fmtMs } from '@/lib/format';
import type { SessionState } from '@/store/types';
import { Note, Section } from './Section';

const ICONS: Record<string, [LucideIcon, string]> = {
  '▶': [Play, 'text-info'],
  '■': [SquareCheck, 'text-ok'],
  '✖': [CircleX, 'text-err'],
  '💭': [Brain, 'text-think'],
  '🔧': [Wrench, 'text-tool'],
  '⚠': [TriangleAlert, 'text-warn'],
  'ℹ': [Info, 'text-muted-foreground'],
  '✋': [Hand, 'text-warn'],
  '📡': [RadioTower, 'text-info'],
  '🚀': [Rocket, 'text-ok'],
  '🧩': [Puzzle, 'text-think'],
  '🔌': [Plug, 'text-tool'],
  '⚙': [Cog, 'text-muted-foreground'],
  '•': [Dot, 'text-muted-foreground'],
};

function TlIcon({ icon }: { icon?: string }) {
  const hit = ICONS[(icon || '•').replace(/️/g, '')];
  if (!hit) return <span className="text-center text-[11px] leading-none">{icon}</span>;
  const [Icon, cls] = hit;
  return <Icon className={cn('size-3.5 self-center', cls)} aria-hidden />;
}

function TimelineSectionImpl({ s }: { s: SessionState; n: number; last: number }) {
  const items = s.timeline.slice(-80).reverse();
  return (
    <Section id="timeline" title="Linha do tempo">
      {!items.length ? <Note>Nada ainda.</Note> : (
        <div className="grid grid-cols-[58px_14px_minmax(0,1fr)_auto] items-baseline gap-x-1.5 gap-y-[3px] text-xs">
          {items.map((t, i) => (
            <div key={`${t.ts}-${i}`} className="contents">
              <span className="font-mono text-[11px] text-faint tabular-nums">{fmtClock(t.ts)}</span>
              <TlIcon icon={t.icon} />
              <span className="truncate text-text-2" title={t.label}>{t.label}</span>
              <span className="text-right font-mono text-[11px] text-muted-foreground tabular-nums">{t.durationMs != null ? fmtMs(t.durationMs) : ''}</span>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}
export const TimelineSection = memo(TimelineSectionImpl);
