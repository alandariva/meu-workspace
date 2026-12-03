// Small colored dots: the session state (ready / busy / waiting / error) and MCP states.
import { cn } from '@/lib/utils';
import { BUSY_STATES } from '@/lib/format';
import type { McpDot, McpTone } from './mcp';

export function stateDotClass(state?: string | null) {
  if (!state) return 'bg-faint';
  if (state === 'ready') return 'bg-ok';
  if (state === 'error') return 'bg-err';
  if (state === 'waiting') return 'bg-warn animate-mw-pulse';
  if (BUSY_STATES.has(state)) return 'bg-info animate-mw-pulse';
  return 'bg-faint';
}

export function StateDot({ state, className }: { state?: string | null; className?: string }) {
  return <span aria-hidden className={cn('inline-block size-2 shrink-0 rounded-full', stateDotClass(state), className)} />;
}

const MCP_DOT: Record<McpDot, string> = {
  ready: 'bg-ok',
  waiting: 'bg-info animate-mw-pulse',
  auth: 'bg-warn',
  error: 'bg-err',
  off: 'bg-faint',
};
const MCP_TONE_DOT: Record<McpTone, string> = {
  ok: 'bg-ok',
  pending: 'bg-info animate-mw-pulse',
  warn: 'bg-warn',
  err: 'bg-err',
  none: 'bg-faint',
};

export function McpStateDot({ dot, tone, className }: { dot?: McpDot; tone?: McpTone; className?: string }) {
  const cls = dot ? MCP_DOT[dot] : MCP_TONE_DOT[tone || 'none'];
  return <span aria-hidden className={cn('inline-block size-2 shrink-0 rounded-full', cls, className)} />;
}

/** Badge colors for an MCP state label. */
export const MCP_BADGE: Record<McpDot, string> = {
  ready: 'bg-ok/15 text-ok',
  waiting: 'bg-info/15 text-info',
  auth: 'bg-warn/15 text-warn',
  error: 'bg-err/15 text-err',
  off: 'bg-surface-3 text-text-2',
};
