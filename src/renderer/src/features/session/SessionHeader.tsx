// Header of the active session: provider, title (double-click to rename), model · folder, and a
// short row of controls: background tasks and Remote Control (only while active), the MCP pill,
// the activity view menu and the "⋯" menu with the session actions (refresh, Remote Control,
// knowledge base capture, continue after the usage limit resets, raw events, stop CLI).
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AlignLeft, ArrowRightLeft, BookmarkPlus, Ellipsis, Link2, ListCollapse, ListTree, Pencil, Power, RadioTower, RefreshCw, ScrollText, type LucideIcon } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { IconButton } from '@/features/sidebar/IconButton';
import { cn } from '@/lib/utils';
import { sessionAgentLabel, NO_MCP } from '@/lib/format';
import { setApp, useApp, useTranscriptMode } from '@/store/app-store';
import { TRANSCRIPT_MODES, isTranscriptMode, type TranscriptMode } from '@/lib/activity';
import * as A from '@/store/actions';
import type { SessionState } from '@/store/types';
import { useThrottledActiveSession } from './use-throttled-session';
import { mcpSummary, mcpTone, toggleMcp } from './mcp';
import { McpStateDot } from './StateDot';
import { Spinner } from '@/features/chat/pills';
import { CAPTURE_PROMPT } from '@/features/knowledge/kb-store';
import { SessionDelegationDialog } from '@/features/delegation/SessionDelegationDialog';
import { shortcutLabel } from '@/features/shortcuts/keymap';
import { PlanningNotesButton } from '@/features/planning/PlanningNotes';
import { canConnect, ConnectSessionDialog } from './SessionConnections';

const PROVIDER_BG: Record<string, string> = { claude: 'bg-claude', codex: 'bg-codex', gemini: 'bg-gemini', manual: 'bg-manual' };

function Tip({ tip, children }: { tip: ReactNode; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-[420px] break-all">{tip}</TooltipContent>
    </Tooltip>
  );
}

const ICON_BUTTON = 'size-7 rounded-md text-text-2';
const MENU_ITEM = 'gap-2 text-[12.5px] [&_svg]:size-3.5';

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

/** MCP servers in one number: connected, or connected/active when some are not ready. */
function McpPill({ s, open }: { s: SessionState; open: boolean }) {
  const list = s.info.mcpServers || [];
  if (!list.length && NO_MCP.has(s.meta.provider)) return null;
  const sum = mcpSummary(list);
  const tone = mcpTone(sum);
  const active = sum.connected + sum.pending + sum.auth + sum.failed;
  const parts = [
    sum.connected && `${sum.connected} ${sum.connected === 1 ? 'conectado' : 'conectados'}`,
    sum.pending && `${sum.pending} conectando`,
    sum.auth && `${sum.auth} ${sum.auth === 1 ? 'precisa' : 'precisam'} de login`,
    sum.failed && `${sum.failed} com falha`,
  ].filter(Boolean);
  const tip = (
    <div className="break-normal">
      <div className="font-medium">Servidores MCP desta sessão</div>
      <div>{sum.total ? parts.join(' · ') || 'nenhum ativo' : 'verificando…'}</div>
      <div className="text-muted-foreground">Clique para detalhes</div>
    </div>
  );
  return (
    <Tip tip={tip}>
      <Button
        variant="ghost"
        size="xs"
        aria-label="Servidores MCP"
        id="session-mcp-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => toggleMcp()}
        className={cn(
          'h-7 shrink-0 gap-1.5 px-2 text-xs text-text-2 hover:text-foreground',
          open && 'bg-surface-3 text-foreground',
        )}
      >
        <McpStateDot tone={tone} />
        MCP
        {sum.total ? (
          <span className={cn('tabular-nums', tone === 'err' ? 'text-err' : tone === 'warn' ? 'text-warn' : tone === 'pending' ? 'text-info' : 'text-muted-foreground')}>
            {active === sum.connected ? sum.connected : `${sum.connected}/${active}`}
          </span>
        ) : <span className="text-muted-foreground">…</span>}
      </Button>
    </Tip>
  );
}

const MODE_ICON: Record<TranscriptMode, LucideIcon> = { full: ListTree, compact: ListCollapse, minimal: AlignLeft };

/** How the conversation shows the agent's activity: Completo / Compacto / Minimalista (saved). */
function ViewModeMenu() {
  const mode = useTranscriptMode();
  const Icon = MODE_ICON[mode];
  const current = TRANSCRIPT_MODES.find((m) => m.id === mode);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton tip={`Visualização das atividades: ${current?.label || mode}`} className={ICON_BUTTON}>
          <Icon />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[310px]">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Visualização das atividades</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={mode} onValueChange={(v) => { if (isTranscriptMode(v)) A.setTranscriptMode(v); }}>
          {TRANSCRIPT_MODES.map((m) => {
            const OptionIcon = MODE_ICON[m.id];
            return (
              <DropdownMenuRadioItem key={m.id} value={m.id} className="items-start gap-2 text-[12.5px]">
                <OptionIcon className="mt-0.5 size-3.5 text-muted-foreground" />
                <span className="flex min-w-0 flex-col">
                  <span>{m.label}</span>
                  <span className="text-[11.5px] leading-snug text-muted-foreground">{m.hint}</span>
                </span>
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Shown while the agent has commands/agents running in the background. */
function BgPill({ s }: { s: SessionState }) {
  const running = s.bgTasks.filter((t) => t.status === 'running');
  if (!running.length) return null;
  const tip = (
    <div className="break-normal">
      <div className="font-medium">Em background (clique para detalhes)</div>
      {running.map((t) => <div key={t.id}>• {t.description}</div>)}
    </div>
  );
  return (
    <Tip tip={tip}>
      <Button variant="ghost" size="xs" onClick={() => A.showBgTasks()} className="h-7 shrink-0 gap-1.5 px-2 text-xs text-info hover:text-info">
        <Spinner className="size-3" />
        {running.length} em background
      </Button>
    </Tip>
  );
}

/** Asks the session itself to write what was worth keeping to the knowledge base. */
function captureToKb(s: SessionState) {
  if (s.turn) { toast.message('Espere o turno atual terminar.'); return; }
  const servers = s.info.mcpServers || [];
  if (servers.length && !servers.some((x: { name: string }) => x.name === 'kb')) {
    toast.error('Esta sessão começou sem a base de conhecimento. Use "Parar CLI" e envie de novo para ela carregar as ferramentas kb.', { duration: 8000 });
    return;
  }
  void A.send(CAPTURE_PROMPT);
}

/** The "⋯" menu: everything that is an action on the session rather than a state to watch. */
function SessionMenu({ s }: { s: SessionState }) {
  const m = s.meta;
  const remoteOn = !!s.remote?.enabled;
  const [editDelegation, setEditDelegation] = useState(false);
  const [connectSession, setConnectSession] = useState(false);
  return (
    <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton tip="Ações da sessão" className={ICON_BUTTON}>
          <Ellipsis />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[250px]">
        <DropdownMenuItem className={MENU_ITEM} onSelect={() => void A.refreshSession(m.id)}>
          <RefreshCw /> Atualizar contexto e limites
        </DropdownMenuItem>
        <DropdownMenuItem className={MENU_ITEM} onSelect={() => A.continueInAnotherAgent(m.id)}>
          <ArrowRightLeft /> Continuar em outro agente
        </DropdownMenuItem>
        {m.provider !== 'gemini' && m.provider !== 'manual' && !m.delegation && (
          <DropdownMenuItem className={MENU_ITEM} onSelect={() => setEditDelegation(true)}>
            <ListTree /> Delegação da sessão
          </DropdownMenuItem>
        )}
        {canConnect(m) && (
          <DropdownMenuItem className={MENU_ITEM} onSelect={() => setConnectSession(true)}>
            <Link2 /> Conectar sessão…
          </DropdownMenuItem>
        )}
        {m.provider === 'claude' && (
          <DropdownMenuItem
            className={MENU_ITEM}
            title="Disponibiliza esta sessão no Remote Control (claude.ai / app)"
            onSelect={() => void A.toggleRemote(m.id)}
          >
            <RadioTower className={remoteOn ? 'text-ok' : undefined} /> {remoteOn ? 'Desligar Remote Control' : 'Ligar Remote Control'}
          </DropdownMenuItem>
        )}
        {(m.provider === 'claude' || m.provider === 'codex') && (
          <DropdownMenuItem
            className={MENU_ITEM}
            title="Pede a esta sessão que grave na base de conhecimento o que valeu (decisões, armadilhas, procedimentos, pessoas, tarefas). Usa o contexto já em cache: custa pouco."
            onSelect={() => captureToKb(s)}
          >
            <BookmarkPlus /> Registrar na base de conhecimento
          </DropdownMenuItem>
        )}
        {(m.provider === 'claude' || m.provider === 'codex') && (
          <DropdownMenuCheckboxItem
            className={MENU_ITEM}
            checked={s.autoResume}
            title="Quando um turno parar porque o limite de uso da assinatura acabou, a sessão continua sozinha assim que o limite reiniciar (vale só para esta sessão)."
            onCheckedChange={(v) => v ? setApp({ autoResumeDialog: m.id }) : A.setAutoResume(m.id, false)}
          >
            Continuar quando o limite reiniciar
          </DropdownMenuCheckboxItem>
        )}
        {s.autoResume && (
          <DropdownMenuItem className={MENU_ITEM} onSelect={() => setApp({ autoResumeDialog: m.id })}>
            <Pencil /> Editar mensagem de retomada
          </DropdownMenuItem>
        )}
        <DropdownMenuItem className={MENU_ITEM} onSelect={() => A.toggleDrawer('raw')}>
          <ScrollText /> Eventos brutos
          <DropdownMenuShortcut className="tracking-normal">{shortcutLabel('drawer.toggle')}</DropdownMenuShortcut>
        </DropdownMenuItem>
        {m.provider !== 'manual' && <DropdownMenuSeparator />}
        {m.provider !== 'manual' && <DropdownMenuItem
          className={MENU_ITEM}
          title={m.provider === 'api' ? 'Encerra o agente desta sessão (interrompe o turno em andamento)' : 'Encerra o processo do CLI desta sessão'}
          onSelect={() => void A.stopSession(m.id)}
        >
          <Power /> {m.provider === 'api' ? 'Parar agente' : 'Parar CLI'}
        </DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
    {editDelegation && <SessionDelegationDialog key={m.id} meta={m} close={() => setEditDelegation(false)} />}
    {connectSession && <ConnectSessionDialog meta={m} close={() => setConnectSession(false)} />}
    </>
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
    <div className="shrink-0 border-b border-border bg-background">
      <div className="flex min-h-11 items-center gap-2.5 px-4 py-1.5">
        <span className={cn('shrink-0 rounded px-2 py-px text-[11px] font-semibold text-white', PROVIDER_BG[m.provider] || 'bg-surface-3')}>
          {[m.delegation?.targetName, sessionAgentLabel(m)].filter(Boolean).join(' · ')}
        </span>
        <SessionTitle s={s} />
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={m.cwd}>
          {m.provider === 'manual' ? 'você responde' : model} · {m.noProject ? 'Sem projeto' : m.cwd}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <BgPill s={s} />
          {remoteOn && (
            <IconButton
              tip={`Remote Control ligado: ${s.remote?.url || '(aguardando link)'}\nClique para desligar`}
              aria-pressed
              onClick={() => void A.toggleRemote(m.id)}
              className={cn(ICON_BUTTON, 'text-ok hover:text-ok')}
            >
              <RadioTower />
            </IconButton>
          )}
          <McpPill s={s} open={mcpOpen} />
          <ViewModeMenu />
          <PlanningNotesButton target={{ kind: 'session', id: m.id }} count={m.planningNotes?.length || 0} compact />
          <SessionMenu key={m.id} s={s} />
        </div>
      </div>
    </div>
  );
}
