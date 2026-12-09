// Tool Execution Mode in the interface: labels and the cross-session comparison (pure functions
// over the session metadata the main process keeps, see src/main/tool-modes/stats.js).
import type { SessionMeta, ToolModeBucket, ToolModeId } from '@/store/types';

export const TOOL_MODE_LABEL: Record<ToolModeId | 'unknown', string> = {
  auto: 'Automático', direct: 'Direto', hybrid: 'Code Mode (híbrido)', code_only: 'Somente Code Mode', unknown: 'não observado',
};
export const TOOL_MODE_SHORT: Record<ToolModeId | 'unknown', string> = {
  auto: 'auto', direct: 'direto', hybrid: 'híbrido', code_only: 'só Code Mode', unknown: '?',
};
export const TOOL_MODE_HINT: Record<ToolModeId, string> = {
  auto: 'Não força nada: vale o padrão do agente e do modelo',
  direct: 'Chamadas diretas de ferramentas, sem runtime JavaScript',
  hybrid: 'Chamadas diretas e execução programática (JavaScript) lado a lado',
  code_only: 'As ferramentas elegíveis só são chamadas pelo runtime programático',
};
export const QUOTA_LABEL: Record<string, string> = {
  five_hour: 'janela de 5 h', seven_day: 'semanal', primary: 'janela primária', secondary: 'janela secundária',
};
export const TOOL_MODE_PROVIDERS = new Set(['claude', 'codex', 'api']);

export interface ModeRow extends ToolModeBucket {
  provider: string;
  mode: ToolModeId | 'unknown';
  sessions: number;
  models: string[];
}

const ZERO = (): ToolModeBucket => ({
  turns: 0, durationMs: 0, requests: 0, inputNew: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0,
  direct: 0, programmatic: 0, programs: 0, programsLive: 0, programMs: 0, quota: {},
});

function add(into: ToolModeBucket, b: Partial<ToolModeBucket>) {
  for (const k of Object.keys(ZERO()) as (keyof ToolModeBucket)[]) {
    if (k === 'quota') {
      for (const [w, pp] of Object.entries(b.quota || {})) into.quota[w] = Math.round(((into.quota[w] || 0) + (pp || 0)) * 100) / 100;
    } else (into[k] as number) += (b[k] as number) || 0;
  }
}

/** Per session: its buckets (mode -> metrics). */
export function sessionRows(meta: SessionMeta): ModeRow[] {
  return Object.entries(meta.toolModeStats || {}).filter(([, b]) => b && b.turns > 0).map(([mode, b]) => {
    const row: ModeRow = { ...ZERO(), provider: meta.provider, mode: mode as ModeRow['mode'], sessions: 1, models: meta.resolvedModel ? [meta.resolvedModel] : [] };
    add(row, b!);
    return row;
  });
}

/** Every session summed by provider × effective mode (only turns that happened count). */
export function compareModes(metas: SessionMeta[]): ModeRow[] {
  const rows = new Map<string, ModeRow>();
  for (const m of metas) {
    if (!TOOL_MODE_PROVIDERS.has(m.provider)) continue;
    for (const r of sessionRows(m)) {
      const key = `${r.provider}:${r.mode}`;
      const cur = rows.get(key) || { ...ZERO(), provider: r.provider, mode: r.mode, sessions: 0, models: [] };
      add(cur, r);
      cur.sessions++;
      for (const mo of r.models) if (!cur.models.includes(mo)) cur.models.push(mo);
      rows.set(key, cur);
    }
  }
  const order = ['direct', 'hybrid', 'code_only', 'auto', 'unknown'];
  return [...rows.values()].sort((a, b) => a.provider.localeCompare(b.provider) || order.indexOf(a.mode) - order.indexOf(b.mode));
}

/** Average per turn (null without turns). */
export const perTurn = (r: ToolModeBucket, v: number) => (r.turns ? v / r.turns : null);
