// "Gráficos": tokens per turn (stacked), context usage over time (with the window as a
// reference line) and turn duration. Recharts through the shadcn chart wrapper.
//
// Palette: the categorical theme tokens (--cat-*, theme/tokens.css); stack order = cache read, cache write, new input, output,
// reasoning (adjacent pairs all pass). Each series keeps its color when others are hidden.
import { memo, useMemo, useState, type ReactNode } from 'react';
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Rectangle, ReferenceLine, XAxis, YAxis } from 'recharts';
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig } from '@/components/ui/chart';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { fmtClock, fmtInt, fmtMs, fmtTokens } from '@/lib/format';
import type { AssistantItem, ProviderId, SessionState } from '@/store/types';
import { splitUsage } from '@/lib/usage';
import { Note, Section } from './Section';

const MAX_TURNS = 40;
const MAX_POINTS = 300;

const TOKEN_SERIES = [
  { key: 'cacheRead', label: 'Cache lido', color: 'var(--cat-3)' },
  { key: 'cacheWrite', label: 'Cache gravado', color: 'var(--cat-2)' },
  { key: 'input', label: 'Entrada nova', color: 'var(--cat-1)' },
  { key: 'output', label: 'Saída', color: 'var(--cat-4)' },
  { key: 'reasoning', label: 'Raciocínio', color: 'var(--cat-7)' },
] as const;
type TokenKey = (typeof TOKEN_SERIES)[number]['key'];

const tokenConfig = Object.fromEntries(TOKEN_SERIES.map((x) => [x.key, { label: x.label, color: x.color }])) satisfies ChartConfig;
const contextConfig = { used: { label: 'Contexto usado', color: 'var(--cat-1)' } } satisfies ChartConfig;
const durationConfig = { durationMs: { label: 'Duração', color: 'var(--cat-1)' } } satisfies ChartConfig;

interface RawTurn { ts: number; durationMs?: number | null; input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; perTurn?: boolean }
export interface TurnPoint extends Record<TokenKey, number> { n: number; ts: number; durationMs: number | null; total: number }

/** Turns from s.turnHistory, or from the transcript's turn stats when that has more turns
 *  (snapshots saved before turnHistory existed). */
function rawTurns(s: SessionState): RawTurn[] {
  const fromItems: RawTurn[] = [];
  for (const it of s.items) {
    if (it.type !== 'assistant' || !(it as AssistantItem).stats) continue;
    const st = (it as AssistantItem).stats!;
    const u = st.usage || {};
    fromItems.push({ ts: it.ts, durationMs: st.durationMs ?? null, input: u.input || 0, output: u.output || 0, cacheRead: u.cacheRead || 0, cacheWrite: u.cacheWrite || 0, reasoning: u.reasoning || 0, perTurn: !!u.perTurn });
  }
  return fromItems.length > s.turnHistory.length ? fromItems : s.turnHistory;
}

/** Per-turn token counts in one vocabulary for every CLI (see lib/usage.ts). Codex turns are
 *  per-turn deltas (`perTurn`); older snapshots kept the thread's running totals instead, so
 *  those still get differenced here. */
export function turnPoints(provider: ProviderId, turns: RawTurn[]): TurnPoint[] {
  const keys = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const;
  let prev: RawTurn | null = null;
  const out: TurnPoint[] = [];
  turns.forEach((t, i) => {
    let r: RawTurn = t;
    if (provider === 'codex' && !t.perTurn) {
      // A drop means the CLI restarted (totals reset): that turn is its own delta.
      const grew = prev && keys.every((k) => (t[k] || 0) >= (prev![k] || 0));
      if (grew) r = { ...t, ...Object.fromEntries(keys.map((k) => [k, (t[k] || 0) - (prev![k] || 0)])) } as RawTurn;
      prev = t;
    }
    const u = splitUsage(provider, r);
    const p = { n: i + 1, ts: t.ts, durationMs: t.durationMs ?? null, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, input: u.input, output: u.output, reasoning: u.reasoning, total: 0 };
    p.total = p.cacheRead + p.cacheWrite + p.input + p.output + p.reasoning;
    out.push(p);
  });
  return out.slice(-MAX_TURNS);
}

function contextPoints(s: SessionState) {
  const pts: { ts: number; used: number; window?: number }[] = [];
  for (const p of s.contextHistory) {
    if (!(p.used > 0)) continue; // zeros from Code Mode's replayed tool calls (saved before the fix)
    const last = pts[pts.length - 1];
    if (last && last.used === p.used && (p.ts - last.ts < 1000)) continue; // duplicates from the same update
    pts.push({ ts: p.ts, used: p.used, window: p.window });
  }
  return pts.slice(-MAX_POINTS);
}

const fmtAxisMs = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : ms < 60000 ? `${+(ms / 1000).toFixed(1)}s` : `${+(ms / 60000).toFixed(1)}min`);

/** Clean axis ticks: 0 and multiples of 1 / 2 / 2.5 / 5 × 10^k reaching `max`. */
export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  const step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * pow;
  const ticks: number[] = [];
  for (let v = 0; v < max + step * 0.999; v += step) ticks.push(Math.round(v * 1000) / 1000);
  return ticks;
}
const fmtHM = (ts: number) => new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

function TipRow({ color, label, value }: { color?: string; label: ReactNode; value: ReactNode }) {
  return (
    <div className="flex w-full min-w-[150px] items-center gap-2">
      <span className="size-2.5 shrink-0 rounded-[2px]" style={{ background: color }} />
      <span className="text-muted-foreground">{label}</span>
      <span className="ml-auto pl-3 font-mono text-foreground tabular-nums">{value}</span>
    </div>
  );
}

function ChartBlock({ title, caption, controls, children }: { title: string; caption?: ReactNode; controls?: ReactNode; children: ReactNode }) {
  return (
    <div className="mb-3 last:mb-0">
      <div className="mb-1 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-medium text-text-2">{title}</div>
          {caption ? <div className="text-[11px] leading-snug text-muted-foreground">{caption}</div> : null}
        </div>
        {controls}
      </div>
      {children}
    </div>
  );
}

function Segmented<T extends string>({ value, onChange, items, label }: { value: T; onChange: (v: T) => void; items: [T, string][]; label: string }) {
  return (
    <ToggleGroup
      type="single"
      size="sm"
      variant="outline"
      aria-label={label}
      value={value}
      onValueChange={(v) => v && onChange(v as T)}
      className="shrink-0"
    >
      {items.map(([v, l]) => (
        <ToggleGroupItem key={v} value={v} className="h-5 min-w-0 px-1.5 text-[10.5px] font-normal text-muted-foreground hover:bg-surface-2 hover:text-foreground data-[state=on]:bg-primary/30 data-[state=on]:text-foreground">{l}</ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

// ---- (a) tokens per turn ----------------------------------------------------------------
function TokensPerTurn({ data }: { data: TurnPoint[] }) {
  const [cache, setCache] = useState<'with' | 'without'>('with');
  const series = TOKEN_SERIES.filter((x) => (cache === 'with' || x.key !== 'cacheRead') && data.some((p) => p[x.key] > 0));
  const total = data.reduce((a, p) => a + series.reduce((b, x) => b + p[x.key], 0), 0);
  const hasCache = data.some((p) => p.cacheRead > 0);
  const ticks = niceTicks(Math.max(0, ...data.map((p) => series.reduce((b, x) => b + p[x.key], 0))));
  const top = ticks[ticks.length - 1];
  // The rounded data-end goes on the highest segment that is tall enough to show it.
  const rows = data.map((p) => ({ ...p, top: [...series].reverse().find((x) => p[x.key] >= top * 0.03)?.key }));
  return (
    <ChartBlock
      title="Tokens por turno"
      caption={`${fmtTokens(total)} tokens em ${data.length} turno${data.length === 1 ? '' : 's'}${data.length >= MAX_TURNS ? ' (últimos)' : ''}`}
      controls={hasCache ? <Segmented label="Cache lido" value={cache} onChange={setCache} items={[['with', 'c/ cache lido'], ['without', 's/ cache lido']]} /> : null}
    >
      <ChartContainer config={tokenConfig} className="aspect-auto h-[150px] w-full">
        <BarChart data={rows} margin={{ top: 4, right: 4, bottom: 0, left: 0 }} barCategoryGap="20%">
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis dataKey="n" tickLine={false} axisLine={false} tickMargin={4} minTickGap={8} fontSize={10} />
          <YAxis width={38} tickLine={false} axisLine={false} tickFormatter={(v) => fmtTokens(v)} fontSize={10} ticks={ticks} domain={[0, top]} interval={0} />
          <ChartTooltip
            cursor={{ fill: 'var(--surface-3)', opacity: 0.6 }}
            // rows in the legend order (bottom of the stack first)
            itemSorter={(item) => TOKEN_SERIES.findIndex((x) => x.key === item.dataKey)}
            content={(
              <ChartTooltipContent
                labelFormatter={(_, payload) => {
                  const p = payload?.[0]?.payload as TurnPoint | undefined;
                  return p ? `Turno ${p.n} · ${fmtClock(p.ts)}${p.durationMs != null ? ` · ${fmtMs(p.durationMs)}` : ''}` : '';
                }}
                formatter={(value, name, item) => (
                  <TipRow color={item.color} label={tokenConfig[name as TokenKey]?.label ?? name} value={fmtInt(Number(value))} />
                )}
              />
            )}
          />
          {series.map((x) => (
            <Bar
              key={x.key}
              dataKey={x.key}
              stackId="tokens"
              fill={`var(--color-${x.key})`}
              maxBarSize={24}
              isAnimationActive={false}
              // 1px surface stroke on each segment = the 2px gap between stacked segments
              stroke="var(--surface-1)"
              strokeWidth={1}
              shape={(props: any) => <Rectangle {...props} radius={props.payload?.top === x.key ? [4, 4, 0, 0] : 0} />}
            />
          ))}
          {series.length > 1 && <ChartLegend content={<ChartLegendContent className="flex-wrap gap-x-3 gap-y-1 pt-1 text-[11px] text-muted-foreground" />} />}
        </BarChart>
      </ChartContainer>
    </ChartBlock>
  );
}

// ---- (b) context over time --------------------------------------------------------------
function ContextOverTime({ data, windowSize }: { data: { ts: number; used: number }[]; windowSize: number | null }) {
  const peak = data.reduce((a, p) => Math.max(a, p.used), 0);
  const auto: 'window' | 'zoom' = !windowSize || peak >= windowSize * 0.25 ? 'window' : 'zoom';
  const [scale, setScale] = useState<'window' | 'zoom' | null>(null);
  const mode = scale ?? auto;
  const ticks = niceTicks(mode === 'window' && windowSize ? Math.max(peak, windowSize) : peak);
  const last = data[data.length - 1];
  const pct = windowSize && last ? (last.used / windowSize) * 100 : null;
  return (
    <ChartBlock
      title="Contexto ao longo do tempo"
      caption={last ? `agora ${fmtTokens(last.used)}${pct != null ? ` (${pct.toFixed(1)}% da janela)` : ''} · pico ${fmtTokens(peak)}${mode === 'zoom' && windowSize ? ` · janela ${fmtTokens(windowSize)} fora da escala` : ''}` : undefined}
      controls={windowSize ? <Segmented label="Escala" value={mode} onChange={setScale} items={[['window', 'janela'], ['zoom', 'zoom']]} /> : null}
    >
      <ChartContainer config={contextConfig} className="aspect-auto h-[140px] w-full">
        <AreaChart data={data} margin={{ top: 10, right: 6, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis dataKey="ts" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={fmtHM} tickLine={false} axisLine={false} tickMargin={4} minTickGap={24} fontSize={10} />
          <YAxis width={38} tickLine={false} axisLine={false} tickFormatter={(v) => fmtTokens(v)} fontSize={10} ticks={ticks} domain={[0, ticks[ticks.length - 1]]} interval={0} />
          <ChartTooltip
            cursor={{ stroke: 'var(--border-strong)' }}
            content={(
              <ChartTooltipContent
                labelFormatter={(_, payload) => {
                  const p = payload?.[0]?.payload as { ts: number } | undefined;
                  return p ? fmtClock(p.ts) : '';
                }}
                formatter={(value, _name, item) => (
                  <TipRow color={item.color} label="Contexto usado" value={`${fmtInt(Number(value))}${windowSize ? ` · ${((Number(value) / windowSize) * 100).toFixed(1)}%` : ''}`} />
                )}
              />
            )}
          />
          {windowSize ? (
            <ReferenceLine
              y={windowSize}
              stroke="var(--err)"
              strokeOpacity={0.7}
              strokeDasharray="4 3"
              ifOverflow={mode === 'window' ? 'extendDomain' : 'hidden'}
              label={{ value: `janela ${fmtTokens(windowSize)}`, position: 'insideTopRight', fill: 'var(--muted-foreground)', fontSize: 10 }}
            />
          ) : null}
          <Area
            dataKey="used"
            type="monotone"
            stroke="var(--color-used)"
            strokeWidth={2}
            fill="var(--color-used)"
            fillOpacity={0.12}
            isAnimationActive={false}
            dot={data.length < 3 ? { r: 4, fill: 'var(--color-used)', fillOpacity: 1, stroke: 'var(--surface-1)', strokeWidth: 2 } : false}
            activeDot={{ r: 4, stroke: 'var(--surface-1)', strokeWidth: 2 }}
          />
        </AreaChart>
      </ChartContainer>
    </ChartBlock>
  );
}

// ---- (c) turn duration -----------------------------------------------------------------
function TurnDuration({ data }: { data: TurnPoint[] }) {
  const ds = data.filter((p) => p.durationMs != null).map((p) => p.durationMs!);
  if (!ds.length) return null;
  const avg = ds.reduce((a, b) => a + b, 0) / ds.length;
  const max = Math.max(...ds);
  const ticks = niceTicks(max, 3);
  return (
    <ChartBlock title="Duração dos turnos" caption={`média ${fmtMs(avg)} · máx. ${fmtMs(max)}`}>
      <ChartContainer config={durationConfig} className="aspect-auto h-[110px] w-full">
        <BarChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }} barCategoryGap="20%">
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis dataKey="n" tickLine={false} axisLine={false} tickMargin={4} minTickGap={8} fontSize={10} />
          <YAxis width={38} tickLine={false} axisLine={false} tickFormatter={fmtAxisMs} fontSize={10} ticks={ticks} domain={[0, ticks[ticks.length - 1]]} interval={0} />
          <ChartTooltip
            cursor={{ fill: 'var(--surface-3)', opacity: 0.6 }}
            content={(
              <ChartTooltipContent
                labelFormatter={(_, payload) => {
                  const p = payload?.[0]?.payload as TurnPoint | undefined;
                  return p ? `Turno ${p.n} · ${fmtClock(p.ts)}` : '';
                }}
                formatter={(value, _name, item) => <TipRow color={item.color} label="Duração" value={fmtMs(Number(value))} />}
              />
            )}
          />
          <Bar dataKey="durationMs" fill="var(--color-durationMs)" radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
        </BarChart>
      </ChartContainer>
    </ChartBlock>
  );
}

function ChartsSectionImpl({ s, tk, ck }: { s: SessionState; tk: string; ck: string }) {
  const provider = s.meta.provider;
  // `s` is mutable (same object across updates): tk / ck say when its series changed.
  const turns = useMemo(() => turnPoints(provider, rawTurns(s)), [s, provider, tk]);
  const ctx = useMemo(() => contextPoints(s), [s, ck]);
  const windowSize = s.contextLive?.window || s.context?.max || ctx[ctx.length - 1]?.window || null;
  return (
    <Section id="charts" title="Gráficos">
      {turns.length ? <TokensPerTurn data={turns} /> : (
        <ChartBlock title="Tokens por turno"><Note>Sem turnos registrados ainda — aparece depois da primeira resposta.</Note></ChartBlock>
      )}
      {ctx.length ? <ContextOverTime data={ctx} windowSize={windowSize} /> : (
        <ChartBlock title="Contexto ao longo do tempo"><Note>Sem amostras de contexto ainda.</Note></ChartBlock>
      )}
      {turns.length ? <TurnDuration data={turns} /> : null}
    </Section>
  );
}

/** Re-renders only when a series changes (tk / ck are cheap change keys). */
export const ChartsSection = memo(ChartsSectionImpl);

export function chartKeys(s: SessionState) {
  const th = s.turnHistory;
  const ch = s.contextHistory;
  return {
    tk: `${th.length}:${th[th.length - 1]?.ts || 0}:${s.items.length}`,
    ck: `${ch.length}:${ch[ch.length - 1]?.ts || 0}:${s.contextLive?.window || s.context?.max || 0}`,
  };
}
