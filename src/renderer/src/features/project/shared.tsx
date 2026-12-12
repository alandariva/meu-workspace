// Small pieces shared by the sidebar, the project page, the dialogs and the command palette.
import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { BUSY_STATES, PROVIDER_META, fmtRelative } from '@/lib/format';
import type { CliId, ProviderInfo } from '@/store/types';

/** The official CLIs (API agents are listed separately: app-store apiAgents). */
export const PROVIDERS: CliId[] = ['claude', 'codex', 'gemini'];

// Static class names (Tailwind only sees literal strings).
export const PROV_BG: Record<string, string> = { claude: 'bg-claude', codex: 'bg-codex', gemini: 'bg-gemini', api: 'bg-api', manual: 'bg-manual' };
export const PROV_TEXT: Record<string, string> = { claude: 'text-claude', codex: 'text-codex', gemini: 'text-gemini', api: 'text-api', manual: 'text-manual' };

/** Colored status dot: blue pulsing while working, yellow pulsing when waiting for the user. */
export function StateDot({ state, className, title }: { state: string | null | undefined; className?: string; title?: string }) {
  const s = state || 'idle';
  const tone = BUSY_STATES.has(s) || s === 'running'
    ? 'bg-info animate-mw-pulse'
    : s === 'waiting' ? 'bg-warn animate-mw-pulse'
      : s === 'error' ? 'bg-err'
        : s === 'ready' ? 'bg-ok' : 'bg-faint';
  return <span title={title} className={cn('inline-block size-2 shrink-0 rounded-full', tone, className)} />;
}

export function ProviderDot({ provider, className }: { provider: string; className?: string }) {
  return <span className={cn('inline-block size-2 shrink-0 rounded-full', PROV_BG[provider] || 'bg-faint', className)} />;
}

export function ProviderBadge({ provider, className }: { provider: string; className?: string }) {
  return (
    <span className={cn('shrink-0 rounded px-2 py-px text-center text-[11px] font-semibold text-white', PROV_BG[provider] || 'bg-surface-3', className)}>
      {PROVIDER_META[provider]?.short || provider || '?'}
    </span>
  );
}

export function shortVersion(v?: string | null) {
  if (!v) return '';
  const m = String(v).match(/\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/);
  return m ? `v${m[0]}` : String(v);
}

/** Whether a new session can start with this CLI, plus a short hint and a tooltip. */
export function providerStatus(p: ProviderInfo | null | undefined, id: string) {
  const name = PROVIDER_META[id]?.name || id;
  if (!p) return { ok: true, level: 'pending' as const, hint: 'verificando…', tip: `Nova sessão ${name} nesta pasta (verificando o CLI…)` };
  if (!p.installed) {
    return { ok: false, level: 'off' as const, hint: 'CLI não instalado', tip: `${name}: CLI não instalado${p.installHint ? ` — instale com: ${p.installHint}` : ''}` };
  }
  if (p.auth?.loggedIn === false) {
    return { ok: false, level: 'warn' as const, hint: 'não logado', tip: `${name}: CLI não logado${p.loginHint ? ` — rode no terminal: ${p.loginHint}` : ' — faça login no terminal'}` };
  }
  const ver = shortVersion(p.version);
  const plan = p.auth?.plan ? `plano ${p.auth.plan}` : p.auth?.loggedIn ? 'logado' : '';
  return {
    ok: true, level: 'ok' as const,
    hint: [ver, plan].filter(Boolean).join(' · ') || 'pronto',
    tip: `Nova sessão ${name} nesta pasta${p.version ? `\n${p.version}` : ''}`,
  };
}

/** Lowercase without accents, for forgiving filters. */
export function fold(s: unknown) {
  return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/** Path of `cwd` relative to the project folder ('' when it is the folder itself). */
export function subfolder(root?: string | null, cwd?: string | null) {
  if (!root || !cwd) return '';
  const norm = (p: string) => String(p).replace(/[\\/]+/g, '/').replace(/\/$/, '');
  const r = norm(root);
  const c = norm(cwd);
  const caseless = /^[a-z]:/i.test(r) || String(root).includes('\\'); // Windows paths
  const rk = caseless ? r.toLowerCase() : r;
  const ck = caseless ? c.toLowerCase() : c;
  if (ck === rk) return '';
  if (ck.startsWith(rk + '/')) return c.slice(r.length + 1);
  return c; // outside the project folder (should not happen): show it whole
}

export const fmtNum = (n: number) => Math.round(n).toLocaleString('pt-BR');

export function fullDate(ts: number) {
  return new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function ago(ts: number) {
  const r = fmtRelative(ts);
  return /^\d+ (min|h)$/.test(r) ? `há ${r}` : r;
}

/** Re-renders every `ms` so relative times ("5 min") stay fresh. */
export function useNow(ms = 30000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
