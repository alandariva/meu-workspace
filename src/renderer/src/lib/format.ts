// Formatting helpers (pt-BR), shared by every view.

export function fmtTokens(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return '—';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 1 : 2).replace(/\.0+$/, '') + 'M';
  if (n >= 1e4) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  if (n >= 1e3) return (n / 1e3).toFixed(2).replace(/0$/, '') + 'k';
  return String(Math.round(n));
}

/** A token count as typed by the user ('1M', '128k', '1048576', '1,5M') → tokens, or null. */
export function parseTokens(s: string | number | null | undefined): number | null {
  if (s == null || s === '') return null;
  if (typeof s === 'number') return Number.isFinite(s) && s > 0 ? Math.round(s) : null;
  const m = /^([0-9][0-9.,]*)([kmg])?$/i.exec(String(s).trim().replace(/\s+/g, ''));
  if (!m) return null;
  const mult = { k: 1e3, m: 1e6, g: 1e9 }[(m[2] || '').toLowerCase()] || 1;
  const n = Number(m[1].replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.round(n * mult) : null;
}

export const fmtInt = (n: number | null | undefined) => (n == null ? '—' : Math.round(n).toLocaleString('pt-BR'));

export function fmtMs(ms: number | null | undefined): string {
  if (ms == null || Number.isNaN(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  if (m < 60) return `${m} min ${r ? r + ' s' : ''}`.trim();
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
}

export const fmtClock = (ts?: number | null) => (ts ? new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');

export function fmtRelative(ts?: number | null): string {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60e3) return 'agora';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} min`;
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} h`;
  return new Date(ts).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' });
}

export function fmtUntil(ts?: number | null): string {
  if (!ts) return '';
  const diff = ts - Date.now();
  const at = new Date(ts);
  const when = diff > 86400e3
    ? at.toLocaleString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : at.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return diff <= 0 ? `reiniciou (${when})` : `reinicia em ${fmtMs(diff)} (${when})`;
}

export const fmtUsd = (v?: number | null) => (v == null ? '—' : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(v < 1 ? 3 : 2)}`);

export const basename = (p?: string | null) => (p || '').split(/[\\/]/).filter(Boolean).pop() || p || '';

// Name of the OS file manager, for "Abrir no …" labels (Explorer / Finder / generic on Linux).
const UA = typeof navigator !== 'undefined' ? navigator.userAgent : '';
export const FILE_MANAGER = UA.includes('Windows') ? 'Explorer' : UA.includes('Mac') ? 'Finder' : 'gerenciador de arquivos';

// Terminal colors and title sequences in CLI output, shown as plain text.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export const stripAnsi = (s: string) => (s.includes('\x1b') ? s.replace(ANSI, '') : s);

export const truncate =(s: unknown, n: number) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n) + '…' : t; };

export function pretty(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

export const PROVIDER_META: Record<string, { name: string; short: string; color: string }> = {
  claude: { name: 'Claude', short: 'Claude', color: 'var(--claude)' },
  codex: { name: 'ChatGPT · Codex', short: 'Codex', color: 'var(--codex)' },
  gemini: { name: 'Gemini', short: 'Gemini', color: 'var(--gemini)' },
  api: { name: 'Agente de API', short: 'API', color: 'var(--api)' },
  manual: { name: 'Manual', short: 'Manual', color: 'var(--manual)' },
};

/** Kinds of API connection for API agents. */
export const API_KIND_META: Record<string, { name: string; short: string; keyHint: string; urlHint: string }> = {
  openai: { name: 'OpenAI', short: 'OpenAI', keyHint: 'sk-…', urlHint: 'Outro servidor compatível com a API da OpenAI (OpenRouter, LM Studio, Groq…)? Troque a URL.' },
  anthropic: { name: 'Anthropic (Claude)', short: 'Claude API', keyHint: 'sk-ant-…', urlHint: 'Só troque a URL se usar um proxy compatível com a API da Anthropic.' },
  ollama: { name: 'Ollama (local)', short: 'Ollama', keyHint: 'opcional', urlHint: 'Ollama na sua máquina ou em outro computador da rede (endpoint compatível com OpenAI, /v1).' },
};

/** Short name shown for a session's agent: the CLI, or the API agent's own name. */
export const sessionAgentLabel = (m: { provider: string; agentName?: string }) =>
  (m.provider === 'api' ? m.agentName || 'API' : PROVIDER_META[m.provider]?.short || m.provider);

/** Providers without MCP servers to show (Gemini headless, API agents). */
export const NO_MCP = new Set(['gemini', 'api', 'manual']);

export const STATE_LABEL: Record<string, string> = {
  idle: 'Inativa', starting: 'Iniciando', ready: 'Pronto', running: 'Trabalhando', thinking: 'Pensando',
  writing: 'Escrevendo', tool: 'Usando ferramenta', waiting: 'Aguardando você', compacting: 'Compactando contexto',
  error: 'Erro', stopped: 'Parado',
};

export const BUSY_STATES = new Set(['starting', 'running', 'thinking', 'writing', 'tool', 'compacting']);

export const PERMISSION_MODES = [
  { id: 'ask', label: 'Perguntar sempre' },
  { id: 'acceptEdits', label: 'Aceitar edições' },
  { id: 'plan', label: 'Modo plano (só leitura)' },
  { id: 'auto', label: 'Automático' },
  { id: 'bypass', label: 'Sem restrições ⚠' },
];

export const DEFAULT_MODELS: Record<string, { id: string; label: string }[]> = {
  claude: [{ id: 'default', label: 'Padrão' }, { id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }, { id: 'haiku', label: 'Haiku' }, { id: 'fable', label: 'Fable' }],
  codex: [{ id: 'default', label: 'Padrão do Codex' }],
  gemini: [{ id: 'default', label: 'Padrão do CLI' }, { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }, { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }],
  api: [{ id: 'default', label: 'Padrão do agente' }],
  manual: [{ id: 'default', label: 'Você responde' }],
};

export const EFFORTS: Record<string, string[]> = {
  claude: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['default', 'low', 'medium', 'high', 'xhigh'],
  gemini: ['default'],
  api: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
  manual: ['default'],
};
