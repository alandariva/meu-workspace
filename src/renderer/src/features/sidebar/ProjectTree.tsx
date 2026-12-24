// Sidebar tree: one visually separate group per project (header row + its sessions hanging from a
// thin guide line), then the sessions outside any project as their own group at the bottom.
// Each group shows the sessions of the last 24 h (at least the 3 most recent, plus the open one and
// any at work); the rest sits behind a "+" row. Archived sessions are left out (project page).
// Sessions that need the user or have unread news stand out (row, mark, counters on the header),
// and while the mouse is over the tree (or its menu is open) nothing reorders under the pointer.
// Projects and sessions with subagents start collapsed (toggle remembered by hand); a closed
// header then carries a badge with how many subagents are running. One context menu serves all.
import { memo, useCallback, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Archive, ArchiveRestore, Bot, ChevronRight, ChevronsDownUp, ChevronsUpDown, Folder, FolderOpen, FolderPen, FileText, ExternalLink, FolderPlus, Inbox, Link2, Minus, Pin, PinOff, Pencil, Plus, Power, Trash2, MessageSquare, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { BUSY_STATES, FILE_MANAGER, PROVIDER_META, STATE_LABEL, fmtRelative, sessionAgentLabel } from '@/lib/format';
import { delegatedChildCounts, groupSessions, homeOf, recentSplit, relativeTo, resolveProjectOpen, resolveSessionOpen, sessionSubagentCounts, sessionsTreeRows, subagentCountsByProject, type SubagentCounts, projectOf } from '@/lib/projects.js';
import { projectActivity, sortProjects } from '@/lib/project-sort.js';
import { api } from '@/store/api';
import { getApp, sessions, setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { Project, SessionMeta } from '@/store/types';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { PROV_BG, StateDot, useNow } from '@/features/project/shared';
import { ATTN_LOOK, AttentionIcon, AttentionPills, countsOf, useAttention, useHoverHold, type Attention } from '@/features/session/attention';
import { PlanningNotesBadge } from '@/features/planning/PlanningNotes';
import { canConnect, connectSessions, connectionTarget } from '@/features/session/SessionConnections';

type Target = { kind: 'project'; project: Project } | { kind: 'session'; meta: SessionMeta };

const liveRecency = (m: SessionMeta) => Math.max(m.updatedAt || 0, sessions.get(m.id)?.lastEventAt || 0);

/** Stable signature of the per-project/session subagent counts: the tree recomputes only when they change. */
function subagentSignature(projects: Project[], metas: SessionMeta[]) {
  const perSession = [...sessionSubagentCounts(metas, sessions).entries()];
  const kids = [...delegatedChildCounts(metas).entries()];
  return [...subagentCountsByProject(projects, metas, sessions).entries()]
    .map(([id, c]) => 'P' + id + ':' + c.running + '/' + c.total)
    .concat(kids.map(([id, c]) => 'D' + id + ':' + c.running + '/' + c.total))
    .concat(perSession.map(([id, c]) => 'S' + id + ':' + c.running + '/' + c.total))
    .join('|');
}

/** Sort keys taken when the tree went on hold: rows keep their places until it is released. */
interface Held { now: number; rec: Map<string, number>; act: Map<string, number>; keep: Set<string> }

/** 'waiting' | a busy state | null (idle sessions show no dot in the tree). */
function liveDot(id: string): string | null {
  const st = sessions.get(id);
  if (!st) return null;
  if (st.permissions?.length) return 'waiting';
  if (!st.turn) return null;
  const s = st.status?.state;
  return s && BUSY_STATES.has(s) ? s : 'running';
}

/** 'waiting' wins over 'running'; null when every session of the group is idle. */
function groupBusy(list: SessionMeta[]): 'waiting' | 'running' | null {
  let busy: 'waiting' | 'running' | null = null;
  for (const m of list) {
    const st = sessions.get(m.id);
    if (st?.permissions?.length) return 'waiting';
    if (st?.turn) busy = 'running';
  }
  return busy;
}

const onKeyActivate = (fn: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); }
};

// "Sem projeto" group open/closed: a tiny external store (persisted locally) so the
// "expand/collapse all" button in the Projetos header can drive it too.
const ORPHANS_KEY = 'mw-orphans-open';
let orphansOpen = (() => { try { return localStorage.getItem(ORPHANS_KEY) !== '0'; } catch { return true; } })();
const orphanListeners = new Set<() => void>();
export function setOrphansOpen(open: boolean) {
  if (open === orphansOpen) return;
  orphansOpen = open;
  try { localStorage.setItem(ORPHANS_KEY, open ? '1' : '0'); } catch { /* private mode */ }
  for (const fn of orphanListeners) fn();
}
export function useOrphansOpen() {
  return useSyncExternalStore((fn) => { orphanListeners.add(fn); return () => { orphanListeners.delete(fn); }; }, () => orphansOpen);
}

// ------------------------------------------------------------------ rows

const rowBase = 'cursor-pointer rounded-md outline-none focus-visible:ring-1 focus-visible:ring-ring';
const SESSION_DRAG_TYPE = 'application/x-meu-workspace-session';

interface SessionRowProps {
  id: string; provider: string; agentName?: string; title: string; cwd: string; sub: string; branch?: string; time: string;
  dot: string | null; state: string; active: boolean; archived: boolean; attn: Attention | null; notes: number;
  /** worker: started by another agent (meta.delegation); nested: shown right under that agent */
  worker: boolean; nested: boolean;
  /** collapsible: has subagents to show/hide under it; open: they are on screen now */
  collapsible: boolean; open?: boolean; subs: { running: number; total: number }; onToggle?: () => void;
  onMenu: (id: string) => void;
  canDrag: boolean; targetState: ReturnType<typeof connectionTarget>; dragging: boolean; hovered: boolean;
  onDragSession: (id: string | null) => void;
  onDragTarget: (id: string, over: boolean) => void;
  onConnectDrop: (from: string, to: string) => void;
}

const SessionRow = memo(function SessionRow({ id, provider, agentName, title, cwd, sub, branch, time, dot, state, active, archived, attn, notes, worker, nested, collapsible, open, subs, onToggle, onMenu, canDrag, targetState, dragging, hovered, onDragSession, onDragTarget, onConnectDrop }: SessionRowProps) {
  const dropTarget = hovered && targetState;
  const linked = dropTarget === 'linked';
  const go = () => A.selectSession(id);
  const onRowKey = (e: KeyboardEvent) => {
    if (collapsible && e.key === 'ArrowRight' && !open) { e.preventDefault(); onToggle?.(); return; }
    if (collapsible && e.key === 'ArrowLeft' && open) { e.preventDefault(); onToggle?.(); return; }
    onKeyActivate(go)(e);
  };
  const subsLine = collapsible && subs.total ? '\n' + (subs.running ? subs.running + (subs.running === 1 ? ' subagente rodando' : ' subagentes rodando') : 'Nenhum subagente rodando') + ' (' + subs.total + (subs.total === 1 ? ' registrado' : ' registrados') + (open ? '; visíveis abaixo' : '; clique na seta ou no selo para expandir') + ')' : '';
  const prov = sessionAgentLabel({ provider, agentName }) || '?';
  const look = attn ? ATTN_LOOK[attn.kind] : null;
  return (
    <div
      role="button"
      tabIndex={0}
      data-tree-row=""
      aria-current={active ? 'true' : undefined}
      title={`${title}${subsLine}\n${prov} · ${cwd}${branch ? `\nworktree ⎇ ${branch}` : ''}${worker ? '\nDelegada por outro agente' : ''}\n${attn ? `${look!.label}: ${attn.text}` : STATE_LABEL[state] || state}${archived ? '\nArquivada (fica na página do projeto)' : ''}${canDrag ? '\nArraste sobre outra sessão para conectar' : ''}`}
      aria-expanded={collapsible ? !!open : undefined}
      draggable={canDrag}
      onDragStart={(e) => {
        if (!canDrag || (e.target instanceof Element && e.target.closest('button'))) { e.preventDefault(); return; }
        e.dataTransfer.effectAllowed = 'link';
        e.dataTransfer.setData(SESSION_DRAG_TYPE, id);
        onDragSession(id);
      }}
      onDragEnd={() => onDragSession(null)}
      onDragOver={(e) => {
        if (!targetState || !e.dataTransfer.types.includes(SESSION_DRAG_TYPE)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = targetState === 'available' ? 'link' : 'none';
        onDragTarget(id, true);
      }}
      onDragLeave={(e) => {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) onDragTarget(id, false);
      }}
      onDrop={(e) => {
        const from = e.dataTransfer.getData(SESSION_DRAG_TYPE);
        if (targetState !== 'available' || !from) return;
        e.preventDefault();
        e.stopPropagation();
        onDragSession(null);
        onConnectDrop(from, id);
      }}
      onClick={go}
      onKeyDown={onRowKey}
      onContextMenu={() => onMenu(id)}
      className={cn(rowBase, 'relative flex items-center gap-2 py-[3px] pr-1.5 pl-2', nested && 'ml-3', look ? look.row : 'hover:bg-surface-2', active && 'bg-surface-3 hover:bg-surface-3', dragging && 'opacity-60', dropTarget && 'ring-1 ring-inset', dropTarget === 'available' && 'bg-info/15 ring-info hover:bg-info/15', linked && 'bg-ok/10 ring-ok hover:bg-ok/10')}
    >
      {/* the active session (or one that wants the user) lights up its piece of the guide line */}
      {(active || look) && <span aria-hidden className={cn('absolute top-1 bottom-1 -left-[7px] w-[2px] rounded-full', look ? look.bar : 'bg-info')} />}
      <div className="min-w-0 flex-1">
        <div className={cn('flex min-w-0 items-center gap-1 text-[12.5px] leading-[1.4]', attn ? 'font-semibold text-foreground' : active ? 'text-foreground' : 'text-text-2')}>
          {collapsible ? (
            <button type="button" tabIndex={-1} aria-label={open ? 'Recolher subagentes' : 'Expandir subagentes'} onClick={(e) => { e.stopPropagation(); onToggle?.(); }} className="-ml-1 flex size-4 shrink-0 items-center justify-center rounded text-text-2 hover:bg-surface-hover hover:text-foreground">
              <ChevronRight className={cn('size-3.5 transition-transform duration-150', open && 'rotate-90')} />
            </button>
          ) : <span aria-hidden className="w-4 shrink-0" />}
          {worker && <Bot className="size-3 shrink-0 text-muted-foreground" aria-label="Agente delegado" />}
          <span className="min-w-0 truncate">{title}</span>
          {!open && subs.running > 0 && (
            <button type="button" tabIndex={-1} className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-info/20 px-1.5 text-[10.5px] leading-[16px] font-semibold text-info tabular-nums hover:bg-info/30" title={`${subsLine.trim()} — clique para expandir`} aria-label={`Expandir: ${subs.running} ${subs.running === 1 ? 'subagente rodando' : 'subagentes rodando'}`} onClick={(e) => { e.stopPropagation(); onToggle?.(); }}>
              <Bot className="size-3" />{subs.running} rodando
            </button>
          )}
        </div>
        <div className="flex min-w-0 items-center gap-1 text-[10.5px] leading-[1.35] text-faint">
          <span className={cn('size-1.5 shrink-0 rounded-full', PROV_BG[provider] || 'bg-faint')} />
          <span className="shrink-0">{prov}</span>
          {attn
            ? <span className={cn('min-w-0 shrink-0 truncate font-medium', look!.text)}>· {attn.text}</span>
            : time && <span className="shrink-0">· {time}</span>}
          {sub && <span className="min-w-0 truncate">· ↳ {sub}</span>}
          {branch && <span className="min-w-0 truncate text-info/80">· ⎇ {branch}</span>}
          {archived && <span className="shrink-0">· arquivada</span>}
        </div>
      </div>
      <PlanningNotesBadge count={notes} />
      {attn ? <AttentionIcon kind={attn.kind} /> : dot && <StateDot state={dot} title={STATE_LABEL[dot] || dot} />}
      {dropTarget && <span className={cn('pointer-events-none inline-flex shrink-0 items-center gap-1 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] font-medium', linked ? 'text-ok' : 'text-info')}><Link2 className="size-3" aria-hidden />{linked ? 'Já conectadas' : 'Conectar'}</span>}
    </div>
  );
});

/** Shared shape of a group header (project or "Sem projeto"). */
function GroupHeader({
  open, onToggle, onActivate, onMenu, icon, label, after, count, busy, needs = 0, unread = 0, title, active, current, actions, muted,
}: {
  open: boolean; onToggle: () => void; onActivate: () => void; onMenu?: () => void;
  icon: ReactNode; label: ReactNode; after?: ReactNode; count: number; busy: 'waiting' | 'running' | null;
  needs?: number; unread?: number;
  title: string; active?: boolean; current?: boolean; actions?: ReactNode; muted?: boolean;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      data-tree-row=""
      data-tree-head=""
      aria-expanded={open}
      title={title}
      onClick={onActivate}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight' && !open) { e.preventDefault(); onToggle(); }
        else if (e.key === 'ArrowLeft' && open) { e.preventDefault(); onToggle(); }
        else onKeyActivate(onActivate)(e);
      }}
      onContextMenu={onMenu}
      className={cn(
        rowBase,
        'group/head flex h-7 items-center gap-1.5 pr-1 pl-1 text-[13px] hover:bg-surface-2',
        muted ? 'text-muted-foreground hover:text-text-2' : 'text-text-2 hover:text-foreground',
        current && 'text-foreground',
        active && 'bg-surface-3 hover:bg-surface-3',
      )}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={open ? 'Recolher projeto' : 'Expandir projeto'}
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
        className="flex size-5 shrink-0 items-center justify-center rounded text-text-2 hover:bg-surface-hover hover:text-foreground"
      >
        <ChevronRight className={cn('size-4 transition-transform duration-150', open && 'rotate-90')} />
      </button>
      {icon}
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className={cn('min-w-0 truncate', muted ? 'font-medium' : 'font-semibold')}>{label}</span>
        {after}
      </span>
      <AttentionPills needs={needs} unread={unread} />
      {/* the yellow counter already says someone waits */}
      {busy && !(busy === 'waiting' && needs) && <StateDot state={busy} title={busy === 'waiting' ? 'Sessão aguardando você' : 'Sessão trabalhando'} />}
      <span className={cn('min-w-4 shrink-0 text-center text-[11px] text-faint tabular-nums', actions && 'group-focus-within/head:hidden group-hover/head:hidden')}>{count}</span>
      {actions && <span className="hidden shrink-0 items-center group-focus-within/head:flex group-hover/head:flex">{actions}</span>}
    </div>
  );
}

/** The "+" of a group: its older sessions, and back to only the recent ones. */
function MoreRow({ open, count, onClick, noun }: { open: boolean; count: number; onClick: () => void; noun?: string }) {
  return (
    <div
      role="button"
      tabIndex={0}
      data-tree-row=""
      aria-expanded={open}
      title={open ? 'Mostrar só as recentes' : 'Mostrar também as mais antigas'}
      onClick={onClick}
      onKeyDown={onKeyActivate(onClick)}
      className={cn(rowBase, 'flex items-center gap-1.5 py-[3px] pl-2 text-[11.5px] text-faint hover:bg-surface-2 hover:text-text-2')}
    >
      {open ? <Minus className="size-3 shrink-0" /> : <Plus className="size-3 shrink-0" />}
      {open ? 'mostrar só as recentes' : count + ' ' + (noun || (count === 1 ? 'sessão mais antiga' : 'sessões mais antigas'))}
    </div>
  );
}

interface ProjectHeadProps {
  project: Project; open: boolean; count: number; archived: number; busy: 'waiting' | 'running' | null;
  needs: number; unread: number; lastAt: number; active: boolean; current: boolean; subs: SubagentCounts;
  onMenu: (id: string) => void;
}

const ProjectHead = memo(function ProjectHead({ project: p, open, count, archived, busy, needs, unread, lastAt, active, current, subs, onMenu }: ProjectHeadProps) {
  const Icon = open ? FolderOpen : Folder;
  const n = `${count} ${count === 1 ? 'sessão' : 'sessões'}${archived ? ` (+${archived} ${archived === 1 ? 'arquivada' : 'arquivadas'})` : ''}`;
  const subsLine = subs.total ? `\n${subs.running ? `${subs.running} ${subs.running === 1 ? 'subagente rodando' : 'subagentes rodando'}` : 'Nenhum subagente rodando'} (${subs.total} ${subs.total === 1 ? 'registrado' : 'registrados'})` : '';
  return (
    <GroupHeader
      open={open}
      onToggle={() => A.toggleProject(p.id)}
      onActivate={() => A.selectProject(p.id)}
      onMenu={() => onMenu(p.id)}
      icon={<Icon className={cn('size-4 shrink-0', current ? 'text-warn' : 'text-warn/70')} />}
      label={p.name}
      after={<>
        <PlanningNotesBadge count={p.planningNotes?.length || 0} />
        {p.pinned && <Pin aria-label="Fixado" className="size-3 shrink-0 rotate-45 text-info/80" />}
        {!open && subs.running > 0 && (
          <button type="button" tabIndex={-1} className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-info/20 px-1.5 text-[10.5px] leading-[16px] font-semibold text-info tabular-nums hover:bg-info/30" title={`${subsLine.trim()} — clique para expandir`} aria-label={`Expandir: ${subs.running} ${subs.running === 1 ? 'subagente rodando' : 'subagentes rodando'}`} onClick={(e) => { e.stopPropagation(); A.toggleProject(p.id); }}>
            <Bot className="size-3" />{subs.running} rodando
          </button>
        )}
      </>}
      count={count}
      busy={busy}
      needs={needs}
      unread={unread}
      title={`${p.name}${p.pinned ? ' (fixado)' : ''} · ${n}${subsLine}\n${open ? 'Clique no nome para abrir a página do projeto; seta para recolher' : 'Clique no nome para abrir a página do projeto; seta/selo para expandir'} (←/→ também alterna)\n${p.path}${lastAt ? `\nÚltima atividade: ${new Date(lastAt).toLocaleString('pt-BR')} (${fmtRelative(lastAt)})` : ''}`}
      active={active}
      current={current}
      actions={(
        <button
          type="button"
          tabIndex={-1}
          title="Nova sessão neste projeto"
          aria-label="Nova sessão neste projeto"
          onClick={(e) => { e.stopPropagation(); A.openNewSession({ cwd: p.path }); }}
          className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-surface-hover hover:text-foreground"
        >
          <Plus className="size-3.5" />
        </button>
      )}
    />
  );
});

/** Sessions of a group, hanging from a thin vertical guide aligned with the header's chevron. */
function Branch({ children }: { children: ReactNode }) {
  return <div role="group" className="mt-px ml-3 border-l border-border pl-1.5">{children}</div>;
}

// ------------------------------------------------------------------ tree

/** Up/Down/Home/End move focus between rows; Left on a session goes to its group header. */
function onTreeKeys(e: KeyboardEvent<HTMLDivElement>) {
  const el = e.target as HTMLElement;
  if (!el.hasAttribute('data-tree-row')) return;
  const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-tree-row]'));
  const i = rows.indexOf(el);
  let next: HTMLElement | null | undefined = null;
  if (e.key === 'ArrowDown') next = rows[i + 1];
  else if (e.key === 'ArrowUp') next = rows[i - 1];
  else if (e.key === 'Home') next = rows[0];
  else if (e.key === 'End') next = rows[rows.length - 1];
  else if (e.key === 'ArrowLeft' && !el.hasAttribute('data-tree-head') && el.getAttribute('aria-expanded') === 'true') el.querySelector<HTMLElement>('button')?.click();
  else if (e.key === 'ArrowLeft' && !el.hasAttribute('data-tree-head')) next = el.closest('[data-tree-group]')?.querySelector<HTMLElement>('[data-tree-head]');
  if (!next) return;
  e.preventDefault();
  next.focus();
  next.scrollIntoView({ block: 'nearest' });
}

export function ProjectTree() {
  const projects = useApp((s) => s.projects);
  const metas = useApp((s) => s.metas);
  const listTick = useApp((s) => s.listTick);
  const sortMode = useApp((s) => s.projectSort);
  const expanded = useApp((s) => s.expanded);
  const collapsed = useApp((s) => s.collapsed);
  const expandedSessions = useApp((s) => s.expandedSessions);
  const collapsedSessions = useApp((s) => s.collapsedSessions);
  const subsSig = useApp((s) => subagentSignature(s.projects, s.metas));
  const activeId = useApp((s) => s.activeId);
  const activeProjectId = useApp((s) => s.activeProjectId);
  const orphansOpen = useOrphansOpen();
  // Groups showing all their sessions (the "+" was clicked), by project id ('' = "Sem projeto").
  const [showAll, setShowAll] = useState<ReadonlySet<string>>(() => new Set());
  const [showAllKids, setShowAllKids] = useState<ReadonlySet<string>>(() => new Set());
  const toggleKids = useCallback((id: string) => setShowAllKids((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else next.add(id); return next; }), []);
  const toggleAll = useCallback((key: string) => setShowAll((cur) => {
    const next = new Set(cur);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  }), []);
  // Relative times refresh every 30 s. The order changes only on news (session.ts isNews), which
  // bumps listTick: opening a session or a reply streaming in does not move anything.
  const now = useNow(30000);
  const attn = useAttention();

  // On hold (mouse over the tree, or its menu open) the sort keys and the set of rows shown are
  // the ones of that moment; marks, dots and times stay live, and removals still apply.
  const [menuOpen, setMenuOpen] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const onDragSession = useCallback((id: string | null) => {
    setDraggingId(id);
    setDropTargetId(null);
  }, []);
  const onDragTarget = useCallback((id: string, over: boolean) => {
    setDropTargetId((current) => over ? id : current === id ? null : current);
  }, []);
  const { hold, bind } = useHoverHold(menuOpen || !!draggingId);
  const dragSource = draggingId ? metas.find((m) => m.id === draggingId) : undefined;
  const held = useRef<Held | null>(null);
  if (!hold) held.current = null;
  else if (!held.current) {
    held.current = {
      now,
      rec: new Map(metas.map((m) => [m.id, liveRecency(m)])),
      act: projectActivity(projects, metas, sessions),
      keep: new Set(metas.filter((m) => m.id === activeId || liveDot(m.id) || attn[m.id]).map((m) => m.id)),
    };
  }
  const fz = held.current;
  // Sessions that appear while on hold go to the end of their group (and stay visible).
  const order = useCallback((m: SessionMeta) => (fz ? fz.rec.get(m.id) ?? -1 : liveRecency(m)), [fz]);

  const tree = useMemo(() => {
    const activity = fz ? fz.act : projectActivity(projects, metas, sessions);
    const sorted = sortProjects(projects, sortMode, activity);
    const { byProject, orphans } = groupSessions(projects, metas);
    // Inside a project the most recently active session comes first (live events included).
    for (const list of byProject.values()) list.sort((a, b) => order(b) - order(a));
    orphans.sort((a, b) => order(b) - order(a));
    return { activity, sorted, byProject, orphans, subs: subagentCountsByProject(projects, metas, sessions) };
    // listTick / now: the mutable session states changed (or time passed).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, metas, sortMode, listTick, now, fz, order, subsSig]);

  // Context menu target: rows record it on right-click; the shared trigger opens only for rows.
  const pending = useRef<Target | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const projById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  // Stable handlers (memo rows keep skipping renders); they read the latest lists from the store.
  const onSessionMenu = useCallback((id: string) => {
    const meta = getApp().metas.find((m) => m.id === id);
    pending.current = meta ? { kind: 'session', meta } : null;
  }, []);
  const onConnectDrop = useCallback(async (from: string, to: string) => {
    const metas = getApp().metas;
    const source = metas.find((m) => m.id === from);
    const target = metas.find((m) => m.id === to);
    if (!source || !target || connectionTarget(source, target) !== 'available') return;
    const confirmed = await A.confirm('Conectar sessões?', `“${source.title}” e “${target.title}” poderão trocar mensagens nos dois sentidos.`, 'Conectar', false);
    if (!confirmed) return;
    try {
      await connectSessions(from, to);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, []);
  const onProjectMenu = useCallback((id: string) => {
    const project = getApp().projects.find((p) => p.id === id);
    pending.current = project ? { kind: 'project', project } : null;
  }, []);
  const onTriggerMenu = (e: MouseEvent) => {
    const t = pending.current;
    pending.current = null;
    if (!t) { e.preventDefault(); return; } // empty area: no menu
    setTarget(t);
  };

  const sessionRow = (row: { m: SessionMeta; nested: boolean; open?: boolean; collapsible: boolean }, project: Project | null, subs: { running: number; total: number }) => {
    const m = row.m;
    const nested = row.nested;
    const st = sessions.get(m.id);
    return (
      <SessionRow
        key={m.id}
        id={m.id}
        provider={m.provider}
        agentName={m.agentName}
        title={m.delegation?.targetName ? `${m.delegation.targetName} · ${m.title}` : m.title}
        cwd={m.cwd}
        sub={project ? relativeTo(project.path, homeOf(m)) : ''}
        branch={m.worktree?.branch}
        time={fmtRelative(liveRecency(m))}
        dot={liveDot(m.id)}
        state={st?.status?.state || 'idle'}
        active={m.id === activeId}
        archived={!!m.archivedAt}
        attn={attn[m.id] || null}
        notes={m.planningNotes?.length || 0}
        worker={!!m.delegation}
        nested={nested}
        collapsible={row.collapsible}
        open={row.open}
        subs={subs}
        onToggle={() => A.toggleSession(m.id)}
        onMenu={onSessionMenu}
        canDrag={canConnect(m)}
        targetState={dragSource ? connectionTarget(dragSource, m) : null}
        dragging={m.id === draggingId}
        hovered={dropTargetId === m.id}
        onDragSession={onDragSession}
        onDragTarget={onDragTarget}
        onConnectDrop={onConnectDrop}
      />
    );
  };

  /** A group's rows: nested first (workers under their coordinator), then the recent split
   * over the TOP-LEVEL sessions only -- so an old subagent never hides behind the project's
   * '+' row: each coordinator has its own '+' for its older workers, right under it. */
  const groupRows = (key: string, list: SessionMeta[], project: Project | null) => {
    const keep = (m: SessionMeta) => (fz
      ? fz.keep.has(m.id) || !fz.rec.has(m.id)
      : m.id === activeId || !!liveDot(m.id) || !!attn[m.id]);
    const keepIds = new Set(list.filter(keep).map((m) => m.id));
    const perSession = sessionSubagentCounts(metas, sessions);
    const rawKids = delegatedChildCounts(metas);
    const childCounts = new Map<string, SubagentCounts>();
    for (const [id, c] of rawKids) {
      const own = perSession.get(id);
      childCounts.set(id, own ? { ...c, total: c.total + own.nativeTotal, nativeRunning: own.nativeRunning, nativeTotal: own.nativeTotal, running: c.running + own.nativeRunning } : c);
    }
    // Nest over the full list, then cut: nested workers ride with their coordinator's row,
    // and only top-level sessions count for the recent/+ split of the project.
    const full = sessionsTreeRows(list, { expanded: expandedSessions, collapsed: collapsedSessions, counts: childCounts, keepIds, shownIds: new Set(list.map((m) => m.id)) });
    const tops = full.filter((r) => !r.nested);
    const all = showAll.has(key);
    const { shown: shownTops, hidden } = all
      ? { shown: tops, hidden: [] as typeof tops }
      : recentSplit(tops, { now: fz ? fz.now : now, recency: (r) => order(r.m), keep: (r) => keep(r.m) || r.open === true });
    // Children of a shown coordinator: all of them if its own '+' is open, else only the
    // recent ones (plus keep), reported back as hiddenKids for the coordinator's '+' row.
    const kidRowsOf = (pid: string) => full.filter((r) => r.nested && r.m.delegation?.parentId === pid);
    const renderRow = (r: (typeof full)[number]) => {
      if (r.nested) return sessionRow(r, project, perSession.get(r.m.id) || { running: 0, total: 0 });
      const pid = r.m.id;
      const kidsAll = kidRowsOf(pid);
      let kids = kidsAll;
      let hiddenKids = r.hiddenKids;
      if (!showAllKids.has(pid) && kidsAll.length) {
        const split = recentSplit(kidsAll, { now: fz ? fz.now : now, recency: (k) => order(k.m), keep: (k) => keepIds.has(k.m.id) });
        kids = split.shown;
        hiddenKids = split.hidden.length + r.hiddenKids;
      }
      const own = perSession.get(pid) || childCounts.get(pid) || { running: 0, total: 0 };
      return (
        <span key={pid} className="contents">
          {sessionRow(r, project, own)}
          {r.open && kids.map((k) => sessionRow(k, project, perSession.get(k.m.id) || { running: 0, total: 0 }))}
          {r.open && hiddenKids > 0 && (
            <MoreRow
              open={showAllKids.has(pid)}
              count={hiddenKids}
              noun={hiddenKids === 1 ? 'subagente mais antigo' : 'subagentes mais antigos'}
              onClick={() => toggleKids(pid)}
            />
          )}
        </span>
      );
    };
    return (
      <>
        {shownTops.map(renderRow)}
        {hidden.length > 0 && <MoreRow open={all} count={hidden.length} onClick={() => toggleAll(key)} />}
      </>
    );
  };

  const empty = !projects.length && !metas.length;
  const orphans = tree.orphans;

  return (
    <ContextMenu onOpenChange={setMenuOpen}>
      <ContextMenuTrigger asChild onContextMenu={onTriggerMenu}>
        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2" aria-label="Projetos e sessões" onKeyDown={onTreeKeys} {...bind}>
          {empty && (
            <div className="px-3 py-2 text-xs text-muted-foreground">Nenhum projeto ainda. Use <Plus className="inline size-3" /> para abrir uma pasta como projeto.</div>
          )}
          {tree.sorted.map((p) => {
            const every = tree.byProject.get(p.id) || [];
            // Archived ones live on the project page; the open session stays in sight anyway.
            const list = every.filter((m) => !m.archivedAt || m.id === activeId);
            const archived = every.filter((m) => m.archivedAt).length;
            const open = resolveProjectOpen(p.id, tree.subs.get(p.id), expanded, collapsed);
            const marks = countsOf(every.map((m) => m.id), attn);
            return (
              <div key={p.id} data-tree-group="" className={cn('mb-1', open && 'mb-2.5')}>
                <ProjectHead
                  project={p}
                  open={open}
                  count={every.length - archived}
                  archived={archived}
                  busy={groupBusy(list)}
                  needs={marks.needs}
                  unread={marks.unread}
                  lastAt={tree.activity.get(p.id) || 0}
                  active={p.id === activeProjectId && !activeId}
                  current={p.id === activeProjectId}
                  subs={tree.subs.get(p.id)!}
                  onMenu={onProjectMenu}
                />
                {open && (
                  <Branch>
                    {list.length ? groupRows(p.id, list, p) : (
                      <div className="flex items-center gap-1 py-1 pl-2 text-[11.5px] text-faint">
                        {archived ? `${archived} ${archived === 1 ? 'arquivada' : 'arquivadas'}` : 'Sem sessões'} ·
                        <button type="button" className="text-muted-foreground hover:text-foreground hover:underline" onClick={() => A.openNewSession({ cwd: p.path })}>
                          iniciar uma
                        </button>
                      </div>
                    )}
                  </Branch>
                )}
              </div>
            );
          })}
          {orphans.length > 0 && (
            <div data-tree-group="" className={cn('pt-2', projects.length > 0 && 'mt-1 border-t border-border')}>
              <GroupHeader
                open={orphansOpen}
                onToggle={() => setOrphansOpen(!orphansOpen)}
                onActivate={() => setOrphansOpen(!orphansOpen)}
                icon={<Inbox className="size-4 shrink-0 text-faint" />}
                label="Sem projeto"
                count={orphans.length}
                busy={groupBusy(orphans)}
                {...countsOf(orphans.map((m) => m.id), attn)}
                title="Sessões cuja pasta não pertence a nenhum projeto (clique direito numa sessão para criar um projeto com a pasta dela)"
                muted
              />
              {orphansOpen && <Branch>{groupRows('', orphans, null)}</Branch>}
            </div>
          )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-60 text-[12.5px]">
        {target?.kind === 'project' && <ProjectMenu project={projById.get(target.project.id) || target.project} />}
        {target?.kind === 'session' && <SessionMenu meta={target.meta} projects={projects} />}
      </ContextMenuContent>
    </ContextMenu>
  );
}

// ------------------------------------------------------------------ menus

const itemCls = 'text-[12.5px] py-1';

function ProjectMenu({ project: p }: { project: Project }) {
  const st = getApp();
  const projOpen = resolveProjectOpen(p.id, subagentCountsByProject(st.projects, st.metas, sessions).get(p.id), st.expanded, st.collapsed);
  return (
    <>
      <ContextMenuLabel className="truncate text-xs text-muted-foreground">{p.name}</ContextMenuLabel>
      <ContextMenuItem className={itemCls} onSelect={() => A.toggleProject(p.id)}>{projOpen ? <><ChevronsUpDown />Recolher sessões</> : <><ChevronsDownUp />Expandir sessões</>}</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => A.selectProject(p.id)}><FolderOpen />Abrir página do projeto</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => A.openNewSession({ cwd: p.path })}><Plus />Nova sessão neste projeto</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => setApp({ planningTarget: { kind: 'project', id: p.id } })}><TriangleAlert />Notas do projeto</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => { api.openPath(p.path); }}><ExternalLink />Abrir pasta no {FILE_MANAGER}</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => { A.openMoveProject(p.id); }}><FolderPen />Renomear ou mover pasta…</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => { A.pinProject(p.id, !p.pinned); }}>
        {p.pinned ? <><PinOff />Desafixar</> : <><Pin />Fixar no topo</>}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem className={itemCls} variant="destructive" onSelect={() => { A.removeProject(p.id); }}><Trash2 />Remover projeto</ContextMenuItem>
    </>
  );
}

function SessionMenu({ meta, projects }: { meta: SessionMeta; projects: Project[] }) {
  const orphan = !projectOf(meta, projects);
  return (
    <>
      <ContextMenuLabel className="truncate text-xs text-muted-foreground">{sessionAgentLabel(meta)} · {meta.title}</ContextMenuLabel>
      {delegatedChildCounts(getApp().metas).has(meta.id) && <ContextMenuItem className={itemCls} onSelect={() => A.toggleSession(meta.id)}>{resolveSessionOpen(meta.id, delegatedChildCounts(getApp().metas).get(meta.id)!.total, getApp().expandedSessions, getApp().collapsedSessions) ? <><ChevronsUpDown />Recolher subagentes</> : <><ChevronsDownUp />Expandir subagentes</>}</ContextMenuItem>}
      <ContextMenuItem className={itemCls} onSelect={() => { A.selectSession(meta.id); }}><MessageSquare />Abrir</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => setApp({ renameSession: { id: meta.id } })}><Pencil />Renomear…</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => setApp({ planningTarget: { kind: 'session', id: meta.id } })}><TriangleAlert />Notas da sessão</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => { api.openPath(meta.cwd); }}><ExternalLink />Abrir pasta no {FILE_MANAGER}</ContextMenuItem>
      {orphan && !meta.noProject && <ContextMenuItem className={itemCls} onSelect={() => { A.createProjectFromFolder(meta.cwd); }}><FolderPlus />Criar projeto com esta pasta</ContextMenuItem>}
      <ContextMenuItem className={itemCls} onSelect={() => { A.openLog(meta.id); }}><FileText />Mostrar arquivo de log</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => { A.stopSession(meta.id); }}><Power />Parar processo do CLI</ContextMenuItem>
      {/* The archive lives on the project page: a session without a project has none. */}
      {(!orphan || meta.archivedAt) && (
        <ContextMenuItem className={itemCls} onSelect={() => { void A.setArchived(meta.id, !meta.archivedAt); }}>
          {meta.archivedAt ? <><ArchiveRestore />Desarquivar</> : <><Archive />Arquivar</>}
        </ContextMenuItem>
      )}
      <ContextMenuSeparator />
      <ContextMenuItem className={itemCls} variant="destructive" onSelect={() => { A.removeSession(meta); }}><Trash2 />Excluir sessão</ContextMenuItem>
      {meta.worktree && <ContextMenuItem className={itemCls} variant="destructive" onSelect={() => { A.removeSessionWithWorktree(meta); }}><Trash2 />Excluir sessão e worktree…</ContextMenuItem>}
    </>
  );
}
