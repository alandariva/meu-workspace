// Right-hand panel, the open session or project: "Trabalho" (features/work: what matters while
// working), "Arquivos" (features/files: the folder's explorer) and "Detalhes" (here: everything that
// is happening in the session, live, plus usage charts).
//
// Session objects are mutable: the panel re-renders at most ~4×/s (useThrottledSession)
// and heavy sections are memoized on cheap change keys (version, series lengths).
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { BUSY_STATES, fmtClock, fmtInt, fmtMs, fmtTokens, fmtUntil, fmtUsd, PROVIDER_META, STATE_LABEL, truncate } from '@/lib/format';
import { useApp, useInspectorTab } from '@/store/app-store';
import * as A from '@/store/actions';
import type { InspectorTab, LimitWindow, Providers, SessionState } from '@/store/types';
import { forecastDetails, forecastLine, forecastWindow } from '@/lib/quota';
import { sessionTokens, splitUsage, totalTokens, type TokenSplit } from '@/lib/usage';
import { useThrottledSession } from '@/features/session/use-throttled-session';
import { StateDot } from '@/features/session/StateDot';
import { CollapseContext, Facts, KV, Meter, Note, Section } from './Section';
import { RefreshButton } from './RefreshButton';
import { ContextSection } from './ContextSection';
import { ChartsSection, chartKeys } from './UsageCharts';
import { SessionSection, StartupSection } from './SessionSection';
import { TimelineSection } from './TimelineSection';
import { ToolModeSection } from './ToolModeSection';
import { TOOL_MODE_PROVIDERS } from '@/lib/toolmode';
import { WorkEmpty, WorkFooter, WorkPanel } from '@/features/work/WorkPanel';
import { FilesPanel } from '@/features/files/FilesPanel';
import { useNow } from './use-now';
import { outputRate } from '@/store/session';
import { shortcutLabel } from '@/features/shortcuts/keymap';

// ---- Agora ---------------------------------------------------------------------------
function StatusSectionImpl({ s }: { s: SessionState; v: number }) {
  const st = s.status;
  const now = useNow(!!s.turn || BUSY_STATES.has(st.state));
  const turn = s.turn;
  const turnMs = turn ? now - turn.startedAt : null;
  const rate = outputRate(turn?.burst, now);
  const pending = s.permissions.length;
  const bg = s.bgTasks.filter((t) => t.status === 'running').length;
  return (
    <Section id="state" title="Agora">
      <div className="flex items-center gap-2.5">
        <StateDot state={st.state} className="size-[11px]" />
        <span className="text-[15px] font-semibold">{STATE_LABEL[st.state] || st.state}</span>
        <span className="ml-auto font-mono text-xs text-text-2 tabular-nums" title={`desde ${fmtClock(st.since)}`}>{fmtMs(now - st.since)}</span>
      </div>
      {st.detail && st.detail !== (STATE_LABEL[st.state] || st.state) ? <div className="mt-1 text-xs break-words text-text-2">{truncate(st.detail, 300)}</div> : null}
      <Facts>
        {turnMs != null && <span>turno: {fmtMs(turnMs)}</span>}
        {turn?.firstTokenAt ? <span>1º token: {fmtMs(turn.firstTokenAt - turn.startedAt)}</span> : null}
        {turn?.thinkingMs ? <span>pensando: {fmtMs(turn.thinkingMs)}</span> : null}
        {turn?.tools ? <span>ferramentas: {turn.tools}</span> : null}
        {rate ? <span>~{rate.toFixed(0)} tokens/s</span> : null}
        {pending ? <span className="text-warn">{pending} aprovação(ões) pendente(s)</span> : null}
        {bg ? <button type="button" className="text-info hover:underline" onClick={() => A.showBgTasks()}>{bg} em background</button> : null}
      </Facts>
    </Section>
  );
}
const StatusSection = memo(StatusSectionImpl);

// ---- Tokens --------------------------------------------------------------------------
// Same vocabulary for every CLI (lib/usage.ts): new input and cache apart, output with reasoning.
const TOKEN_ROWS: [string, keyof TokenSplit, string?][] = [
  ['Entrada nova', 'input', 'Entrada que não veio do cache'], ['Cache lido', 'cacheRead'], ['Cache gravado', 'cacheWrite'],
  ['Saída', 'outputTotal', 'Resposta, chamadas de ferramenta e raciocínio'], ['↳ raciocínio', 'reasoning', 'Parte da saída gasta pensando'],
];

function TokensSectionImpl({ s }: { s: SessionState; v: number }) {
  const r = s.usage.request;
  const t = s.usage.lastTurn;
  const session = sessionTokens(s);
  const total = totalTokens(session.split);
  const p = s.meta.provider;
  const [rs, ts] = [r, t].map((o) => (o ? splitUsage(p, o) : null));
  const sss = session.split;
  const n = (o: TokenSplit | null, k: keyof TokenSplit) => (o ? <span title={fmtInt(o[k])}>{fmtTokens(o[k])}</span> : '—');
  const sum = (o: TokenSplit | null) => (o ? <span title={fmtInt(totalTokens(o))}>{fmtTokens(totalTokens(o))}</span> : '—');
  const cost = s.usage.session.costUsd ?? t?.costUsd;
  const head = 'h-6 px-1 text-right text-[11px] font-medium text-muted-foreground first:text-left';
  const cell = 'px-1 py-[3px] text-right font-mono text-[11.5px] text-text-2 tabular-nums first:text-left first:font-sans first:text-xs first:text-muted-foreground';
  return (
    <Section id="tokens" title="Tokens">
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="mb-2 flex cursor-help items-baseline justify-between gap-2 rounded-md bg-surface-2 px-2.5 py-2">
            <span className="text-xs text-muted-foreground">Total da sessão</span>
            <span className="font-mono text-[15px] font-semibold text-foreground tabular-nums">{session.partial ? '≥ ' : ''}{fmtInt(total)}</span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-[300px]">
          Entrada nova + cache lido + cache gravado + saída (o raciocínio já está na saída).{' '}
          {session.source === 'counters'
            ? 'Vem dos contadores do próprio CLI e inclui os subagentes nativos.'
            : 'Soma do que o app recebeu nesta sessão.'}
          {p === 'codex' ? '' : ' Atualiza no fim de cada turno.'}
          {session.partial ? ' Turnos antigos podem não ter sido contados por inteiro, por isso o valor é um mínimo.' : ''}
          {' '}Sessões delegadas têm o próprio total.
        </TooltipContent>
      </Tooltip>
      <Table className="text-xs">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className={head} />
            <TableHead className={head}>Última req.</TableHead>
            <TableHead className={head}>Último turno</TableHead>
            <TableHead className={head}>Sessão</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {TOKEN_ROWS.map(([label, k, hint]) => (
            <TableRow key={k} className="border-0 hover:bg-surface-2">
              <TableCell className={cell} title={hint}>{label}</TableCell>
              <TableCell className={cell}>{n(rs, k)}</TableCell>
              <TableCell className={cell}>{n(ts, k)}</TableCell>
              <TableCell className={cell}>{n(sss, k)}</TableCell>
            </TableRow>
          ))}
          <TableRow className="border-t border-border hover:bg-surface-2">
            <TableCell className={cell} title="Entrada nova, cache lido, cache gravado e saída">Total</TableCell>
            <TableCell className={cell}>{sum(rs)}</TableCell>
            <TableCell className={cell}>{sum(ts)}</TableCell>
            <TableCell className={cell}>{sum(sss)}</TableCell>
          </TableRow>
        </TableBody>
      </Table>
      <Facts>
        {cost != null && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="cursor-help underline decoration-dotted decoration-faint underline-offset-2">custo equivalente API (sessão): {fmtUsd(cost)}</span>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="max-w-[300px]">Valor que o CLI calcula pelo preço da API. Na assinatura você não paga isso por token — serve como medida de consumo.</TooltipContent>
          </Tooltip>
        )}
        <span>turnos: {s.usage.session.turns}</span>
        {r?.model ? <span>modelo: {r.model}</span> : null}
      </Facts>
      {t?.modelUsage ? (
        <KV
          className="mt-2"
          keyWidth={120}
          rows={[
            ['Por modelo', <span className="text-muted-foreground">acumulado desde que o CLI iniciou</span>, 'sans'],
            ...Object.entries(t.modelUsage as Record<string, any>).map(([model, mu]) => [
              <span title={model}>{truncate(model, 18)}</span>,
              `↑${fmtTokens((mu.inputTokens || 0) + (mu.cacheReadInputTokens || 0) + (mu.cacheCreationInputTokens || 0))} ↓${fmtTokens(mu.outputTokens)} · janela ${fmtTokens(mu.contextWindow)} · máx. saída ${fmtTokens(mu.maxOutputTokens)}`,
              'sans',
            ] as [any, any, 'sans']),
          ]}
        />
      ) : null}
    </Section>
  );
}
const TokensSection = memo(TokensSectionImpl);

// ---- Limites da assinatura ------------------------------------------------------------
const severity = (pct: number) => (pct >= 90 ? 'var(--err)' : pct >= 70 ? 'var(--warn)' : 'var(--ok)');

function LimitsSectionImpl({ s }: { s: SessionState; v: number }) {
  const l = s.limits;
  const actions = <RefreshButton id={s.meta.id} />;
  if (!l) {
    return (
      <Section id="limits" title="Limites da assinatura" actions={actions}>
        <Note>Aguardando dados do CLI…</Note>
        {s.meta.provider === 'gemini' && <Note className="mt-1">O Gemini CLI não expõe a cota da conta Google no modo headless.</Note>}
      </Section>
    );
  }
  return (
    <Section id="limits" title="Limites da assinatura" actions={actions}>
      {l.plan || l.status || l.updatedAt ? (
        <Facts className="mt-0 mb-2">
          {l.plan ? <Badge variant="secondary" className="px-1.5 py-0 text-[11px]">plano: {l.plan}</Badge> : null}
          {l.status ? <span>status: {l.status}</span> : null}
          {l.updatedAt ? <span className="text-muted-foreground">atualizado {fmtClock(l.updatedAt)}</span> : null}
        </Facts>
      ) : null}
      {(l.windows || []).map((w) => {
        const pct = Math.max(0, Math.min(100, w.usedPercent || 0));
        const color = severity(pct);
        return (
          <div key={w.id} className="mb-2.5 last:mb-0">
            <div className="flex justify-between text-xs">
              <span className="text-text-2">{w.label}</span>
              <b className="font-mono font-semibold tabular-nums" style={{ color }}>{pct.toFixed(pct < 10 ? 1 : 0)}%</b>
            </div>
            <Meter pct={pct} color={color} className="my-1" />
            {w.resetsAt ? <div className="text-[11px] text-muted-foreground">{fmtUntil(w.resetsAt)}</div> : null}
            <LimitForecast w={w} s={s} />
          </div>
        );
      })}
      {!l.windows?.length && <Note>{l.note || 'O CLI não informou janelas de limite.'}</Note>}
      {l.credits ? <Facts>créditos: {l.credits.unlimited ? 'ilimitados' : l.credits.has ? l.credits.balance : 'nenhum'}</Facts> : null}
      {l.extraUsage ? <Facts>uso extra: {l.extraUsage.enabled ? 'ativado' : 'desativado'}</Facts> : null}
      {l.reached ? <Facts className="text-err">limite atingido: {l.reached}</Facts> : null}
      {s.meta.provider === 'gemini' && <Note className="mt-1">O Gemini CLI não expõe a cota da conta Google no modo headless.</Note>}
    </Section>
  );
}
const LimitsSection = memo(LimitsSectionImpl);

/** Pace and run-out estimate of one window (lib/quota.ts). */
function LimitForecast({ w, s }: { w: LimitWindow; s: SessionState }) {
  const now = Date.now();
  const f = forecastWindow(w, s.limitHistory?.[w.id], now);
  const line = forecastLine(f, now);
  if (!f || !line) return null;
  const tone = line.tone === 'err' ? 'text-err' : line.tone === 'warn' ? 'text-warn' : 'text-muted-foreground';
  return (
    <div className="mt-0.5 text-[11px]">
      <div className={tone}>{line.text}</div>
      {forecastDetails(f, now).slice(0, -1).map((d) => <div key={d} className="text-faint">{d}</div>)}
    </div>
  );
}

// ---- Alterações do turno ----------------------------------------------------------------
function DiffSectionImpl({ diff }: { diff: string }) {
  const lines = useMemo(() => diff.split('\n').slice(0, 800), [diff]);
  return (
    <Section id="diff" title="Alterações do turno (diff)">
      <pre className="m-0 max-h-[300px] overflow-auto rounded-md border border-border bg-code px-2.5 py-2 font-mono text-[11.5px] leading-[1.45] break-words whitespace-pre-wrap">
        {lines.map((l, i) => {
          const cls = l.startsWith('+') && !l.startsWith('+++') ? 'bg-ok/10 text-diff-add'
            : l.startsWith('-') && !l.startsWith('---') ? 'bg-err/10 text-diff-del'
              : l.startsWith('@@') ? 'text-info' : 'text-text-2';
          return <span key={i} className={cn('block min-h-[1.45em]', cls)}>{l}</span>;
        })}
      </pre>
    </Section>
  );
}
const DiffSection = memo(DiffSectionImpl);

// ---- no session: CLI status -------------------------------------------------------------
function ProvidersCard({ providers }: { providers: Providers | null }) {
  const list = Object.values(providers || {});
  return (
    <Section id="clis" title="CLIs">
      {!providers ? <Note>Verificando CLIs instalados…</Note> : (
        <div className="flex flex-col gap-1.5">
          {list.map((p) => (
            <div key={p!.id} className="flex items-center gap-2 rounded-md bg-surface-2 px-2.5 py-1.5 text-xs">
              <span className="size-2 shrink-0 rounded-full" style={{ background: PROVIDER_META[p!.id]?.color }} />
              <span className="font-medium text-foreground">{p!.name}</span>
              <span className="ml-auto truncate text-right text-text-2">
                {p!.installed
                  ? `${p!.version || 'instalado'}${p!.auth?.loggedIn ? ' · logado' : p!.auth?.loggedIn === false ? ' · não logado' : ''}`
                  : 'não instalado'}
              </span>
              {p!.installed && p!.validation && p!.validation.status !== 'validated' ? (
                <span className="shrink-0 text-warn" title={p!.validation.message}>⚠ {p!.validation.validated ? `validado: ${p!.validation.validated}` : 'não validado'}</span>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

// ---- panel ------------------------------------------------------------------------------
function SessionInspector({ s }: { s: SessionState }) {
  const v = s.version;
  const keys = chartKeys(s);
  return (
    <>
      <StatusSection s={s} v={v} />
      <ContextSection s={s} v={v} />
      <TokensSection s={s} v={v} />
      <ChartsSection s={s} tk={keys.tk} ck={keys.ck} />
      <LimitsSection s={s} v={v} />
      {TOOL_MODE_PROVIDERS.has(s.meta.provider) ? <ToolModeSection s={s} v={v} /> : null}
      <SessionSection s={s} v={v} />
      {s.startup ? <StartupSection s={s} v={v} /> : null}
      <TimelineSection s={s} n={s.timeline.length} last={s.timeline[s.timeline.length - 1]?.ts || 0} />
      {s.diff ? <DiffSection diff={s.diff} /> : null}
    </>
  );
}

const TABS: [InspectorTab, string][] = [['work', 'Trabalho'], ['files', 'Arquivos'], ['details', 'Detalhes']];

function PanelTabs({ tab }: { tab: InspectorTab }) {
  return (
    <div role="tablist" aria-label="Painel direito" className="flex h-9 shrink-0 border-b border-border">
      {TABS.map(([id, label]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={tab === id}
          onClick={() => A.setInspectorTab(id)}
          className={cn('flex items-center gap-1.5 px-3.5 text-[12.5px] text-muted-foreground hover:bg-surface-2 hover:text-foreground', tab === id && 'text-foreground shadow-[inset_0_-2px_0_var(--info)]')}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function Inspector() {
  const activeId = useApp((st) => st.activeId);
  const providers = useApp((st) => st.providers);
  const tab = useInspectorTab();
  const reveal = useApp((st) => st.reveal);
  const s = useThrottledSession(activeId, 250);
  const body = useRef<HTMLDivElement>(null);
  // Open/closed sections are remembered for the life of the panel (across sessions and tabs).
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(['tools']));
  const toggle = useCallback((key: string) => setCollapsed((cur) => {
    const next = new Set(cur);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  }), []);
  const ctx = useMemo(() => ({ collapsed, toggle }), [collapsed, toggle]);
  // Someone asked for a section (footer gauges, background badge): expand it and bring it into view.
  useEffect(() => {
    if (!reveal) return;
    setCollapsed((cur) => { if (!cur.has(reveal.section)) return cur; const next = new Set(cur); next.delete(reveal.section); return next; });
    requestAnimationFrame(() => {
      body.current?.querySelector(`[data-section="${reveal.section}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      useApp.setState({ reveal: null });
    });
  }, [reveal?.nonce]);
  return (
    <CollapseContext.Provider value={ctx}>
      <aside aria-label="Painel direito" className="flex h-full min-h-0 flex-col bg-surface-1">
        <PanelTabs tab={tab} />
        {/* Always mounted (hidden on the other tabs): the open folders survive a tab switch. */}
        <div className={cn('min-h-0 flex-1', tab !== 'files' && 'hidden')}><FilesPanel /></div>
        {tab !== 'files' && <div ref={body} key={tab} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
          {tab === 'work' ? (s ? <WorkPanel key={s.meta.id} s={s} /> : <WorkEmpty />) : s ? <SessionInspector s={s} /> : (
            <>
              <Section id="state" title="Estado">
                <Note>Nenhuma sessão aberta. Crie uma {shortcutLabel('session.new') ? `com ${shortcutLabel('session.new')}` : 'com “Nova sessão”'}.</Note>
              </Section>
              <ProvidersCard providers={providers} />
            </>
          )}
        </div>}
        {tab === 'work' && s && <WorkFooter s={s} v={s.version} />}
      </aside>
    </CollapseContext.Provider>
  );
}
