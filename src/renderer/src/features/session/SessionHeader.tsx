// Header of the active session: provider, title (double-click to rename), model · folder,
// the MCP pill and the session buttons (refresh, Remote Control, raw events, stop CLI).
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Power, RadioTower, RefreshCw, ScrollText } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { PROVIDER_META } from '@/lib/format';
import { useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { SessionState } from '@/store/types';
import { useThrottledActiveSession } from './use-throttled-session';
import { mcpSummary, mcpTone, toggleMcp } from './mcp';
import { McpStateDot } from './StateDot';

const PROVIDER_BG: Record<string, string> = { claude: 'bg-claude', codex: 'bg-codex', gemini: 'bg-gemini' };

function Tip({ tip, children }: { tip: ReactNode; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-[420px] break-all">{tip}</TooltipContent>
    </Tooltip>
  );
}

/** A header button: icon always, label only when the header is wide enough (container query). */
function HeaderButton({ icon, label, tip, onClick, className, pressed }: { icon: ReactNode; label: string; tip: ReactNode; onClick: () => void; className?: string; pressed?: boolean }) {
  return (
    <Tip tip={tip}>
      <Button
        variant="ghost"
        size="xs"
        aria-label={label}
        aria-pressed={pressed}
        onClick={onClick}
        className={cn('h-7 shrink-0 gap-1.5 px-2 text-xs text-text-2 hover:text-foreground', className)}
      >
        {icon}
        <span className="hidden @[1000px]:inline">{label}</span>
      </Button>
    </Tip>
  );
}

function SessionTitle({ s }: { s: SessionState }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => { if (editing) { input.current?.focus(); input.current?.select(); } }, [editing]);
  // Switching sessions cancels an unfinished rename.
  useEffect(() => { setEditing(false); }, [s.meta.id]);

  const start = () => { done.current = false; setDraft(s.meta.title); setEditing(true); };
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    setEditing(false);
    const t = draft.trim();
    if (save && t && t !== s.meta.title) void A.updateSession({ title: t });
  };

  if (editing) {
    return (
      <Input
        ref={input}
        value={draft}
        aria-label="Título da sessão"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); finish(true); }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
        }}
        className="h-7 min-w-[220px] max-w-[45%] flex-[0_1_420px] px-2 text-[13px] font-semibold"
      />
    );
  }
  return (
    <span
      className="min-w-[160px] max-w-[45%] shrink cursor-text truncate text-[13px] font-semibold text-foreground"
      title={`${s.meta.title}\n(clique duas vezes para renomear)`}
      onDoubleClick={start}
    >
      {s.meta.title}
    </span>
  );
}

function McpPill({ s, open }: { s: SessionState; open: boolean }) {
  const list = s.info.mcpServers || [];
  if (!list.length && s.meta.provider === 'gemini') return null;
  const sum = mcpSummary(list);
  const tone = mcpTone(sum);
  const part = (n: number, label: string, cls: string) => (n ? <span className={cn('text-[11px]', cls)}>{n} {label}</span> : null);
  return (
    <Tip tip="Servidores MCP desta sessão (clique para detalhes)">
      <Button
        variant="ghost"
        size="xs"
        aria-pressed={open}
        aria-expanded={open}
        onClick={() => toggleMcp()}
        className={cn(
          'h-7 shrink-0 gap-1.5 border border-border px-2 text-xs text-text-2 hover:text-foreground',
          open && 'bg-surface-3 text-foreground',
          tone === 'err' && 'border-err/40',
          tone === 'warn' && 'border-warn/40',
        )}
      >
        <McpStateDot tone={tone} />
        MCP
        {!sum.total && <span className="text-[11px] text-muted-foreground">verificando…</span>}
        {part(sum.connected, 'ok', 'text-ok')}
        {part(sum.pending, 'conectando', 'text-info')}
        {part(sum.auth, 'login', 'text-warn')}
        {part(sum.failed, 'falha', 'text-err')}
      </Button>
    </Tip>
  );
}

export function SessionHeader() {
  const s = useThrottledActiveSession(150);
  const mcpOpen = useApp((st) => st.mcpOpen);
  if (!s) return null;
  const m = s.meta;
  const remoteOn = !!s.remote?.enabled;
  const model = s.info.model || m.resolvedModel || m.model;
  return (
    <div className="@container shrink-0 border-b border-border bg-background">
      <div className="flex min-h-11 items-center gap-2.5 px-4 py-1.5">
        <span className={cn('shrink-0 rounded px-2 py-px text-[11px] font-semibold text-white', PROVIDER_BG[m.provider] || 'bg-surface-3')}>
          {PROVIDER_META[m.provider]?.short || m.provider}
        </span>
        <SessionTitle s={s} />
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={m.cwd}>
          {model} · {m.cwd}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <McpPill s={s} open={mcpOpen} />
          <HeaderButton
            icon={<RefreshCw />}
            label="Atualizar"
            tip="Atualizar contexto e limites"
            onClick={() => void A.refreshSession(m.id)}
          />
          {m.provider === 'claude' && (
            <HeaderButton
              icon={<RadioTower />}
              label={remoteOn ? 'Remote ligado' : 'Remote'}
              pressed={remoteOn}
              tip={remoteOn ? `Remote Control ligado: ${s.remote?.url || '(aguardando link)'}` : 'Disponibilizar esta sessão no Remote Control (claude.ai / app)'}
              onClick={() => void A.toggleRemote(m.id)}
              className={remoteOn ? 'text-ok hover:text-ok' : undefined}
            />
          )}
          <HeaderButton
            icon={<ScrollText />}
            label="Eventos"
            tip="Eventos brutos (Ctrl+J)"
            onClick={() => A.toggleDrawer('raw')}
          />
          <HeaderButton
            icon={<Power />}
            label="Parar CLI"
            tip="Encerrar o processo do CLI desta sessão"
            onClick={() => void A.stopSession(m.id)}
          />
        </div>
      </div>
    </div>
  );
}
