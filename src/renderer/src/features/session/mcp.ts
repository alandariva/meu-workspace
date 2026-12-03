// MCP server status vocabulary shared by the header pill, the MCP panel and the inspector.
// The main process normalizes every CLI to: connected | pending | needs-auth | failed |
// disabled | cancelled | idle (see src/main/providers/codex.js codexMcpStatus).
import type { McpServer, ProviderId } from '@/store/types';
import { setApp, getApp } from '@/store/app-store';
import * as A from '@/store/actions';

export type McpDot = 'ready' | 'waiting' | 'auth' | 'error' | 'off';
export type McpTone = 'ok' | 'pending' | 'warn' | 'err' | 'none';

export const MCP_STATES: Record<string, { label: string; dot: McpDot; order: number }> = {
  connected: { label: 'conectado', dot: 'ready', order: 3 },
  pending: { label: 'conectando', dot: 'waiting', order: 1 },
  'needs-auth': { label: 'precisa login', dot: 'auth', order: 2 },
  failed: { label: 'falhou', dot: 'error', order: 0 },
  disabled: { label: 'desativado', dot: 'off', order: 5 },
  cancelled: { label: 'cancelado', dot: 'off', order: 5 },
  idle: { label: 'não iniciado', dot: 'off', order: 4 },
};
// A few raw spellings some sources still use.
const ALIASES: Record<string, string> = { ready: 'connected', starting: 'pending' };

export const mcpState = (status?: string | null) =>
  MCP_STATES[ALIASES[status || ''] || status || ''] || { label: status || 'desconhecido', dot: 'off' as McpDot, order: 6 };

export function mcpSummary(list: McpServer[] = []) {
  const count = (st: string) => list.filter((m) => (ALIASES[m.status] || m.status) === st).length;
  return { total: list.length, connected: count('connected'), pending: count('pending'), auth: count('needs-auth'), failed: count('failed') };
}

export function mcpTone(sum: ReturnType<typeof mcpSummary>): McpTone {
  return sum.failed ? 'err' : sum.pending ? 'pending' : sum.auth ? 'warn' : sum.total ? 'ok' : 'none';
}

export function sortMcp(list: McpServer[] = []) {
  return [...list].sort((a, b) => mcpState(a.status).order - mcpState(b.status).order || a.name.localeCompare(b.name));
}

// Codex errors embed long Rust type paths ("Transport [codex_rmcp_client::...<...>]");
// drop them for display (the full text stays in the tooltip).
export function readableMcpError(text: unknown): string {
  return String(text ?? '')
    .replace(/\s*\[[\w:<>,\s]{20,}\]/g, '')
    .replace(/(Send message error Transport)(,? ?error:)?/g, 'erro de transporte:')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** How to fix a server that is not connected. `command` is a shell command worth copying. */
export function mcpHint(m: McpServer, provider: ProviderId | string): { text: string; command?: string } | null {
  const status = ALIASES[m.status] || m.status;
  if (status === 'needs-auth') {
    if (provider === 'codex') return { text: 'Rode no terminal:', command: `codex mcp login ${m.name}` };
    if (m.scope === 'claudeai' || /^claude\.ai /.test(m.name)) return { text: 'Conector do claude.ai: autorize em claude.ai → Configurações → Conectores.' };
    return { text: 'Autentique com /mcp numa sessão interativa do Claude Code.' };
  }
  if (status === 'pending') return { text: 'Ainda conectando em segundo plano; as ferramentas aparecem quando ficar pronto.' };
  if (status === 'failed' && !m.error) return { text: 'Falhou ao iniciar. Veja os logs (Ctrl+J → Logs).' };
  return null;
}

export const toggleMcp = A.toggleMcp;
