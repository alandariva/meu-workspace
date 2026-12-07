import { ChevronRight, Copy, RefreshCw, Server, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { fmtClock, truncate, NO_MCP } from '@/lib/format';
import { useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { McpServer, McpTool, ProviderId } from '@/store/types';
import { useThrottledActiveSession } from './use-throttled-session';
import { mcpHint, mcpState, mcpSummary, readableMcpError, sortMcp, toggleMcp } from './mcp';
import { MCP_BADGE, McpStateDot } from './StateDot';

function copy(text: string) {
  navigator.clipboard.writeText(text).then(() => toast.success('Copiado.'), () => toast.error('Não foi possível copiar.'));
}

function ToolDetails({ tool }: { tool: McpTool }) {
  const metadata = [
    { label: 'Parâmetros de entrada', value: tool.inputSchema },
    { label: 'Formato da saída', value: tool.outputSchema },
    { label: 'Anotações', value: tool.annotations },
  ].filter(({ value }) => value != null);
  return (
    <li className="rounded-md border border-border px-3 py-2">
      <code className="font-semibold break-all">{tool.name}</code>
      {tool.title && tool.title !== tool.name && <span className="ml-2 text-muted-foreground">{tool.title}</span>}
      <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{tool.description || 'Sem descrição fornecida.'}</p>
      {metadata.map(({ label, value }) => (
        <details key={label} className="mt-2">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">{label}</summary>
          <pre className="mt-1 max-h-48 overflow-auto rounded bg-surface-3 p-2 text-[11px]" tabIndex={0}>{JSON.stringify(value, null, 2)}</pre>
        </details>
      ))}
    </li>
  );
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
    <details className="group/server rounded-md bg-surface-2 text-[12.5px]">
      <summary className="grid cursor-pointer list-none grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-2.5 rounded-md p-3 hover:bg-surface-3 [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className="size-3.5 text-muted-foreground group-open/server:rotate-90" />
        <McpStateDot dot={st.dot} />
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="font-mono text-xs font-semibold break-all text-foreground">{m.name}</span>
          {meta && <span className="text-[11.5px] text-muted-foreground">{meta}</span>}
        </div>
        <span className={cn('rounded-full px-2 py-px text-[11px] whitespace-nowrap', MCP_BADGE[st.dot])}>{st.label}</span>
      </summary>
      <div className="min-w-0 space-y-2 px-3 pb-3">
        <div>
          {m.title && m.title !== m.name && <p className="font-medium break-words">{m.title}</p>}
          {m.version && <p className="break-words text-muted-foreground">Versão {m.version}</p>}
          <p className="whitespace-pre-wrap break-words text-muted-foreground">{m.description || 'Sem descrição fornecida pelo servidor.'}</p>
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
        <div>
          <h3 className="mb-1 font-medium">Ferramentas</h3>
          {m.toolDetails?.length ? (
            <ul className="grid gap-1.5">
              {m.toolDetails.map((tool) => <ToolDetails key={tool.name} tool={tool} />)}
            </ul>
          ) : (
            <p className="text-muted-foreground">
              {m.toolDetails && st.dot === 'ready' ? 'Nenhuma ferramenta disponível.' : 'A lista de ferramentas ainda não está disponível.'}
            </p>
          )}
        </div>
      </div>
    </details>
  );
}

export function McpPanel() {
  const open = useApp((st) => st.mcpOpen);
  const s = useThrottledActiveSession(250);
  if (!s) return null;
  const list = sortMcp(s.info.mcpServers || []);
  const sum = mcpSummary(list);
  const summary = sum.total
    ? `${sum.total} no total · ${sum.connected} ${sum.connected === 1 ? 'conectado' : 'conectados'}${sum.pending ? ` · ${sum.pending} conectando` : ''}${sum.auth ? ` · ${sum.auth} ${sum.auth === 1 ? 'precisa' : 'precisam'} de login` : ''}${sum.failed ? ` · ${sum.failed} com falha` : ''}`
    : 'Nenhum servidor informado ainda.';
  return (
    <Dialog open={open} onOpenChange={toggleMcp}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
        onCloseAutoFocus={(event) => {
          const trigger = document.getElementById('session-mcp-trigger');
          if (trigger) {
            event.preventDefault();
            trigger.focus();
          }
        }}
      >
        <DialogHeader className="shrink-0 border-b border-border p-4 text-left">
          <div className="flex items-center justify-between gap-2">
            <DialogTitle className="flex items-center gap-2">
              <Server className="size-4 text-muted-foreground" /> Servidores MCP
            </DialogTitle>
            <DialogClose asChild>
              <Button variant="ghost" size="icon-xs" aria-label="Fechar detalhes de MCP" title="Fechar"><X /></Button>
            </DialogClose>
          </div>
          <DialogDescription>{summary}</DialogDescription>
          <div className="flex flex-wrap items-center gap-2">
            {!NO_MCP.has(s.meta.provider) && (
              <Button variant="outline" size="xs" onClick={() => void A.refreshMcp()}>
                <RefreshCw /> Atualizar
              </Button>
            )}
            {s.info.mcpUpdatedAt ? <span className="text-xs text-muted-foreground">Atualizado às {fmtClock(s.info.mcpUpdatedAt)}</span> : null}
          </div>
        </DialogHeader>
        <div key={s.meta.id} className="flex min-h-0 flex-col gap-1.5 overflow-y-auto p-4">
          {!list.length && (
            <div className="text-xs text-muted-foreground">
              {s.meta.provider === 'api'
                ? 'Sessões de API usam as ferramentas locais do app.'
                : s.meta.provider === 'gemini'
                ? 'O Gemini CLI não informa os servidores MCP no modo headless.'
                : 'O CLI ainda não informou os servidores MCP (aparecem quando a sessão inicia).'}
            </div>
          )}
          {list.map((m) => <McpRow key={m.name} m={m} provider={s.meta.provider} />)}
        </div>
      </DialogContent>
    </Dialog>
  );
}
