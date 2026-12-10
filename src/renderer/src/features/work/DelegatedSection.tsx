// "Agentes delegados" in the Trabalho tab: the agents this session started with the agents tools
// (src/main/orchestrator.js), each one a session of its own that can be opened or stopped. In such
// a session (a worker), who started it instead.
import { useMemo, type ReactNode } from 'react';
import { CornerLeftUp, ExternalLink, Square } from 'lucide-react';
import { Meter, Note, Section } from '@/features/inspector/Section';
import { PROV_BG } from '@/features/project/shared';
import { fmtClock, fmtInt, fmtMs, fmtRelative, fmtTokens, PROVIDER_META, truncate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { sessions, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { Delegation, DelegationStatus, SessionMeta, SessionState } from '@/store/types';

export const DELEGATION_STATUS: Record<DelegationStatus, { label: string; color: string }> = {
  starting: { label: 'Iniciando', color: 'text-muted-foreground' },
  running: { label: 'Em andamento', color: 'text-info' },
  waiting: { label: 'Aguardando você', color: 'text-warn' },
  completed: { label: 'Concluído', color: 'text-ok' },
  failed: { label: 'Falhou', color: 'text-err' },
  stopped: { label: 'Parado', color: 'text-warn' },
  interrupted: { label: 'Interrompido (o app fechou)', color: 'text-warn' },
  limit: { label: 'Limite de uso atingido', color: 'text-err' },
};

export const isDelegationActive = (status?: DelegationStatus) => status === 'starting' || status === 'running' || status === 'waiting';

const statusOf = (d: Delegation) => DELEGATION_STATUS[d.status] || { label: d.status, color: 'text-muted-foreground' };
const modelOf = (m: SessionMeta) => m.resolvedModel || (m.model && m.model !== 'default' ? m.model : null);

/** The effort a worker runs with; 'default' means the CLI/endpoint's own choice (nothing was sent). */
const effortOf = (m: SessionMeta) => (m.effort && m.effort !== 'default' ? m.effort : null);

/** Live context use of a worker session: its live reading, else the last /context-style breakdown. */
function contextOf(id: string) {
  const w = sessions.get(id);
  const used = w?.contextLive?.used ?? w?.context?.total;
  const window = w?.contextLive?.window || w?.context?.max;
  return used != null ? { used, window, approximate: !!w?.contextLive?.approximate } : null;
}

const contextColor = (pct: number) => (pct >= 90 ? 'var(--err)' : pct >= 70 ? 'var(--warn)' : 'var(--info)');

/** "12k / 200k" + meter + % — the same numbers the worker's own session shows. */
function WorkerContext({ id }: { id: string }) {
  // Re-render when this worker's session ticks (usage/context events bump its counter).
  useApp((st) => st.ticks[id] || 0);
  const c = contextOf(id);
  if (!c) return null;
  const win = c.window;
  const pct = win ? (c.used / win) * 100 : null;
  const label = win ? fmtTokens(c.used) + ' / ' + fmtTokens(win) : fmtTokens(c.used);
  const title =
    'Contexto do agente: ' +
    fmtInt(c.used) +
    (pct != null && win ? ' de ' + fmtInt(win) + ' tokens (' + pct.toFixed(1) + '%)' : ' tokens') +
    (c.approximate ? ' — aproximado' : '');
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={title}>
      <span className="font-mono tabular-nums">{label}</span>
      {pct != null ? (
        <>
          <Meter pct={pct} color={contextColor(pct)} className="w-10 shrink-0" />
          <span className="tabular-nums">{pct.toFixed(0)}%</span>
        </>
      ) : null}
      {c.approximate ? 'aprox.' : null}
    </span>
  );
}

/** Running: how long the current run takes; finished: when it ended. */
function When({ d, now }: { d: Delegation; now: number }) {
  if (isDelegationActive(d.status)) return <span className="font-mono tabular-nums">{fmtMs(now - (d.startedAt ?? d.createdAt))}</span>;
  const at = d.result?.at ?? d.updatedAt;
  const rel = fmtRelative(at);
  return <span title={`às ${fmtClock(at)}`}>{rel === 'agora' ? 'agora' : `há ${rel}`}</span>;
}

/** A worker stopped by a usage limit that resumes on its own after the reset. */
function ResumeAt({ d }: { d: Delegation }) {
  if (!d.resumeAt) return null;
  return <span className="text-info/80" title="O limite de uso reseta e o agente continua a tarefa sozinho; Parar cancela">retoma às {fmtClock(d.resumeAt)}</span>;
}

function IconButton({ title, onClick, className, children }: { title: string; onClick: () => void; className?: string; children: ReactNode }) {
  return (
    <button type="button" title={title} aria-label={title} onClick={onClick} className={cn('flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-surface-hover hover:text-foreground', className)}>
      {children}
    </button>
  );
}

function WorkerRow({ m, now }: { m: SessionMeta; now: number }) {
  const d = m.delegation!;
  const st = statusOf(d);
  const active = isDelegationActive(d.status);
  const model = modelOf(m);
  const effort = effortOf(m);
  return (
    <div className="rounded-md border border-border bg-surface-2 px-2.5 py-2" data-worker={d.taskId}>
      <div className="flex min-w-0 items-start gap-2">
        <span className={cn('mt-1.5 size-1.5 shrink-0 rounded-full', PROV_BG[m.provider] || 'bg-faint')} aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium" title={`${m.title}\ntarefa ${d.taskId}`}>{m.title}</div>
          <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-muted-foreground">
            <span className={st.color}>{st.label}</span>
            <span>{PROVIDER_META[m.provider]?.short || m.provider}{model ? ' · ' + model : ''}{effort ? ' · ' + effort : ''}</span>
            <When d={d} now={now} />
            <ResumeAt d={d} />
            {d.runs > 1 && <span title="Vezes que o agente que delegou pediu trabalho a ele">{d.runs} rodadas</span>}
            {m.worktree && <span className="min-w-0 truncate text-info/80" title={m.worktree.path}>⎇ {m.worktree.branch}</span>}
          </div>
          <WorkerContext id={m.id} />
        </div>
        <IconButton title="Abrir a sessão deste agente" onClick={() => void A.selectSession(m.id)}><ExternalLink className="size-3.5" /></IconButton>
        {(active || !!d.resumeAt) && (
          <IconButton title={active ? 'Parar (o agente que delegou é avisado)' : 'Cancelar a retomada automática (o agente que delegou é avisado)'} onClick={() => void A.stopWorker(m.id)} className="text-err hover:text-err">
            <Square className="size-2.5 fill-current" />
          </IconButton>
        )}
      </div>
      {!active && d.result?.text ? (
        <div className="mt-1 line-clamp-2 text-xs break-words text-text-2" title={truncate(d.result.text, 800)}>{d.result.text}</div>
      ) : null}
    </div>
  );
}

/** In a worker: who started it, with a way back. */
function DelegatedBy({ meta, d, metas, now }: { meta: SessionMeta; d: Delegation; metas: SessionMeta[]; now: number }) {
  const parent = d.parentId ? metas.find((m) => m.id === d.parentId) : null;
  const st = statusOf(d);
  const model = modelOf(meta);
  const effort = effortOf(meta);
  return (
    <Section id="delegated" title="Agente delegado">
      <div className="space-y-1.5 text-xs">
        {parent ? (
          <button type="button" onClick={() => void A.selectSession(parent.id)} className="flex w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-surface-hover" title="Abrir a sessão que delegou esta tarefa">
            <CornerLeftUp className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="shrink-0 text-muted-foreground">Delegada por</span>
            <span className="min-w-0 truncate font-medium">{parent.title}</span>
          </button>
        ) : <Note>Delegada por uma sessão que foi excluída.</Note>}
        <div className="flex flex-wrap items-center gap-x-2 px-1 text-[11px] text-muted-foreground">
          <span className={st.color}>{st.label}</span>
          <span>{PROVIDER_META[meta.provider]?.short || meta.provider}{model ? ' · ' + model : ''}{effort ? ' · ' + effort : ''}</span>
          <When d={d} now={now} />
          <ResumeAt d={d} />
          <span className="font-mono" title="Como o agente que delegou chama esta tarefa">{d.taskId}</span>
          {(isDelegationActive(d.status) || !!d.resumeAt) && (
            <button type="button" onClick={() => void A.stopWorker(meta.id)} title={d.resumeAt && !isDelegationActive(d.status) ? 'Cancela a retomada automática; o agente que delegou é avisado' : undefined} className="ml-auto inline-flex items-center gap-1 rounded border border-err/40 px-1.5 py-0.5 text-err hover:bg-err/10">
              <Square className="size-2 fill-current" /> {isDelegationActive(d.status) ? 'Parar' : 'Cancelar retomada'}
            </button>
          )}
        </div>
        <div className="px-1 text-[11px] text-muted-foreground">
          <WorkerContext id={meta.id} />
        </div>
      </div>
    </Section>
  );
}

export function DelegatedSection({ s }: { s: SessionState }) {
  const metas = useApp((st) => st.metas);
  const id = s.meta.id;
  const workers = useMemo(
    () => metas.filter((m) => m.delegation?.parentId === id).sort((a, b) => b.delegation!.createdAt - a.delegation!.createdAt),
    [metas, id],
  );
  const own = metas.find((m) => m.id === id)?.delegation || s.meta.delegation;
  const running = workers.filter((m) => isDelegationActive(m.delegation!.status));
  const ticking = running.length > 0 || isDelegationActive(own?.status);
  useApp((st) => (ticking ? st.clock : 0));
  const now = Date.now();
  if (own) return <DelegatedBy meta={s.meta} d={own} metas={metas} now={now} />;
  if (!workers.length) return null;
  const ordered = [...running, ...workers.filter((m) => !isDelegationActive(m.delegation!.status))];
  return (
    <Section id="delegated" title={running.length ? `Agentes delegados (${running.length} ativos)` : 'Agentes delegados'}>
      <div className="space-y-1.5">
        {ordered.map((m) => <WorkerRow key={m.id} m={m} now={now} />)}
      </div>
    </Section>
  );
}
