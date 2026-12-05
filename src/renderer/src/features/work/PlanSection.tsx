// The agent's plan (Claude's TodoWrite, Codex's plan) with its progress.
import { memo } from 'react';
import { Circle, CircleCheck, CirclePlay } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { SessionState } from '@/store/types';
import { Section } from '@/features/inspector/Section';

function PlanSectionImpl({ s }: { s: SessionState; v: number }) {
  const plan = s.plan;
  const steps = plan?.steps || [];
  if (!plan || (!steps.length && !plan.explanation)) return null;
  const completed = steps.filter((x) => x.status === 'completed').length;
  return (
    <Section id="plan" title="Plano" actions={steps.length ? <span className="text-[11px] text-muted-foreground tabular-nums" title="passos concluídos">{completed}/{steps.length}</span> : null}>
      {plan.explanation ? <div className="mb-1.5 text-xs break-words text-text-2">{plan.explanation}</div> : null}
      <div className="flex flex-col gap-0.5">
        {steps.map((st, i) => {
          const done = st.status === 'completed';
          const doing = /progress/i.test(st.status);
          const Icon = done ? CircleCheck : doing ? CirclePlay : Circle;
          return (
            <div key={i} className={cn('flex items-start gap-2 text-xs', done ? 'text-muted-foreground line-through' : doing ? 'font-semibold text-foreground' : 'text-text-2')}>
              <Icon className={cn('mt-0.5 size-3.5 shrink-0', done ? 'text-ok' : doing ? 'text-info' : 'text-faint')} aria-label={done ? 'concluída' : doing ? 'em andamento' : 'pendente'} />
              <span className="min-w-0 break-words">{st.text}</span>
            </div>
          );
        })}
      </div>
    </Section>
  );
}
export const PlanSection = memo(PlanSectionImpl);
