// The "Trabalho" tab of the right panel: what matters while working. Does the agent need me?
// Which step is it on? What did it change? Can I go on? Empty blocks take no space; the full
// telemetry is in the "Detalhes" tab.
import { memo, useState } from 'react';
import { Square, TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BUSY_STATES, fmtClock, fmtInt, fmtMs, fmtTokens, fmtUntil, STATE_LABEL, truncate } from '@/lib/format';
import { forecastDetails, forecastLine, forecastWindow, shortLeft, type ForecastTone } from '@/lib/quota';
import { useApp, useClock } from '@/store/app-store';
import * as A from '@/store/actions';
import type { BgTask, SessionState } from '@/store/types';
import { Meter, Note, Section } from '@/features/inspector/Section';
import { useNow } from '@/features/inspector/use-now';
import { StateDot } from '@/features/session/StateDot';
import { ConnectedSessionsSection } from '@/features/session/SessionConnections';
import { BgTaskList, bgStatus, StatusIcon } from '@/features/session/BgTasks';
import { mcpSummary } from '@/features/session/mcp';
import { PlanSection } from './PlanSection';
import { ChangesSection } from './ChangesSection';
import { SubagentsSection } from './SubagentsSection';
import { DelegatedSection } from './DelegatedSection';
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

const level = (pct: number) => (pct >= 90 ? 'var(--err)' : pct >= 70 ? 'var(--warn)' : 'var(--info)');
const TONE: Record<ForecastTone, string> = { err: 'text-err', warn: 'text-warn', muted: 'text-faint' };

/** "Semanal (todos os modelos)" → "Semanal"; "Sessão (5 h)" → "Sessão"; "Semanal (Opus)" → "Semanal · Opus". */
function shortLabel(label: string) {
  return label
    .replace(/^Sessão \(5 h\)$/, 'Sessão')
    .replace(/ \(todos os modelos\)$/, '')
    .replace(/^(.+?) \((.+)\)$/, '$1 · $2');
}

/** One gauge: name and numbers on top, the bar (with a tick where an even pace would be), one line below. */
function Gauge({ label, pct, color, mark, right, sub, title, onClick }: {
  label: string; pct: number; color?: string; mark?: number | null; right?: string; sub?: { text: string; tone: ForecastTone } | null; title: string; onClick: () => void;
}) {
  const p = Math.max(0, Math.min(100, pct));
  const c = color || level(p);
  return (
    <button type="button" onClick={onClick} title={`${title}\nclique para ver os detalhes`} className="block w-full rounded px-1.5 py-1 text-left hover:bg-surface-hover">
      <span className="flex items-baseline gap-1.5 text-[11.5px]">
        <span className="min-w-0 truncate font-medium text-text-2">{label}</span>
        <span className="ml-auto shrink-0 font-mono font-semibold tabular-nums" style={{ color: p >= 70 ? level(p) : 'var(--foreground)' }}>{p.toFixed(p > 0 && p < 10 ? 1 : 0)}%</span>
        {right ? <span className="shrink-0 truncate text-[11px] text-faint tabular-nums">{right}</span> : null}
      </span>
      <span className="relative mt-1 block">
        <Meter pct={p} color={c} />
        {mark != null && mark > 0 && mark < 100 && (
          <span className="absolute -top-[2px] h-[9px] w-[2px] -translate-x-1/2 rounded-full bg-foreground/45" style={{ left: `${mark}%` }} />
        )}
      </span>
      {sub ? <span className={cn('mt-0.5 block truncate text-[10.5px] leading-tight', TONE[sub.tone])}>{sub.text}</span> : null}
    </button>
  );
}

/** Pinned under the tab: how full the context and the subscription's windows are, and when the quotas run out. */
function FooterImpl({ s }: { s: SessionState; v: number }) {
  useClock();
  const used = s.contextLive?.used ?? s.context?.total;
  const max = s.contextLive?.window || s.context?.max;
  const context = used != null && max ? (used / max) * 100 : null;
  const windows = s.limits?.windows || [];
  if (context == null && !windows.length) return null;
  const now = Date.now();
  const approx = s.contextLive?.approximate ? ' (aproximado)' : '';
  return (
    <div className="max-h-[45%] shrink-0 overflow-y-auto border-t border-border px-1.5 py-1">
      {context != null && (
        <Gauge
          label="Contexto"
          pct={context}
          right={`${fmtTokens(used)} / ${fmtTokens(max)}`}
          sub={context >= 80 ? { text: `sobram ${fmtTokens(Math.max(0, max! - used!))} tokens · perto da compactação`, tone: context >= 90 ? 'err' : 'warn' } : null}
          title={`Janela de contexto${approx}: ${fmtInt(used)} de ${fmtInt(max)} tokens (sobram ${fmtInt(Math.max(0, max! - used!))})`}
          onClick={() => A.revealSection('details', 'context')}
        />
      )}
      {windows.map((w) => {
        const f = forecastWindow(w, s.limitHistory?.[w.id], now);
        const line = forecastLine(f, now);
        const p = w.usedPercent || 0;
        // Running out before the reset paints the bar even when the usage is still low.
        const color = line?.tone === 'err' ? 'var(--err)' : line?.tone === 'warn' && p < 70 ? 'var(--warn)' : undefined;
        return (
          <Gauge
            key={w.id}
            label={shortLabel(w.label)}
            pct={p}
            color={color}
            mark={f?.elapsedPct}
            right={w.resetsAt && w.resetsAt > now ? `· ${shortLeft(w.resetsAt - now)}` : undefined}
            sub={line}
            title={[w.label + (w.resetsAt ? ` — ${fmtUntil(w.resetsAt)}` : ''), ...forecastDetails(f, now), f ? 'a marca na barra indica onde o uso estaria num ritmo uniforme' : ''].filter(Boolean).join('\n')}
            onClick={() => A.revealSection('details', 'limits')}
          />
        );
      })}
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
      <SubagentsSection agents={s.subagents} />
      <DelegatedSection s={s} />
      <ConnectedSessionsSection id={s.meta.id} />
      <ChangesSection cwd={s.meta.cwd} />
      <Background s={s} v={v} />
    </>
  );
}

/** No session open (what needs the user across sessions is in the sidebar, "Atividade"). */
export function WorkEmpty() {
  return <div className="px-3.5 py-2.5"><Note>Nenhuma sessão aberta. Crie uma {shortcutLabel('session.new') ? `com ${shortcutLabel('session.new')}` : 'com “Nova sessão”'}.</Note></div>;
}
