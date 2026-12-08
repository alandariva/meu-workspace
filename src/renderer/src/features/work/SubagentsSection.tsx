import { ChevronRight, GitFork } from 'lucide-react';
import { Facts, Meter, Note, Section } from '@/features/inspector/Section';
import { fmtClock, fmtInt, fmtMs, fmtTokens, truncate } from '@/lib/format';
import { useApp } from '@/store/app-store';
import { isSubagentActive } from '@/store/session';
import type { Subagent, SubagentStatus } from '@/store/types';

const STATUS: Record<SubagentStatus, { label: string; color: string }> = {
  pending: { label: 'Iniciando', color: 'text-muted-foreground' },
  running: { label: 'Em andamento', color: 'text-info' },
  waiting: { label: 'Aguardando', color: 'text-warn' },
  completed: { label: 'Concluído', color: 'text-ok' },
  failed: { label: 'Falhou', color: 'text-err' },
  stopped: { label: 'Interrompido', color: 'text-warn' },
  lost: { label: 'Sem conexão', color: 'text-muted-foreground' },
};

const ACTIVITY_STATUS = { running: 'Em andamento', completed: 'Concluída', failed: 'Falhou', stopped: 'Interrompida' };

function ContextUsage({ agent }: { agent: Subagent }) {
  const { contextUsed, contextWindow, contextIsInput } = agent;
  const pct = contextUsed != null && contextWindow ? contextUsed / contextWindow * 100 : null;
  return (
    <div className="min-w-0 space-y-1">
      <div className="text-[11px] text-muted-foreground">{contextIsInput ? 'Entrada no último pedido' : 'Contexto usado'}</div>
      {contextUsed != null || contextWindow != null ? (
        <div className="font-mono text-xs tabular-nums" title={pct != null ? `${Math.round(pct)}% da janela` : 'Janela de contexto não informada pelo CLI'}>
          {fmtTokens(contextUsed)} / {fmtTokens(contextWindow)}
        </div>
      ) : <Note>Não informado</Note>}
      {pct != null ? <Meter pct={pct} color={pct >= 90 ? 'var(--warn)' : 'var(--info)'} /> : null}
    </div>
  );
}

function AgentRow({ agent, parent, now }: { agent: Subagent; parent?: Subagent; now: number }) {
  const state = STATUS[agent.status] || STATUS.pending;
  const title = agent.name || agent.description || `Subagente ${agent.id.slice(-7)}`;
  const latest = agent.activity.reduce<(typeof agent.activity)[number] | undefined>(
    (last, event) => !last || event.ts >= last.ts ? event : last, undefined,
  );
  const duration = isSubagentActive(agent.status)
    ? Math.max(0, now - agent.startedAt)
    : agent.durationMs ?? Math.max(0, (agent.endedAt ?? agent.updatedAt) - agent.startedAt);
  const total = agent.totalTokens ?? agent.observedTokens;
  const tokenCounts = [
    ['Entrada', agent.inputTokens], ['Cache de entrada', agent.cachedTokens],
    ['Saída', agent.outputTokens], ['Raciocínio', agent.reasoningTokens],
  ] as const;
  return (
    <details className="group rounded-md border border-border bg-surface-2">
      <summary className="block cursor-pointer list-none space-y-2 px-2.5 py-2 [&::-webkit-details-marker]:hidden">
        <div className="flex min-w-0 items-start gap-1.5">
          <ChevronRight aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground group-open:rotate-90" />
          <div className="min-w-0 flex-1">
            <div className="break-words text-xs font-medium" title={agent.id}>{title}</div>
            <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px]">
              <span className={state.color}>{state.label}</span>
              <span className="font-mono text-muted-foreground">{fmtMs(duration)}</span>
            </div>
          </div>
        </div>
        {latest || agent.lastTool || agent.progress ? (
          <div className="truncate text-xs text-text-2" title={latest?.detail || agent.progress || agent.lastTool}>
            {latest ? truncate([latest.label, latest.detail].filter(Boolean).join(' · '), 180) : agent.lastTool || agent.progress}
          </div>
        ) : null}
        <div className="grid grid-cols-2 gap-2">
          <ContextUsage agent={agent} />
          <div className="min-w-0 space-y-1">
            <div className="text-[11px] text-muted-foreground">{agent.totalTokens == null && agent.observedTokens != null ? 'Tokens observados' : 'Tokens acumulados'}</div>
            {total != null
              ? <div className="font-mono text-xs tabular-nums" title={fmtInt(total)}>{fmtTokens(total)}</div>
              : <Note>Não informado</Note>}
          </div>
        </div>
      </summary>
      <div className="space-y-2 border-t border-border px-2.5 py-2">
        <Facts className="mt-0">
          {parent ? <span className="inline-flex min-w-0 items-center gap-1"><GitFork aria-hidden="true" className="size-3 shrink-0" />{parent.name || parent.description || parent.id}</span> : null}
          {agent.model ? <span>{agent.model}{agent.effort ? ` · ${agent.effort}` : ''}</span> : null}
          {agent.toolUses != null ? <span>{fmtInt(agent.toolUses)} chamadas de ferramenta</span> : null}
        </Facts>
        {agent.description && agent.description !== title ? <Note>{agent.description}</Note> : null}
        {agent.prompt ? (
          <details className="rounded border border-border px-2 py-1.5 text-xs">
            <summary className="cursor-pointer text-text-2">Tarefa delegada</summary>
            <p className="mt-1 max-h-48 overflow-y-auto break-words whitespace-pre-wrap">{agent.prompt}</p>
          </details>
        ) : null}
        {agent.progress ? <Note>{agent.progress}</Note> : null}
        {agent.observationError ? <Note>O CLI não conectou ao fluxo de atividade deste subagente.</Note> : null}
        {tokenCounts.some(([, value]) => value != null) ? (
          <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-[11px]">
            {tokenCounts.map(([label, value]) => value != null ? (
              <div key={label}>
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="font-mono tabular-nums" title={fmtInt(value)}>{fmtTokens(value)}</dd>
              </div>
            ) : null)}
          </dl>
        ) : null}
        {agent.summary ? <p className="max-h-48 overflow-y-auto break-words whitespace-pre-wrap text-xs">{agent.summary}</p> : null}
        {agent.activity.length ? (
          <ol aria-label="Atividade do subagente" className="max-h-72 space-y-1.5 overflow-y-auto">
            {[...agent.activity].reverse().map((event) => (
              <li key={event.id} className="rounded border border-border px-2 py-1.5">
                <div className="flex flex-wrap justify-between gap-x-1.5 text-xs">
                  <span className="min-w-0 break-words">{event.label}</span>
                  <span className="text-[11px] text-muted-foreground">{[event.status && ACTIVITY_STATUS[event.status], fmtClock(event.ts)].filter(Boolean).join(' · ')}</span>
                </div>
                {event.detail ? <div className="mt-1 max-h-40 overflow-y-auto break-words whitespace-pre-wrap text-[11px] text-text-2">{event.detail}</div> : null}
              </li>
            ))}
          </ol>
        ) : null}
      </div>
    </details>
  );
}

export function SubagentsSection({ agents }: { agents: Subagent[] }) {
  const active = agents.filter((agent) => isSubagentActive(agent.status));
  useApp((store) => active.length ? store.clock : 0);
  if (!agents.length) return null;
  const now = Date.now();
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const ordered = [...active, ...agents.filter((agent) => !isSubagentActive(agent.status)).reverse()];
  return (
    <Section id="subagents" title={active.length ? `Subagentes (${active.length} ativos)` : 'Subagentes'}>
      <div className="space-y-1.5">
        {ordered.map((agent) => <AgentRow key={agent.id} agent={agent} parent={agent.parentId ? byId.get(agent.parentId) : undefined} now={now} />)}
      </div>
    </Section>
  );
}
