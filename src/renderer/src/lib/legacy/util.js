// Small DOM and formatting helpers.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

// Like Element.append, but skips null/false (native append would print "null").
export function add(el, ...children) { append(el, children); return el; }

export function fmtTokens(n) {
  if (n == null || Number.isNaN(n)) return '—';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 1 : 2).replace(/\.0+$/, '') + 'M';
  if (n >= 1e4) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  if (n >= 1e3) return (n / 1e3).toFixed(2).replace(/0$/, '') + 'k';
  return String(Math.round(n));
}

export function fmtInt(n) { return n == null ? '—' : Math.round(n).toLocaleString('pt-BR'); }

export function fmtMs(ms) {
  if (ms == null || Number.isNaN(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  if (m < 60) return `${m} min ${r ? r + ' s' : ''}`.trim();
  const hh = Math.floor(m / 60);
  return `${hh} h ${m % 60} min`;
}

export function fmtClock(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function fmtRelative(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60e3) return 'agora';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} min`;
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} h`;
  return new Date(ts).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' });
}

export function fmtUntil(ts) {
  if (!ts) return '';
  const diff = ts - Date.now();
  const at = new Date(ts);
  const when = diff > 86400e3
    ? at.toLocaleString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : at.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  if (diff <= 0) return `reiniciou (${when})`;
  return `reinicia em ${fmtMs(diff)} (${when})`;
}

export function fmtUsd(v) {
  if (v == null) return '—';
  return v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(v < 1 ? 3 : 2)}`;
}

export function basename(p) { return (p || '').split(/[\\/]/).filter(Boolean).pop() || p || ''; }

export function truncate(s, n) { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; }

export function pretty(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

export function throttle(fn, ms) {
  let t = null; let pending = false;
  return (...args) => {
    if (t) { pending = true; return; }
    fn(...args);
    t = setTimeout(() => { t = null; if (pending) { pending = false; fn(...args); } }, ms);
  };
}

export function toast(text, level = 'info', ms = 4000) {
  const root = document.getElementById('toast-root');
  const el = h('div', { class: `toast ${level}` }, text);
  root.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

export const PROVIDER_META = {
  claude: { name: 'Claude', color: 'var(--claude)', short: 'Claude' },
  codex: { name: 'ChatGPT · Codex', color: 'var(--codex)', short: 'Codex' },
  gemini: { name: 'Gemini', color: 'var(--gemini)', short: 'Gemini' },
};

export const STATE_LABEL = {
  idle: 'Inativa', starting: 'Iniciando', ready: 'Pronto', running: 'Trabalhando', thinking: 'Pensando',
  writing: 'Escrevendo', tool: 'Usando ferramenta', waiting: 'Aguardando você', compacting: 'Compactando contexto',
  error: 'Erro', stopped: 'Parado',
};

export const PERMISSION_MODES = [
  { id: 'ask', label: 'Perguntar sempre' },
  { id: 'acceptEdits', label: 'Aceitar edições' },
  { id: 'plan', label: 'Modo plano (só leitura)' },
  { id: 'auto', label: 'Automático' },
  { id: 'bypass', label: 'Sem restrições ⚠' },
];

export const DEFAULT_MODELS = {
  claude: [
    { id: 'default', label: 'Padrão' }, { id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' },
    { id: 'haiku', label: 'Haiku' }, { id: 'fable', label: 'Fable' },
  ],
  codex: [{ id: 'default', label: 'Padrão do Codex' }],
  gemini: [{ id: 'default', label: 'Padrão do CLI' }, { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }, { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }],
};

export const EFFORTS = {
  claude: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['default', 'low', 'medium', 'high', 'xhigh'],
  gemini: ['default'],
};
