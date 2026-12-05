// The "Trabalho" tab of the right panel: what matters while working. Does the agent need me?
// Which step is it on? What did it change? Can I go on? Empty blocks take no space; the full
// telemetry is in the "Detalhes" tab.
import { memo, useState } from 'react';
import { Square, TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BUSY_STATES, fmtClock, fmtMs, fmtUntil, STATE_LABEL, truncate } from '@/lib/format';
import { useApp, useClock } from '@/store/app-store';
import * as A from '@/store/actions';
import type { BgTask, SessionState } from '@/store/types';
import { Meter, Note, Section } from '@/features/inspector/Section';
import { useNow } from '@/features/inspector/use-now';
import { StateDot } from '@/features/session/StateDot';
import { BgTaskList, bgStatus, StatusIcon } from '@/features/session/BgTasks';
import { mcpSummary } from '@/features/session/mcp';
import { PlanSection } from './PlanSection';
import { ChangesSection } from './ChangesSection';
import { shortcutLabel } from '@/features/shortcuts/keymap';

function StateLineImpl({ s }: { s: SessionState; v: number }) {
  const st = s.status;
  const now = useNow(!!s.turn || BUSY_STATES.has(st.state));
  const label = STATE_LABEL[st.state] || st.state;
  const detail = st.detail && st.detail !== label ? st.detail : null;
  return (
    <section className="border-b border-border px-3.5 py-2.5" data-section="work-state">
      <div className="flex min-h-6 items-center gap-2.5">
        <StateDot state={st.state} className="size-[11px]" />
        <span className="min-w-0 truncate text-[14px] font-semibold">{label}</span>
        <span className="ml-auto font-mono text-xs text-text-2 tabular-nums" title={s.turn ? 'duração do turno' : `desde ${fmtClock(st.since)}`}>{fmtMs(now - (s.turn?.startedAt ?? st.since))}</span>
        {s.turn && (
          <button type="button" onClick={() => void A.interrupt()} title="Interromper o turno (Esc)" aria-label="Interromper o turno" className="flex size-6 shrink-0 items-center justify-center rounded border border-err/40 text-err hover:bg-err/10">
            <Square className="size-2.5 fill-current" />
          </button>
        )}
      </div>
      {detail ? <div className="mt-0.5 truncate text-xs text-text-2" title={truncate(detail, 600)}>{detail}</div> : null}
    </section>
  );
}
const StateLine = memo(StateLineImpl);

/** One line each for problems that change how the session behaves. */
function Warnings({ s }: { s: SessionState }) {
  const provider = useApp((st) => (s.meta.provider === 'api' ? null : st.providers?.[s.meta.provider]));
  const failed = mcpSummary(s.info.mcpServers).failed;
  const check = provider?.installed && provider.validation && provider.validation.status !== 'validated' ? provider.validation : null;
  if (!failed && !check) return null;
  const line = 'flex w-full items-center gap-1.5 px-3.5 py-1 text-left text-xs hover:bg-surface-hover';
  return (
    <div className="border-b border-border py-0.5">
      {failed > 0 && (
        <button type="button" className={cn(line, 'text-err')} onClick={() => { A.switchTab('chat'); A.toggleMcp(true); }}>
          <TriangleAlert className="size-3.5 shrink-0" />
          <span className="truncate">{failed === 1 ? '1 servidor MCP falhou' : `${failed} servidores MCP falharam`}</span>
        </button>
      )}
      {check && (
        <button type="button" className={cn(line, 'text-warn')} title={check.message} onClick={() => useApp.setState({ providerDialog: s.meta.provider as any })}>
          <TriangleAlert className="size-3.5 shrink-0" />
          <span className="truncate">{provider!.name}: versão não validada ({check.installed || '?'})</span>
        </button>
      )}
    </div>
  );
}

const SUMMARY_RUNNING = 3;
const BG_COUNTS: [string[], string, string, string?][] = [
  [['running'], 'rodando', 'rodando', 'text-info'], [['completed'], 'concluída', 'concluídas'], [['failed'], 'falhou', 'falharam', 'text-err'],
  [['killed', 'stopped'], 'parada', 'paradas', 'text-warn'], [['lost'], 'encerrada com o CLI', 'encerradas com o CLI'],
];

/** What the closed block still tells: how the tasks stand, and which ones are running (or the last to end). */
function BackgroundSummary({ tasks }: { tasks: BgTask[] }) {
  useClock();
  const now = Date.now();
  const running = tasks.filter((t) => t.status === 'running');
  const last = running.length ? null : tasks.reduce<BgTask | null>((a, t) => (!a || (t.endedAt || 0) >= (a.endedAt || 0) ? t : a), null);
  const counts = BG_COUNTS.map(([states, one, many, tone]) => {
    const n = tasks.filter((t) => states.includes(t.status)).length;
    return { n, text: `${n} ${n === 1 ? one : many}`, tone };
  });
  const known = counts.reduce((sum, c) => sum + c.n, 0);
  if (tasks.length > known) counts.push({ n: tasks.length - known, text: `${tasks.length - known} em outro estado`, tone: undefined });
  const row = (t: BgTask, note: string) => (
    <span key={t.id} className="flex items-start gap-1.5 text-xs" title={t.command || t.description}>
      <StatusIcon status={t.status} />
      <span className="min-w-0 flex-1 truncate text-foreground">{t.description}</span>
      <span className="mt-px shrink-0 font-mono text-[11px] text-text-2 tabular-nums">{note}</span>
    </span>
  );
  return (
    <span className="flex flex-col gap-1">
      <span className="flex flex-wrap gap-x-1.5 text-[11px] text-muted-foreground">
        {counts.filter((c) => c.n).map((c, i) => <span key={c.text} className={c.tone}>{i > 0 && <span className="mr-1.5 text-faint">·</span>}{c.text}</span>)}
      </span>
      {running.slice(0, SUMMARY_RUNNING).map((t) => row(t, fmtMs(now - t.startedAt)))}
      {running.length > SUMMARY_RUNNING && <span className="text-[11px] text-muted-foreground">+ {running.length - SUMMARY_RUNNING} rodando</span>}
      {last && row(last, bgStatus(last.status).label)}
    </span>
  );
}

/** Running background tasks; the finished ones stay one click away. */
function Background({ s }: { s: SessionState; v: number }) {
  const [showEnded, setShowEnded] = useState(false);
  const running = s.bgTasks.filter((t) => t.status === 'running');
  const ended = s.bgTasks.length - running.length;
  if (!s.bgTasks.length) return null;
  return (
    <Section id="bg" title={running.length ? `Rodando (${running.length})` : 'Em background'} summary={<BackgroundSummary tasks={s.bgTasks} />}>
      <BgTaskList sessionId={s.meta.id} tasks={showEnded ? s.bgTasks : running} />
      {ended > 0 && (
        <button type="button" className={cn('text-[11px] text-muted-foreground hover:text-foreground hover:underline', (running.length > 0 || showEnded) && 'mt-1.5')} onClick={() => setShowEnded((o) => !o)}>
          {showEnded ? 'ocultar encerradas' : `ver ${ended} ${ended === 1 ? 'encerrada' : 'encerradas'}`}
        </button>
      )}
    </Section>
  );
}

/** Time left in the few characters the footer has: "12 min", "2h09", "3 d". */
function shortLeft(ms: number) {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`;
  return `${Math.round(min / 1440)} d`;
}

const level = (pct: number) => (pct >= 90 ? 'var(--err)' : pct >= 70 ? 'var(--warn)' : 'var(--info)');

function Gauge({ label, pct, note, title, onClick }: { label: string; pct: number; note?: string; title: string; onClick: () => void }) {
  const p = Math.max(0, Math.min(100, pct));
  return (
    <button type="button" onClick={onClick} title={`${title}\nclique para ver os detalhes`} className="grid w-full grid-cols-[76px_minmax(0,1fr)_34px_52px] items-center gap-2 rounded px-1.5 py-[3px] text-left text-[11.5px] hover:bg-surface-hover">
      <span className="truncate text-muted-foreground">{label}</span>
      <Meter pct={p} color={level(p)} />
      <span className="text-right font-mono tabular-nums" style={{ color: p >= 70 ? level(p) : 'var(--text-2)' }}>{p.toFixed(0)}%</span>
      <span className="truncate text-right text-[11px] text-faint tabular-nums">{note}</span>
    </button>
  );
}

/** Pinned under the tab: how full the context and the subscription's windows are. */
function FooterImpl({ s }: { s: SessionState; v: number }) {
  useClock();
  const used = s.contextLive?.used ?? s.context?.total;
  const max = s.contextLive?.window || s.context?.max;
  const context = used != null && max ? (used / max) * 100 : null;
  const windows = s.limits?.windows || [];
  if (context == null && !windows.length) return null;
  const now = Date.now();
  return (
    <div className="max-h-[40%] shrink-0 overflow-y-auto border-t border-border px-2 py-1.5">
      {context != null && <Gauge label="Contexto" pct={context} title={`Janela de contexto${s.contextLive?.approximate ? ' (aproximado)' : ''}`} onClick={() => A.revealSection('details', 'context')} />}
      {windows.map((w) => (
        <Gauge
          key={w.id}
          label={w.label}
          pct={w.usedPercent || 0}
          note={w.resetsAt && w.resetsAt > now ? shortLeft(w.resetsAt - now) : undefined}
          title={`${w.label}${w.resetsAt ? ` — ${fmtUntil(w.resetsAt)}` : ''}`}
          onClick={() => A.revealSection('details', 'limits')}
        />
      ))}
    </div>
  );
}
export const WorkFooter = memo(FooterImpl);

export function WorkPanel({ s }: { s: SessionState }) {
  const v = s.version;
  return (
    <>
      <StateLine s={s} v={v} />
      <Warnings s={s} />
      <PlanSection s={s} v={v} />
      <ChangesSection cwd={s.meta.cwd} />
      <Background s={s} v={v} />
    </>
  );
}

/** No session open (what needs the user across sessions is in the sidebar, "Atividade"). */
export function WorkEmpty() {
  return <div className="px-3.5 py-2.5"><Note>Nenhuma sessão aberta. Crie uma {shortcutLabel('session.new') ? `com ${shortcutLabel('session.new')}` : 'com “Nova sessão”'}.</Note></div>;
}
