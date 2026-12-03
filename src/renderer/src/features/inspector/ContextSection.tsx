// "Janela de contexto": tokens in the window (live), split by category when the CLI
// reports a breakdown (Claude's /context, Codex's last request), plus details.
import { memo } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { basename, fmtClock, fmtInt, fmtTokens } from '@/lib/format';
import type { SessionState } from '@/store/types';
import { KV, Note, Section } from './Section';
import { RefreshButton } from './RefreshButton';

// Categorical palette (fixed order, never cycled) — validated for CVD / contrast on the
// inspector surface. Categories past the 8th fold into one gray "Outros" segment.
export const CAT_COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const OTHER = '#7d8595';

type Cat = { id?: string; name: string; tokens: number; kind?: string; deferred?: boolean };
const isUsed = (x: Cat) => (x.kind ? x.kind === 'used' : !x.deferred);
function catNote(x: Cat) {
  if (x.kind === 'deferred' || x.deferred) return ' (sob demanda, fora do contexto)';
  if (x.kind === 'buffer') return ' (reserva p/ autocompactar)';
  if (x.kind === 'free') return ' (livre)';
  return '';
}

function ContextSectionImpl({ s }: { s: SessionState; v: number }) {
  const c = s.context;
  const live = s.contextLive;
  const used = live?.used ?? c?.total;
  const max = live?.window || c?.max;
  const actions = <RefreshButton id={s.meta.id} />;
  if (used == null) {
    return (
      <Section id="context" title="Janela de contexto" actions={actions}>
        <Note>Ainda sem dados — aparece quando o CLI inicia ou após a primeira resposta.</Note>
      </Section>
    );
  }
  const pct = max ? (used / max) * 100 : null;
  const cats: Cat[] = (c?.categories || []).filter((x) => x.tokens > 0);
  const usedCats = cats.filter(isUsed);
  // The breakdown is from the last /context; only draw it when it still matches the live total.
  const stacked = !!max && usedCats.length > 0 && !!c && Math.abs((c.total || 0) - used) < used * 0.25;
  const colorOf = new Map<Cat, string>();
  usedCats.forEach((x, i) => colorOf.set(x, i < CAT_COLORS.length ? CAT_COLORS[i] : OTHER));
  const segments = stacked
    ? [...usedCats.slice(0, CAT_COLORS.length).map((x) => ({ name: x.name, tokens: x.tokens, color: colorOf.get(x)! })),
      ...(usedCats.length > CAT_COLORS.length ? [{ name: 'Outros', tokens: usedCats.slice(CAT_COLORS.length).reduce((a, x) => a + x.tokens, 0), color: OTHER }] : [])]
    : [];
  const single = pct == null ? '' : pct > 85 ? 'var(--err)' : pct > 65 ? 'var(--warn)' : 'var(--info)';
  const d = c?.details;

  return (
    <Section id="context" title="Janela de contexto" actions={actions}>
      <div className="flex items-baseline gap-1.5">
        <span className="text-[22px] leading-none font-semibold text-foreground">{fmtTokens(used)}</span>
        <span className="text-xs text-muted-foreground">
          {max ? `/ ${fmtTokens(max)} tokens · ${pct!.toFixed(1)}%${live?.approximate ? ' (aprox.)' : ''}` : 'tokens'}
        </span>
      </div>

      {max ? (
        <div className="my-2 flex h-2 w-full gap-[2px] overflow-hidden rounded-full bg-surface-3" role="img" aria-label={`${fmtInt(used)} de ${fmtInt(max)} tokens usados`}>
          {stacked
            ? segments.map((x) => (
              <Tooltip key={x.name}>
                <TooltipTrigger asChild>
                  <span className="block h-full shrink-0 first:rounded-l-full" style={{ width: `${(x.tokens / max) * 100}%`, minWidth: 2, background: x.color }} />
                </TooltipTrigger>
                <TooltipContent side="bottom">{x.name}: {fmtInt(x.tokens)} tokens</TooltipContent>
              </Tooltip>
            ))
            : <span className="block h-full rounded-full" style={{ width: `${Math.min(100, pct!)}%`, background: single }} />}
        </div>
      ) : null}

      {cats.length > 0 && (
        <div className="mt-1 grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-[3px] text-xs">
          {cats.map((x, i) => {
            const u = isUsed(x);
            return (
              <div key={`${x.id || x.name}-${i}`} className="contents">
                <span className={cn('size-2.5 rounded-[2px]', !u && 'bg-surface-3')} style={u ? { background: colorOf.get(x) } : undefined} />
                <span className={cn('truncate', u ? 'text-text-2' : 'text-muted-foreground')} title={`${x.name}${catNote(x)}`}>{x.name}{catNote(x)}</span>
                <span className="text-right font-mono text-[11.5px] text-text-2 tabular-nums">{fmtInt(x.tokens)}</span>
              </div>
            );
          })}
        </div>
      )}

      {c?.ts && live?.ts && live.ts > c.ts + 1000 ? (
        <Note className="mt-1.5">Detalhamento de {fmtClock(c.ts)}; total ao vivo de {fmtClock(live.ts)}.</Note>
      ) : null}

      {d || c?.autocompactSource ? (
        <KV
          className="mt-2"
          rows={[
            ['Memória', d?.memoryFiles?.length ? d.memoryFiles.map((f: any) => `${basename(f.path)} (${fmtTokens(f.tokens)})`).join(', ') : null, 'sans'],
            ['Ferramentas MCP', d?.mcpTools?.length ? `${d.mcpTools.length} (${d.mcpTools.filter((t: any) => t.loaded).length} carregadas)` : null, 'sans'],
            ['Skills', d?.skills ? `${d.skills.total} · ${fmtTokens(d.skills.tokens)} tokens` : null, 'sans'],
            ['Comandos /', d?.slashCommands ? `${d.slashCommands.totalCommands} · ${fmtTokens(d.slashCommands.tokens)} tokens` : null, 'sans'],
            ['Autocompactar', c?.autocompactSource || null, 'sans'],
          ]}
        />
      ) : null}
    </Section>
  );
}

export const ContextSection = memo(ContextSectionImpl);
