// Panel under the session header listing every MCP server of the session: state, origin,
// transport, tools, auth, the (cleaned) error and how to fix it.
import { Copy, RefreshCw, Server, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { fmtClock, truncate, NO_MCP } from '@/lib/format';
import { useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { McpServer, ProviderId } from '@/store/types';
import { useThrottledActiveSession } from './use-throttled-session';
import { mcpHint, mcpState, mcpSummary, readableMcpError, sortMcp, toggleMcp } from './mcp';
import { MCP_BADGE, McpStateDot } from './StateDot';

function copy(text: string) {
  navigator.clipboard.writeText(text).then(() => toast.success('Copiado.'), () => toast.error('Não foi possível copiar.'));
}

function McpRow({ m, provider }: { m: McpServer; provider: ProviderId }) {
  const st = mcpState(m.status);
  const meta = [
    m.scope,
    m.transport,
    m.tools != null ? `${m.tools} ferramenta${m.tools === 1 ? '' : 's'}` : null,
    m.auth && !['unsupported', 'unknown'].includes(m.auth) ? `auth: ${m.auth}` : null,
  ].filter(Boolean).join(' · ');
  const hint = mcpHint(m, provider);
  return (
    <div className="grid grid-cols-[10px_1fr_auto] items-start gap-2.5 rounded-md bg-surface-2 px-2.5 py-1.5 text-[12.5px]">
      <McpStateDot dot={st.dot} className="mt-[5px]" />
      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="font-mono text-xs font-semibold text-foreground">{m.name}</span>
          {meta && <span className="text-[11.5px] text-muted-foreground">{meta}</span>}
        </div>
        {m.error && (
          <Tooltip>
            <TooltipTrigger asChild>
              <div className="mt-0.5 cursor-default font-mono text-[11px] break-words text-err/90">
                {truncate(readableMcpError(m.error), 240)}
              </div>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="max-w-[560px] font-mono text-[11px] break-all whitespace-pre-wrap">{m.error}</TooltipContent>
          </Tooltip>
        )}
        {hint && (
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted-foreground">
            <span>{hint.text}</span>
            {hint.command && (
              <>
                <code className="rounded bg-surface-3 px-1.5 py-px font-mono text-[11px] text-text-2">{hint.command}</code>
                <button
                  className="rounded p-0.5 text-muted-foreground hover:bg-surface-3 hover:text-foreground"
                  aria-label="Copiar comando"
                  title="Copiar comando"
                  onClick={() => copy(hint.command!)}
                >
                  <Copy className="size-3" />
                </button>
              </>
            )}
          </div>
        )}
      </div>
      <span className={cn('rounded-full px-2 py-px text-[11px] whitespace-nowrap', MCP_BADGE[st.dot])}>{st.label}</span>
    </div>
  );
}

export function McpPanel() {
  const open = useApp((st) => st.mcpOpen);
  const s = useThrottledActiveSession(250);
  if (!s || !open) return null;
  const list = sortMcp(s.info.mcpServers || []);
  const sum = mcpSummary(list);
  const summary = sum.total
    ? `${sum.total} no total · ${sum.connected} conectado(s)${sum.pending ? ` · ${sum.pending} conectando` : ''}${sum.auth ? ` · ${sum.auth} precisa(m) de login` : ''}${sum.failed ? ` · ${sum.failed} com falha` : ''}`
    : 'nenhum informado ainda';
  return (
    <section aria-label="Servidores MCP" className="max-h-[320px] shrink-0 overflow-y-auto border-b border-border bg-surface-1 px-4 py-2.5">
      <div className="mb-2 flex items-center gap-2.5 text-[12.5px]">
        <Server className="size-3.5 text-muted-foreground" />
        <b className="font-semibold">Servidores MCP</b>
        <span className="min-w-0 truncate text-muted-foreground">{summary}</span>
        <span className="flex-1" />
        {s.info.mcpUpdatedAt ? <span className="shrink-0 text-xs text-muted-foreground">atualizado {fmtClock(s.info.mcpUpdatedAt)}</span> : null}
        {!NO_MCP.has(s.meta.provider) && (
          <Button variant="outline" size="xs" className="h-6 shrink-0 text-xs" onClick={() => void A.refreshMcp()}>
            <RefreshCw /> Atualizar
          </Button>
        )}
        <Button variant="ghost" size="icon-xs" className="shrink-0" aria-label="Fechar painel MCP" title="Fechar" onClick={() => toggleMcp(false)}>
          <X />
        </Button>
      </div>
      <div className="flex flex-col gap-1">
        {!list.length && (
          <div className="text-xs text-muted-foreground">
            {s.meta.provider === 'api'
              ? 'Agentes de API usam só as ferramentas locais do app (ler, buscar, editar arquivos e rodar comandos); servidores MCP não estão disponíveis.'
              : s.meta.provider === 'gemini'
              ? 'O Gemini CLI não informa os servidores MCP no modo headless.'
              : 'O CLI ainda não informou os servidores MCP (aparecem quando a sessão inicia).'}
          </div>
        )}
        {list.map((m) => <McpRow key={m.name} m={m} provider={s.meta.provider} />)}
      </div>
    </section>
  );
}
