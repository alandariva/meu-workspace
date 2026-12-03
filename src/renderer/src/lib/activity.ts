// Presentation of an assistant message's activity for the transcript view modes. Pure functions
// over the session's parts: the view mode only changes what is drawn, never the parts themselves.
//
//   full     every part as it is (thinking cards, tool cards, text)
//   compact  consecutive non-text parts between two texts become one collapsible group
//   minimal  only the agent's text; activity is hidden except relevant errors
import type { Part, ThinkingPart, ToolPart } from '@/store/types';

export type TranscriptMode = 'full' | 'compact' | 'minimal';
export const TRANSCRIPT_MODES: { id: TranscriptMode; label: string; hint: string }[] = [
  { id: 'full', label: 'Completo', hint: 'Mostra cada atividade do agente: raciocínio, comandos, leituras, edições e ferramentas' },
  { id: 'compact', label: 'Compacto', hint: 'Agrupa as atividades entre duas mensagens do agente num bloco recolhido (clique para expandir)' },
  { id: 'minimal', label: 'Minimalista', hint: 'Só as mensagens do agente e o indicador de execução; atividades internas ficam ocultas' },
];
export const isTranscriptMode = (v: unknown): v is TranscriptMode => v === 'full' || v === 'compact' || v === 'minimal';

export type Activity = ThinkingPart | ToolPart;
export type Segment =
  | { kind: 'text'; key: string; part: Part; index: number } // index: position in the item's parts
  | { kind: 'group'; key: string; parts: Activity[] };

const keyOf = (p: Part) => (p.type === 'tool' ? p.toolId : p.blockId);

/** Splits parts into texts and runs of consecutive activities (thinking / tools), in order. */
export function segmentParts(parts: Part[]): Segment[] {
  const out: Segment[] = [];
  let group: Activity[] | null = null;
  parts.forEach((p, index) => {
    if (p.type === 'text') {
      group = null;
      out.push({ kind: 'text', key: keyOf(p), part: p, index });
    } else {
      if (!group) {
        group = [];
        // Keyed by its first part: stays the same while the group grows (open state survives).
        out.push({ kind: 'group', key: `grp:${keyOf(p)}`, parts: group });
      }
      group.push(p);
    }
  });
  return out;
}

/** Activity kinds, in display order, with singular / plural labels. */
export const ACTIVITY_KINDS = [
  { id: 'thinking', one: 'raciocínio', many: 'raciocínios' },
  { id: 'program', one: 'execução programática', many: 'execuções programáticas' },
  { id: 'bash', one: 'comando', many: 'comandos' },
  { id: 'read', one: 'leitura', many: 'leituras' },
  { id: 'edit', one: 'edição', many: 'edições' },
  { id: 'search', one: 'busca', many: 'buscas' },
  { id: 'web', one: 'acesso web', many: 'acessos web' },
  { id: 'task', one: 'subagente', many: 'subagentes' },
  { id: 'mcp', one: 'ferramenta MCP', many: 'ferramentas MCP' },
  { id: 'plan', one: 'plano', many: 'planos' },
  { id: 'other', one: 'ferramenta', many: 'ferramentas' },
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number]['id'];

export function activityKind(p: Activity): ActivityKind {
  if (p.type === 'thinking') return 'thinking';
  const c = p.category || 'other';
  return (ACTIVITY_KINDS.some((k) => k.id === c) ? c : 'other') as ActivityKind;
}

/** Tool calls a programmatic execution made (its children). */
export const programCalls = (p: Part): ToolPart[] => (p.type === 'tool' && p.category === 'program' ? (p.children || []).filter((c): c is ToolPart => c.type === 'tool') : []);

/** Relevant errors among parts, including the calls made inside programmatic executions. */
export function relevantErrors(parts: Part[]): ToolPart[] {
  const out: ToolPart[] = [];
  for (const p of parts) {
    if (isRelevantError(p)) out.push(p);
    for (const c of programCalls(p)) if (isRelevantError(c)) out.push(c);
  }
  return out;
}

/**
 * A tool failure the user should see in every mode. Interrupted calls are not failures, and a
 * search that found nothing (grep's exit code 1 with no output) is not either.
 */
export function isRelevantError(p: Part): p is ToolPart {
  if (p.type !== 'tool' || !p.done || !p.isError || p.interrupted) return false;
  if (p.category === 'search' && p.exitCode === 1 && !(p.output || '').trim()) return false;
  return true;
}

export type GroupStatus = 'running' | 'waiting' | 'error' | 'interrupted' | 'ok';

export interface GroupSummary {
  total: number;
  counts: { id: ActivityKind; n: number; label: string }[];
  durationMs: number;
  status: GroupStatus;
  errors: ToolPart[];
  /** What is running right now (for the header while the group is live). */
  current: string | null;
}

const endOf = (p: Activity, now: number) => {
  if (!p.done) return now;
  if (p.endedAt) return p.endedAt;
  return p.startedAt + (p.durationMs || 0);
};

/**
 * Counts per kind, wall-clock span (first start to last end; parts running in parallel are not
 * summed twice), status and relevant errors. `waitingTools`: tools with a pending approval.
 * `ongoing`: the group is the tail of a running turn — still in progress even in the gap between
 * two activities (all parts done, the next one not started yet).
 */
export function summarizeGroup(parts: Activity[], now = Date.now(), waitingTools?: ReadonlySet<string>, ongoing = false): GroupSummary {
  const n = new Map<ActivityKind, number>();
  let start = Infinity;
  let end = 0;
  let running = false;
  let waiting = false;
  let interrupted = false;
  let current: string | null = null;
  const errors: ToolPart[] = [];
  let calls = 0;
  for (const p of parts) {
    calls += programCalls(p).length;
    const k = activityKind(p);
    n.set(k, (n.get(k) || 0) + 1);
    start = Math.min(start, p.startedAt);
    end = Math.max(end, endOf(p, now));
    if (!p.done) {
      running = true;
      current = p.type === 'thinking' ? 'Pensando…' : p.title || p.name || 'ferramenta';
      if (p.type === 'tool' && waitingTools?.has(p.toolId)) waiting = true;
    }
    if (p.interrupted) interrupted = true;
    errors.push(...relevantErrors([p]));
  }
  const counts = ACTIVITY_KINDS.filter((k) => n.has(k.id)).map((k) => {
    const c = n.get(k.id)!;
    const extra = k.id === 'program' ? ` (${calls} ${calls === 1 ? 'chamada' : 'chamadas'})` : '';
    return { id: k.id, n: c, label: `${c} ${c === 1 ? k.one : k.many}${extra}` };
  });
  if (ongoing) { running = true; end = now; }
  const status: GroupStatus = waiting ? 'waiting' : running ? 'running' : errors.length ? 'error' : interrupted ? 'interrupted' : 'ok';
  return { total: parts.length, counts, durationMs: Number.isFinite(start) ? Math.max(0, end - start) : 0, status, errors, current };
}
