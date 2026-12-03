// "Sessão" (provider, model, ids, account, Remote Control, MCP servers, tools) and
// "Inicialização do CLI" (startup phases reported by Claude).
import { memo } from 'react';
import { ChevronDown, ChevronRight, Copy, ExternalLink, FileText, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { fmtMs, PROVIDER_META, API_KIND_META } from '@/lib/format';
import { api } from '@/store/api';
import * as A from '@/store/actions';
import type { McpServer, SessionState } from '@/store/types';
import { mcpState } from '@/features/session/mcp';
import { McpStateDot, StateDot } from '@/features/session/StateDot';
import { KV, Note, Section, SubLabel, useCollapse } from './Section';
import { IconAction } from './RefreshButton';

const isWindows = typeof navigator !== 'undefined' && navigator.userAgent.includes('Windows');
const str = (v: any) => (v == null || v === '' ? null : typeof v === 'string' ? v : JSON.stringify(v));

function copy(text: string, what: string) {
  navigator.clipboard.writeText(text).then(() => toast.success(`${what} copiado.`), () => toast.error('Não foi possível copiar.'));
}

function RemoteBlock({ s }: { s: SessionState }) {
  const r = s.remote || {};
  const on = !!r.enabled;
  const label = r.available === false ? 'indisponível nesta conta'
    : on ? (r.state === 'connected' ? 'conectado' : r.state === 'ready' ? 'disponível' : r.state || 'ligando…')
      : 'desligado';
  const dotState = on ? (r.state === 'connected' ? 'ready' : 'waiting') : null;
  return (
    <div className="mt-2.5">
      <SubLabel>Remote Control (claude.ai / app)</SubLabel>
      <div className="flex items-center gap-2 text-xs text-text-2">
        <StateDot state={dotState} className="animate-none" />
        <span>{label}</span>
        {r.available === false ? null : (
          <Button size="xs" variant={on ? 'outline' : 'default'} className="ml-auto h-6 text-xs" onClick={() => void A.toggleRemote(s.meta.id)}>
            {on ? 'Desligar' : 'Ligar'}
          </Button>
        )}
      </div>
      {on && r.url ? (
        <a
          href={r.url}
          className="mt-1 flex items-start gap-1 font-mono text-[11.5px] break-all text-info hover:underline"
          onClick={(e) => { e.preventDefault(); void api.openExternal(r.url!); }}
        >
          <ExternalLink className="mt-0.5 size-3 shrink-0" />{r.url}
        </a>
      ) : null}
      {!on ? (
        <Note className="mt-1">Sessões abertas por este app só aparecem no Remote Control quando ligado aqui (ou com remoteControlAtStartup nas suas configurações do Claude Code).</Note>
      ) : null}
    </div>
  );
}

function McpChip({ sv }: { sv: McpServer }) {
  const st = mcpState(sv.status);
  const suffix = st.dot === 'waiting' ? ' (conectando)' : st.dot === 'auth' ? ' (precisa login)' : st.dot === 'error' ? ' (falhou)' : '';
  const tip = [st.label, sv.tools != null ? `${sv.tools} ferramentas` : null, sv.scope, sv.error].filter(Boolean).join(' · ');
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex cursor-default items-center gap-1 rounded-full bg-surface-3 px-2 py-px text-[11px] text-text-2">
          <McpStateDot dot={st.dot} className="size-1.5 animate-none" />{sv.name}{suffix}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-[360px] break-words">{tip}</TooltipContent>
    </Tooltip>
  );
}

function SessionSectionImpl({ s }: { s: SessionState; v: number }) {
  const { collapsed, toggle } = useCollapse();
  const i = s.info;
  const m = s.meta;
  const nativeId = m.nativeId || i.nativeId;
  const toolsOpen = !collapsed.has('tools');
  const actions = (
    <>
      <IconAction label="Abrir arquivo de log bruto" onClick={() => void A.openLog(m.id)}><FileText /></IconAction>
      {m.provider === 'codex' && isWindows ? (
        <IconAction label="Configurar sandbox do Windows (Codex)" onClick={() => void A.sessionAction('setupSandbox')}><ShieldCheck /></IconAction>
      ) : null}
    </>
  );
  return (
    <Section id="session" title="Sessão" actions={actions}>
      <KV
        rows={[
          ['Provedor', m.provider === 'api' ? `Agente de API: ${m.agentName || '?'}${i.apiAgent ? ` (${API_KIND_META[i.apiAgent.kind]?.name || i.apiAgent.kind})` : ''}` : PROVIDER_META[m.provider]?.name, 'sans'],
          ['URL da API', i.apiAgent?.baseUrl || null],
          ['Modelo', i.model || m.resolvedModel || m.model],
          ['Esforço', i.reasoningEffort || m.effort],
          ['Permissões', i.permissionMode || m.permissionMode],
          ['Aprovação', str(i.approvalPolicy)],
          ['Sandbox', i.sandbox ? (typeof i.sandbox === 'string' ? i.sandbox : i.sandbox.type) : null],
          ['Pasta', m.cwd],
          ['ID nativo', nativeId ? (
            <span className="inline-flex items-start gap-1">
              <span>{nativeId}</span>
              <button className="mt-px shrink-0 rounded p-0.5 text-muted-foreground hover:bg-surface-3 hover:text-foreground" aria-label="Copiar ID nativo" title="Copiar" onClick={() => copy(nativeId, 'ID')}>
                <Copy className="size-3" />
              </button>
            </span>
          ) : null],
          ['CLI', i.version || i.userAgent],
          ['Conta', i.account ? [i.account.email, i.account.plan, i.account.workspace].filter(Boolean).join(' · ') : null, 'sans'],
          ['PID', i.pid],
          ['Sandbox Win', str(i.windowsSandbox)],
        ]}
      />
      {m.provider === 'claude' && <RemoteBlock s={s} />}
      {i.mcpServers?.length ? (
        <div className="mt-2.5">
          <SubLabel>Servidores MCP</SubLabel>
          <div className="flex flex-wrap gap-1">{i.mcpServers.map((sv) => <McpChip key={sv.name} sv={sv} />)}</div>
        </div>
      ) : null}
      {i.tools?.length ? (
        <div className="mt-2.5">
          <SubLabel onClick={() => toggle('tools')}>
            {toolsOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            Ferramentas disponíveis ({i.tools.length})
          </SubLabel>
          {toolsOpen && (
            <div className="flex flex-wrap gap-1">
              {i.tools.map((t) => <span key={t} className="rounded-full bg-surface-3 px-2 py-px font-mono text-[10.5px] text-text-2">{t}</span>)}
            </div>
          )}
        </div>
      ) : null}
    </Section>
  );
}
export const SessionSection = memo(SessionSectionImpl);

// ---- startup --------------------------------------------------------------------------
const PHASE_LABELS: Record<string, string> = {
  node_boot_ms: 'Runtime', skills_load_ms: 'Skills', tools_commands_load_ms: 'Ferramentas e comandos',
  mcp_config_load_ms: 'Config. MCP', hooks_init_ms: 'Hooks', grove_check_ms: 'Verificação de conta',
  headless_prologue_ms: 'Prólogo headless', initial_messages_load_ms: 'Histórico (resume)', input_ready_ms: 'Pronto p/ entrada',
  first_message_read_ms: 'Até a 1ª mensagem', mcp_prewait_ms: 'Espera por servidores MCP', qe_system_prompt_ms: 'System prompt',
  prompt_submit_hooks_ms: 'Hooks de prompt', permission_context_ms: 'Permissões',
  resume_deserialize_ms: 'Histórico (leitura)', resume_load_cpu_ms: 'Histórico (processamento)', mcp_connect_ms: 'Conexão MCP',
  mcp_client_module_load_ms: 'Módulo MCP', mcp_config_wait_ms: 'Espera config. MCP', settings_load_ms: 'Configurações',
  setup_ms: 'Preparação', pre_action_ms: 'Pré-inicialização', print_import_ms: 'Carga do modo headless',
  first_message_handle_ms: 'Processar 1ª mensagem', qe_plugin_skills_load_ms: 'Skills de plugins',
  model_catalog_decision_ms: 'Catálogo de modelos', headless_post_load_ms: 'Pós-carga headless', init_emit_ms: 'Envio do init',
};
// Absolute instants (not durations) that some CLI versions put among the phases.
const NOT_PHASES = /^(time_origin_ms|phase_start_ms|.*_at_ms|.*_origin_ms)$/;

function StartupSectionImpl({ s }: { s: SessionState; v: number }) {
  const st = s.startup!;
  const phases = Object.entries(st.phases || {})
    .filter(([k, v]) => v >= 100 && k !== 'input_ready_ms' && k !== 'first_message_read_ms' && !NOT_PHASES.test(k))
    .sort((a, b) => b[1] - a[1]).slice(0, 8);
  const top = phases[0]?.[1] || 1;
  return (
    <Section id="startup" title="Inicialização do CLI">
      <KV
        keyWidth={140}
        rows={[
          ['CLI pronto em', st.readyMs != null ? fmtMs(st.readyMs) : null],
          ['Espera MCP (1º turno)', st.mcpWaitMs != null ? fmtMs(st.mcpWaitMs) : null],
          ['Preparo do 1º turno', st.prepMs != null ? fmtMs(st.prepMs) : null],
          ['Ainda conectando', st.pendingAtStart?.length ? st.pendingAtStart.join(', ') : null],
        ]}
      />
      {phases.length > 0 && (
        <div className="mt-2">
          <SubLabel>Fases mais lentas</SubLabel>
          <div className="grid grid-cols-[minmax(0,1fr)_90px_auto] items-center gap-x-2 gap-y-[3px] text-xs">
            {phases.map(([k, v]) => (
              <div key={k} className="contents">
                <span className="truncate text-text-2" title={k}>{PHASE_LABELS[k] || k.replace(/_ms$/, '')}</span>
                <span className="h-[5px] overflow-hidden rounded-full bg-surface-3">
                  <span className={cn('block h-full rounded-full', k === 'mcp_prewait_ms' ? 'bg-warn' : 'bg-info')} style={{ width: `${(v / top) * 100}%` }} />
                </span>
                <span className="text-right font-mono text-[11.5px] text-text-2 tabular-nums">{fmtMs(v)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      <Note className="mt-2">
        O app limita a espera por servidores MCP antes do 1º turno (claudeMcpStartupWaitMs em settings.json, padrão 1,5 s); os lentos continuam conectando em segundo plano e suas ferramentas aparecem quando ficam prontos.
      </Note>
    </Section>
  );
}
export const StartupSection = memo(StartupSectionImpl);
