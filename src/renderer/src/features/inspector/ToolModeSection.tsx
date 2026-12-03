// Tool Execution Mode in the inspector: requested vs effective mode, why they differ, the native
// mechanism behind it, and the metrics that let the modes be compared (this session, and every
// session summed by provider × effective mode). Metrics come from the session metadata the main
// process keeps (src/main/tool-modes/stats.js); nothing is estimated here.
import { memo, type ReactNode } from 'react';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useApp } from '@/store/app-store';
import type { SessionState } from '@/store/types';
import { fmtMs, fmtTokens, PROVIDER_META } from '@/lib/format';
import { compareModes, perTurn, QUOTA_LABEL, sessionRows, TOOL_MODE_LABEL, type ModeRow } from '@/lib/toolmode';
import { cn } from '@/lib/utils';
import { KV, Note, Section, SubLabel } from './Section';

const OVERRIDE: Record<string, string> = {
  model: 'o modelo', cli: 'o CLI', session: 'a sessão (modo fixado na criação)',
};

const num = (v: number | null, digits = 1) => (v == null ? '—' : v >= 1000 ? fmtTokens(v) : v.toFixed(v % 1 ? digits : 0));

/** Metric rows: [label, value per row, hint]. */
const METRICS: [string, (r: ModeRow) => ReactNode, string][] = [
  ['Sessões', (r) => r.sessions, 'Sessões com turnos neste modo'],
  ['Turnos', (r) => r.turns, ''],
  ['Requisições / turno', (r) => num(perTurn(r, r.requests)), 'Requisições ao modelo (inclui subagentes)'],
  ['Entrada nova / turno', (r) => num(perTurn(r, r.inputNew)), 'Tokens de entrada não lidos do cache'],
  ['Cache lido / turno', (r) => num(perTurn(r, r.cacheRead)), ''],
  ['Cache gravado / turno', (r) => num(perTurn(r, r.cacheWrite)), ''],
  ['Saída / turno', (r) => num(perTurn(r, r.output)), 'Inclui raciocínio quando o CLI o conta na saída'],
  ['Chamadas diretas / turno', (r) => num(perTurn(r, r.direct)), 'Ferramentas chamadas diretamente pelo modelo, inclusive tentativas que o CLI recusou (ex.: no Code Mode do Claude, "Read is only available inside REPL")'],
  ['Chamadas programáticas / turno', (r) => num(perTurn(r, r.programmatic)), 'Ferramentas chamadas de dentro de um script (exec / REPL)'],
  ['Execuções programáticas', (r) => (r.programsLive ? `${r.programs} (+${r.programsLive} não vinculadas)` : r.programs), 'Células exec / scripts REPL'],
  ['Duração média do turno', (r) => (r.turns ? fmtMs(r.durationMs / r.turns) : '—'), ''],
  ['Tempo em scripts / turno', (r) => (r.turns && r.programMs ? fmtMs(r.programMs / r.turns) : '—'), 'Soma da duração das execuções programáticas'],
];

function quotaRows(rows: ModeRow[]): [string, (r: ModeRow) => ReactNode, string][] {
  const ids = [...new Set(rows.flatMap((r) => Object.keys(r.quota)))];
  return ids.map((id) => [
    `Cota (${QUOTA_LABEL[id] || id}) / turno`,
    (r: ModeRow) => (r.turns && r.quota[id] != null ? `${(r.quota[id] / r.turns).toFixed(2)} p.p.` : '—'),
    'Pontos percentuais que a janela da assinatura subiu durante os turnos (e até 20 s depois). É um número da conta: uso simultâneo de outras sessões ou clientes entra junto.',
  ]);
}

function MetricsTable({ rows, showProvider }: { rows: ModeRow[]; showProvider?: boolean }) {
  const head = 'h-auto px-1 py-1 text-right text-[10.5px] font-medium whitespace-normal text-muted-foreground first:text-left';
  const cell = 'px-1 py-[3px] text-right font-mono text-[11px] text-text-2 tabular-nums first:text-left first:font-sans first:text-[11.5px] first:text-muted-foreground';
  const lines = [...METRICS, ...quotaRows(rows)];
  return (
    <Table className="text-xs">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className={head} />
          {rows.map((r) => (
            <TableHead key={`${r.provider}:${r.mode}`} className={head} title={r.models.length ? `modelos: ${r.models.join(', ')}` : undefined}>
              {showProvider ? <div className="font-semibold text-text-2">{PROVIDER_META[r.provider]?.short || r.provider}</div> : null}
              {TOOL_MODE_LABEL[r.mode]}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {lines.map(([label, get, hint]) => (
          <TableRow key={label} className="border-0 hover:bg-surface-2">
            <TableCell className={cell} title={hint || undefined}>{label}</TableCell>
            {rows.map((r) => <TableCell key={`${r.provider}:${r.mode}`} className={cell}>{get(r)}</TableCell>)}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function ToolModeSectionImpl({ s }: { s: SessionState; v: number }) {
  const tm = s.toolMode;
  const metas = useApp((st) => st.metas);
  const meta = metas.find((m) => m.id === s.meta.id) || s.meta;
  const mine = sessionRows(meta);
  const all = compareModes(metas);
  const requested = tm?.requested || meta.toolMode || 'auto';
  const effective = tm?.effective || meta.toolModeEffective || null;
  return (
    <Section id="toolmode" title="Execução de ferramentas">
      <KV
        keyWidth={92}
        rows={[
          ['Pedido', TOOL_MODE_LABEL[requested], 'sans'],
          ['Efetivo', effective ? <span className={cn(tm?.overriddenBy && 'text-warn')}>{TOOL_MODE_LABEL[effective]}{tm?.effectiveSource ? <span className="text-muted-foreground"> — {tm.effectiveSource}</span> : null}</span> : 'ainda não observado', 'sans'],
          ['Previsto', tm?.predicted ? <span>{TOOL_MODE_LABEL[tm.predicted]}{tm.predictedReason ? <span className="text-muted-foreground"> — {tm.predictedReason}</span> : null}</span> : tm?.predictedReason || null, 'sans'],
          ['Sobrescrito', tm?.overriddenBy ? `por ${OVERRIDE[tm.overriddenBy] || tm.overriddenBy}` : null, 'sans'],
          ['Disponíveis', tm ? tm.supported.map((o) => TOOL_MODE_LABEL[o.id]).join(' · ') : null, 'sans'],
          ['Agrupamento', tm?.groupingNote ? <span>{tm.grouping === 'exact' ? 'exato' : tm.grouping === 'live' ? 'ao vivo' : 'indisponível'} — <span className="text-muted-foreground">{tm.groupingNote}</span></span> : null, 'sans'],
          ['Mecanismo', tm?.mechanism || null, 'sans'],
          ['CLI', tm?.cliVersion ? (
            <span className={cn(tm.validation && tm.validation.status !== 'validated' && 'text-warn')} title={tm.validation?.message}>
              {tm.cliVersion}{tm.validation?.validated ? ` · validado: ${tm.validation.validated}` : ''}
            </span>
          ) : null],
          ['Modelo', tm?.model || null],
        ]}
      />
      {tm?.locked ? <Note className="mt-1.5 text-info">{tm.locked}</Note> : null}
      {tm?.notes?.length ? <div className="mt-1.5 flex flex-col gap-1">{tm.notes.map((n, i) => <Note key={i} className="text-warn">{n}</Note>)}</div> : null}
      {!tm ? <Note className="mt-1.5">O estado detalhado aparece quando o CLI da sessão inicia.</Note> : null}

      <SubLabel className="mt-3">Esta sessão, por modo efetivo</SubLabel>
      {mine.length ? <MetricsTable rows={mine} /> : <Note>Sem turnos concluídos ainda.</Note>}

      <SubLabel className="mt-3">Todas as sessões (Claude Code × Codex)</SubLabel>
      {all.length ? <MetricsTable rows={all} showProvider /> : <Note>Sem dados ainda.</Note>}
      <Note className="mt-1.5">
        Médias por turno sobre os turnos registrados desde que o app passou a medir. Os modos não são equivalentes entre os provedores
        (ex.: o Code Mode do Claude esconde as ferramentas não-MCP; o do Codex depende do modelo), e tarefas diferentes pesam diferente:
        compare sessões com trabalho parecido. "—" = não disponível.
      </Note>
    </Section>
  );
}

export const ToolModeSection = memo(ToolModeSectionImpl);
