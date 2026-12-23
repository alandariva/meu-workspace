// Message components rendered by assistant-ui (ThreadPrimitive.Unstable_MessageById picks one by
// role). Each reads our own transcript item from ItemCtx for what assistant-ui does not model:
// origin labels, per-turn statistics, notices and agent-requested OpenUI surfaces.
import { useState, type ReactNode } from 'react';
import { ActionBarPrimitive, MessagePrimitive, useAuiState } from '@assistant-ui/react';
import {
  Ban, Bot, Brain, Check, Copy, Link2, UserRound, Hourglass, Info, ListOrdered, Puzzle, RadioTower, Timer, TimerOff, TriangleAlert, Wrench, X, Zap,
} from 'lucide-react';
import * as A from '@/store/actions';
import type { AgentRef, NoticeItem, TurnStats, UiItem, UserItem } from '@/store/types';
import { fmtClock, fmtMs, fmtTokens, fmtUsd, PROVIDER_META, truncate, sessionAgentLabel } from '@/lib/format';
import { cn } from '@/lib/utils';
import { splitUsage } from '@/lib/usage';
import { useChatSession, useItemCtx } from './context';
import { ASSISTANT_PARTS, USER_PARTS } from './parts';
import { UiSurface } from './AgentSurfaces';
import { AttachmentList } from './attachments';
import { GroupedParts, hasMinimalContent } from './ActivityView';
import { sessions, useApp, useMessageStyle, useTranscriptMode } from '@/store/app-store';
import { USER_MESSAGE_LOOK } from './user-message-look';
import { Markdown } from './markdown';
import { parseAgentMessage, type AgentMessageSection } from '@/lib/agent-message';
import { CONNECTION_MESSAGE_LABEL, CONNECTION_STATUS_LABEL, exchangeReference } from '@/lib/connection-message';

function CopyMessage() {
  const copied = useAuiState((s) => s.message.isCopied);
  return (
    <ActionBarPrimitive.Copy
      copiedDuration={1500}
      title="Copiar mensagem"
      className="inline-flex items-center rounded p-0.5 text-muted-foreground opacity-0 transition-opacity group-hover/msg:opacity-100 hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100"
    >
      {copied ? <Check className="size-3 text-ok" /> : <Copy className="size-3" />}
    </ActionBarPrimitive.Copy>
  );
}

const TONE = { ok: 'text-ok', err: 'text-err', warn: 'text-warn', info: 'text-info' } as const;
const AGENT_BODY_FOLD = 1600; // longer reports start folded

function AgentSection({ section, from, alone }: { section: AgentMessageSection; from?: AgentRef; alone: boolean }) {
  const long = section.body.length > AGENT_BODY_FOLD;
  const [open, setOpen] = useState(!long);
  const provider = section.provider || (alone ? from?.provider : null) || null;
  const meta = provider ? PROVIDER_META[provider] : null;
  const title = section.title || (alone ? from?.title : '') || '';
  return (
    <div className="px-3.5 py-2.5">
      <div className="mb-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
        {meta ? <span className="font-semibold" style={{ color: meta.color }}>{meta.short}</span> : null}
        {title ? <span className="min-w-0 truncate font-medium text-foreground" title={title}>{title}</span> : null}
        <span className={TONE[section.tone]}>{section.label}</span>
        {section.taskId ? <span className="font-mono text-[10px] text-muted-foreground" title="Id da tarefa, usado pelo agente">{section.taskId}</span> : null}
      </div>
      {section.body ? (
        <div className={cn('relative break-words', !open && 'max-h-40 overflow-hidden')}>
          <Markdown text={section.body} allowImages={false} />
          {!open ? <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-surface-2 to-transparent" /> : null}
        </div>
      ) : null}
      {long ? (
        <button type="button" className="mt-1 text-[11px] text-muted-foreground hover:text-foreground hover:underline" onClick={() => setOpen(!open)}>
          {open ? 'Recolher' : 'Mostrar tudo'}
        </button>
      ) : null}
    </div>
  );
}

/**
 * A message from another agent (a worker's report, or the coordinator talking to a worker). It is
 * a user message for the model, but not something the user wrote: drawn on the left, as a card of
 * its own, with the sending agent, the state and the body as Markdown.
 */
function AgentMessage({ item }: { item: UserItem }) {
  const sections = parseAgentMessage(item.text);
  const coordinator = sections[0].kind === 'coordinator' || sections[0].kind === 'task';
  const from = item.from;
  const open = from?.sessionId;
  return (
    <MessagePrimitive.Root className="group/msg mt-[18px] mb-1.5">
      <div className="mb-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Bot className="size-3.5 text-info" aria-hidden />
        <span className="font-semibold text-info">{coordinator ? 'Do agente coordenador' : sections.length > 1 ? 'Relatórios de agentes' : 'De um agente delegado'}</span>
        <span>· {fmtClock(item.ts)}</span>
        {open ? (
          <button type="button" className="hover:text-foreground hover:underline" title="Abrir a sessão deste agente" onClick={() => void A.selectSession(open)}>
            abrir a sessão
          </button>
        ) : null}
        <CopyMessage />
      </div>
      <div className="divide-y divide-border rounded-[10px] rounded-l-[3px] border border-border border-l-[3px] border-l-info bg-surface-2">
        {sections.map((section, i) => <AgentSection key={section.taskId || i} section={section} from={from} alone={sections.length === 1} />)}
      </div>
    </MessagePrimitive.Root>
  );
}

function ConnectedSessionMessage({ item }: { item: UserItem }) {
  const message = item.connection!;
  const from = item.from;
  const peer = useApp((s) => s.metas.find((m) => m.id === from?.sessionId));
  const title = peer?.title || from?.title || 'Sessão';
  const outgoing = message.direction === 'outgoing';
  const showStatus = outgoing || message.status === 'failed';
  return (
    <MessagePrimitive.Root className="group/msg my-3 min-w-0 rounded-md border border-border border-l-2 border-l-info bg-surface-2 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
        <Link2 className="size-3.5 shrink-0 text-info" aria-hidden />
        <span className="font-medium text-foreground">{CONNECTION_MESSAGE_LABEL[message.type]} {outgoing ? 'para' : 'de'} {title}</span>
        <span className="font-mono" title="Referência da troca">{exchangeReference(message)}</span>
        <span>{fmtClock(item.ts)}</span>
        {showStatus && <span role="status" className={cn(message.status === 'queued' && 'text-warn', message.status === 'failed' && 'text-err')}>{CONNECTION_STATUS_LABEL[message.status]}</span>}
        {peer && <button type="button" className="text-info hover:underline" onClick={() => void A.selectSession(peer.id)}>Abrir conversa</button>}
        <CopyMessage />
      </div>
      <div className="mt-2 min-w-0 break-words"><Markdown text={item.text} allowImages={false} /></div>
      {message.detail && <p className="mt-1 text-xs text-muted-foreground">{message.detail}</p>}
    </MessagePrimitive.Root>
  );
}

export function UserMessage() {
  const ctx = useItemCtx();
  const look = USER_MESSAGE_LOOK[useMessageStyle()];
  if (!ctx || ctx.item.type !== 'user') return null;
  const item = ctx.item as UserItem;
  if (item.origin === 'agent') return <AgentMessage item={item} />;
  if (item.connection) return <ConnectedSessionMessage item={item} />;
  const delivery = item.delivery && {
    sending: 'Enviando…',
    waiting: 'Aguardando o agente',
    delivered: 'Envio confirmado',
    'new-turn': 'Enviada em novo turno',
    unconfirmed: 'Envio sem confirmação',
  }[item.delivery];
  const who = item.origin === 'remote'
    ? <span className="inline-flex items-center gap-1">Você, via Remote Control <RadioTower className="size-3 text-ok" /></span>
    : item.origin === 'auto-resume' || item.origin === 'permission-change' ? 'Retomada automática' : item.origin ? 'Mensagem externa' : 'Você';
  return (
    <MessagePrimitive.Root className={cn('group/msg mt-[18px] mb-1.5', look.root)}>
      <div className={cn('mb-1 flex items-center gap-1.5 text-[11px] text-muted-foreground', look.header)}>
        {look.showIcon && <UserRound className="size-3 text-primary" aria-hidden />}
        <span className={look.who}>{who}</span><span>· {fmtClock(item.ts)}</span>
        {delivery ? (
          <span role="status" className={cn('inline-flex items-center gap-0.5', item.deliveredAt ? 'text-ok' : 'text-warn')}
            title={item.delivery === 'waiting' ? 'O agente ainda não recebeu a mensagem: ela entra no próximo passo ou em um novo turno.' : undefined}>
            <Zap className="size-3" aria-hidden /> {delivery}{item.deliveredAt ? ` às ${fmtClock(item.deliveredAt)}` : ''}
          </span>
        ) : item.via === 'steer' ? (
          <span className="inline-flex items-center gap-0.5 text-info">
            <Zap className="size-3" /> no turno em andamento
          </span>
        ) : item.via === 'queue' ? (
          <span className="inline-flex items-center gap-0.5" title="Estava na fila e foi enviada quando o turno anterior terminou">
            <ListOrdered className="size-3" /> da fila
          </span>
        ) : null}
        <CopyMessage />
      </div>
      {item.attachments?.length ? <AttachmentList items={item.attachments} large className={cn('mb-1.5', look.attachments)} /> : null}
      {item.text || !item.attachments?.length ? (
        <div className={cn('px-3.5 py-2.5 break-words whitespace-pre-wrap', look.body)}>
          <MessagePrimitive.Parts components={USER_PARTS} />
        </div>
      ) : null}
    </MessagePrimitive.Root>
  );
}

const NO_IDS: ReadonlySet<string> = new Set();

/** Tools of the active session waiting for an approval (re-renders only when that list changes). */
function useWaitingTools(): ReadonlySet<string> {
  const ids = useApp((st) => {
    const s = st.activeId ? sessions.get(st.activeId) : null;
    return s?.permissions.length ? s.permissions.map((p) => p.toolId || '').join(' ') : '';
  });
  return ids ? new Set(ids.split(' ')) : NO_IDS;
}

/** Whether a search result points into this item (shown even if the view mode would hide it). */
function useIsJumpTarget(id: string | undefined): boolean {
  return useApp((st) => !!id && st.jump?.itemId === id);
}

export function AssistantMessage() {
  const ctx = useItemCtx();
  const s = useChatSession();
  const saved = useTranscriptMode();
  // Minimal mode hides activity: the message a search result points to is drawn compact.
  const jumped = useIsJumpTarget(ctx?.item.id);
  const mode = jumped && saved === 'minimal' ? 'compact' : saved;
  const waiting = useWaitingTools();
  // Is this the message the running turn is writing to? (re-renders when that changes)
  const running = useApp((st) => {
    const cur = st.activeId ? sessions.get(st.activeId) : null;
    return !!cur?.turn && !!ctx && cur.current === ctx.item;
  });
  if (!ctx || ctx.item.type !== 'assistant') return null;
  const item = ctx.item;
  // Minimal mode: a message made only of internal activity is not drawn (the live strip below
  // the transcript shows that the agent is working).
  if (mode === 'minimal' && !hasMinimalContent(item) && !item.stats?.isError) return null;
  const pm = PROVIDER_META[s?.meta.provider || ''];
  const model = item.stats?.usage?.model || s?.info.model || s?.meta.model;
  return (
    <MessagePrimitive.Root className="group/msg mt-2">
      <div className="mt-2.5 mb-0.5 flex items-center gap-2 text-[11px] text-muted-foreground">
        <span className="size-2 rounded-full" style={{ background: pm?.color }} />
        <span>{s ? sessionAgentLabel(s.meta) : pm?.short}{model ? ` · ${model}` : ''} · {fmtClock(item.ts)}</span>
        <CopyMessage />
      </div>
      {mode === 'full'
        ? <MessagePrimitive.Parts components={ASSISTANT_PARTS} unstable_showEmptyOnNonTextEnd={false} />
        : <GroupedParts item={item} mode={mode} waiting={waiting} running={running} />}
      {item.stats ? <TurnStatsLine st={item.stats} provider={s?.meta.provider} minimal={mode === 'minimal'} /> : null}
    </MessagePrimitive.Root>
  );
}

/** Notices and agent UI surfaces travel as system messages. */
export function SystemMessage() {
  const ctx = useItemCtx();
  const mode = useTranscriptMode();
  const jumped = useIsJumpTarget(ctx?.item.id);
  if (!ctx) return null;
  // Minimal mode keeps warnings and errors; informational notices are internal activity.
  if (ctx.item.type === 'notice') return mode === 'minimal' && ctx.item.level === 'info' && !jumped ? null : <Notice item={ctx.item} />;
  if (ctx.item.type === 'ui') return <UiMessage item={ctx.item} sig={ctx.sig} />;
  return null;
}

export const MESSAGE_COMPONENTS = { UserMessage, AssistantMessage, SystemMessage };

function Notice({ item }: { item: NoticeItem }) {
  const Icon = item.level === 'error' || item.level === 'warn' ? TriangleAlert : Info;
  return (
    <div className={cn('my-2 flex items-baseline gap-2 text-xs', item.level === 'error' ? 'text-err' : item.level === 'warn' ? 'text-warn' : 'text-muted-foreground')}>
      <Icon className="size-3.5 shrink-0 translate-y-0.5" />
      <span className="min-w-0 break-words whitespace-pre-wrap">{item.text}</span>
      <span className="shrink-0 text-muted-foreground">{fmtClock(item.ts)}</span>
    </div>
  );
}

const UI_STATUS: Record<string, { icon: typeof Info; text: (it: UiItem) => string; cls?: string }> = {
  pending: { icon: Hourglass, text: () => 'O agente está aguardando sua resposta.', cls: 'text-warn' },
  submitted: { icon: Check, text: (it) => `Respondido${it.answer ? ': ' + truncate(it.answer, 300) : ''}`, cls: 'text-ok' },
  dismissed: { icon: X, text: () => 'Dispensado — o agente foi avisado.' },
  timeout: { icon: TimerOff, text: () => 'Tempo esgotado — o agente seguiu sem resposta.' },
  cancelled: { icon: Ban, text: () => 'O pedido foi cancelado pelo agente.' },
  expired: { icon: Ban, text: () => 'Pedido de uma execução anterior (não pode mais ser respondido).' },
  error: { icon: TriangleAlert, text: (it) => `${it.answer || 'Interface inválida'} — o agente pode corrigir e tentar de novo.`, cls: 'text-err' },
};

function UiMessage({ item }: { item: UiItem; sig: number }) {
  if (!Array.isArray(item.questions)) {
    return <div className="my-3 text-xs text-muted-foreground">{item.title || 'Interface'} de uma versão anterior.</div>;
  }
  const st = UI_STATUS[item.status] || { icon: Info, text: () => item.status };
  const Icon = st.icon;
  return (
    <div className="my-3">
      <div className="mb-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Puzzle className="size-3" />
        <span>Pergunta do agente{item.title ? ` · ${item.title}` : ''} · {fmtClock(item.ts)}</span>
      </div>
      <div className="rounded-[10px] border border-note-line bg-note px-3.5 py-3">
        <UiSurface item={item} status={item.status} />
        <div className={cn('mt-2.5 flex items-center gap-2 text-xs text-muted-foreground', st.cls)}>
          <Icon className="size-3.5 shrink-0" />
          <span>{st.text(item)}</span>
          {item.status === 'pending' && (
            <button
              type="button"
              className="rounded-md px-2 py-0.5 text-xs text-text-2 hover:bg-surface-hover hover:text-foreground"
              onClick={() => { void A.onUiAction(item, null); }}
            >
              Dispensar
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function TurnStatsLine({ st, provider, minimal }: { st: TurnStats; provider?: string; minimal?: boolean }) {
  if (minimal) {
    // Only what went wrong: the turn's error and denied actions.
    if (!st.isError && !st.denials) return null;
    return (
      <div className="mt-1.5 mb-1 flex flex-wrap gap-x-3 text-[11.5px] text-err">
        {st.denials ? <span>{st.denials} negação(ões)</span> : null}
        {st.isError ? <span>Turno com erro{st.error ? `: ${truncate(st.error, 200)}` : ''}</span> : null}
      </div>
    );
  }
  const u = st.usage || {};
  const k = splitUsage(provider, u);
  const out: ReactNode[] = [];
  const add = (key: string, label: ReactNode, value: string | null | undefined, title?: string) => {
    if (value != null && value !== '—') out.push(<span key={key} title={title} className="inline-flex items-center gap-1">{label} <b className="font-semibold text-text-2">{value}</b></span>);
  };
  add('dur', <Timer className="size-3" />, fmtMs(st.durationMs), 'Duração do turno');
  if (st.wallMs && st.durationMs && st.wallMs - st.durationMs > 1000) add('wall', 'total c/ preparo', fmtMs(st.wallMs));
  if (st.prepMs != null && st.prepMs > 300) add('prep', 'preparo do turno', fmtMs(st.prepMs));
  if (st.apiMs) add('api', 'API', fmtMs(st.apiMs));
  if (st.ttftMs) add('ttft', '1º token', fmtMs(st.ttftMs));
  if (st.thinkingMs) add('think', <Brain className="size-3" />, fmtMs(st.thinkingMs), 'Tempo pensando');
  if (u.input != null) add('in', '↑ entrada', fmtTokens(k.inputTotal), `Tudo o que o modelo leu: ${fmtTokens(k.input)} novos + cache`);
  if (k.cacheRead) add('cr', 'cache lido', fmtTokens(k.cacheRead));
  if (k.cacheWrite) add('cw', 'cache gravado', fmtTokens(k.cacheWrite));
  if (u.output != null) add('out', '↓ saída', fmtTokens(k.outputTotal), k.reasoning ? 'Inclui o raciocínio' : undefined);
  if (k.reasoning) add('rs', 'raciocínio', fmtTokens(k.reasoning));
  if (st.tools) add('tools', <Wrench className="size-3" />, String(st.tools), 'Ferramentas usadas');
  if (st.numTurns) add('calls', 'chamadas', String(st.numTurns));
  if (st.costUsd != null) add('cost', 'custo API equiv.', fmtUsd(st.costUsd));
  if (st.stopReason) add('stop', 'fim', String(st.stopReason));
  if (st.denials) out.push(<span key="den" className="text-err">{st.denials} negação(ões)</span>);
  if (st.isError) out.push(<span key="err" className="text-err">erro: {truncate(st.error || '', 200)}</span>);
  if (!out.length) return null;
  return (
    <div className="mt-2 mb-1 flex flex-wrap gap-x-3 gap-y-1 border-t border-dashed border-border pt-1.5 text-[11.5px] text-muted-foreground">
      {out}
    </div>
  );
}
