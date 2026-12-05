// Sidebar tree: one visually separate group per project (header row + its sessions hanging from a
// thin guide line), then the sessions outside any project as their own group at the bottom.
// Each group shows the sessions of the last 24 h (at least the 3 most recent, plus the open one and
// any at work); the rest sits behind a "+" row. Archived sessions are left out (project page).
// One shared context menu serves every row (rows record what was right-clicked).
import { memo, useCallback, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Archive, ArchiveRestore, ChevronRight, Folder, FolderOpen, FolderPen, FileText, ExternalLink, FolderPlus, Inbox, Minus, Pin, PinOff, Plus, Power, Trash2, MessageSquare } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BUSY_STATES, FILE_MANAGER, PROVIDER_META, STATE_LABEL, fmtRelative, sessionAgentLabel } from '@/lib/format';
import { groupSessions, homeOf, projectFor, recentSplit, relativeTo } from '@/lib/projects.js';
import { projectActivity, sortProjects } from '@/lib/project-sort.js';
import { api } from '@/store/api';
import { getApp, sessions, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { Project, SessionMeta } from '@/store/types';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { PROV_BG, StateDot, useNow } from '@/features/project/shared';

type Target = { kind: 'project'; project: Project } | { kind: 'session'; meta: SessionMeta };

const recency = (m: SessionMeta) => Math.max(m.updatedAt || 0, sessions.get(m.id)?.lastEventAt || 0);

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

interface SessionRowProps {
  id: string; provider: string; agentName?: string; title: string; cwd: string; sub: string; branch?: string; time: string;
  dot: string | null; state: string; active: boolean; archived: boolean;
  onMenu: (id: string) => void;
}

const SessionRow = memo(function SessionRow({ id, provider, agentName, title, cwd, sub, branch, time, dot, state, active, archived, onMenu }: SessionRowProps) {
  const open = () => A.selectSession(id);
  const prov = sessionAgentLabel({ provider, agentName }) || '?';
  return (
    <div
      role="button"
      tabIndex={0}
      data-tree-row=""
      aria-current={active ? 'true' : undefined}
      title={`${title}\n${prov} · ${cwd}${branch ? `\nworktree ⎇ ${branch}` : ''}\n${STATE_LABEL[state] || state}${archived ? '\nArquivada (fica na página do projeto)' : ''}`}
      onClick={open}
      onKeyDown={onKeyActivate(open)}
      onContextMenu={() => onMenu(id)}
      className={cn(rowBase, 'relative flex items-center gap-2 py-[3px] pr-1.5 pl-2 hover:bg-surface-2', active && 'bg-surface-3 hover:bg-surface-3')}
    >
      {/* the active session lights up its piece of the guide line */}
      {active && <span aria-hidden className="absolute top-1 bottom-1 -left-[7px] w-[2px] rounded-full bg-info" />}
      <div className="min-w-0 flex-1">
        <div className={cn('truncate text-[12.5px] leading-[1.4]', active ? 'text-foreground' : 'text-text-2')}>{title}</div>
        <div className="flex min-w-0 items-center gap-1 text-[10.5px] leading-[1.35] text-faint">
          <span className={cn('size-1.5 shrink-0 rounded-full', PROV_BG[provider] || 'bg-faint')} />
          <span className="shrink-0">{prov}</span>
          {time && <span className="shrink-0">· {time}</span>}
          {sub && <span className="min-w-0 truncate">· ↳ {sub}</span>}
          {branch && <span className="min-w-0 truncate text-info/80">· ⎇ {branch}</span>}
          {archived && <span className="shrink-0">· arquivada</span>}
        </div>
      </div>
      {dot && <StateDot state={dot} title={STATE_LABEL[dot] || dot} />}
    </div>
  );
});

/** Shared shape of a group header (project or "Sem projeto"). */
function GroupHeader({
  open, onToggle, onActivate, onMenu, icon, label, after, count, busy, title, active, current, actions, muted,
}: {
  open: boolean; onToggle: () => void; onActivate: () => void; onMenu?: () => void;
  icon: ReactNode; label: ReactNode; after?: ReactNode; count: number; busy: 'waiting' | 'running' | null;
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
        aria-label={open ? 'Recolher' : 'Expandir'}
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
        className="flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-surface-hover hover:text-foreground"
      >
        <ChevronRight className={cn('size-3.5 transition-transform duration-150', open && 'rotate-90')} />
      </button>
      {icon}
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className={cn('min-w-0 truncate', muted ? 'font-medium' : 'font-semibold')}>{label}</span>
        {after}
      </span>
      {busy && <StateDot state={busy} title={busy === 'waiting' ? 'Sessão aguardando você' : 'Sessão trabalhando'} />}
      <span className={cn('min-w-4 shrink-0 text-center text-[11px] text-faint tabular-nums', actions && 'group-focus-within/head:hidden group-hover/head:hidden')}>{count}</span>
      {actions && <span className="hidden shrink-0 items-center group-focus-within/head:flex group-hover/head:flex">{actions}</span>}
    </div>
  );
}

/** The "+" of a group: its older sessions, and back to only the recent ones. */
function MoreRow({ open, count, onClick }: { open: boolean; count: number; onClick: () => void }) {
  return (
    <div
      role="button"
      tabIndex={0}
      data-tree-row=""
      aria-expanded={open}
      title={open ? 'Mostrar só as sessões recentes' : 'Mostrar também as sessões mais antigas'}
      onClick={onClick}
      onKeyDown={onKeyActivate(onClick)}
      className={cn(rowBase, 'flex items-center gap-1.5 py-[3px] pl-2 text-[11.5px] text-faint hover:bg-surface-2 hover:text-text-2')}
    >
      {open ? <Minus className="size-3 shrink-0" /> : <Plus className="size-3 shrink-0" />}
      {open ? 'mostrar só as recentes' : `${count} ${count === 1 ? 'sessão mais antiga' : 'sessões mais antigas'}`}
    </div>
  );
}

interface ProjectHeadProps {
  project: Project; open: boolean; count: number; archived: number; busy: 'waiting' | 'running' | null;
  lastAt: number; active: boolean; current: boolean;
  onMenu: (id: string) => void;
}

const ProjectHead = memo(function ProjectHead({ project: p, open, count, archived, busy, lastAt, active, current, onMenu }: ProjectHeadProps) {
  const Icon = open ? FolderOpen : Folder;
  const n = `${count} ${count === 1 ? 'sessão' : 'sessões'}${archived ? ` (+${archived} ${archived === 1 ? 'arquivada' : 'arquivadas'})` : ''}`;
  return (
    <GroupHeader
      open={open}
      onToggle={() => A.toggleProject(p.id)}
      onActivate={() => A.selectProject(p.id)}
      onMenu={() => onMenu(p.id)}
      icon={<Icon className={cn('size-4 shrink-0', current ? 'text-warn' : 'text-warn/70')} />}
      label={p.name}
      after={p.pinned && <Pin aria-label="Fixado" className="size-3 shrink-0 rotate-45 text-info/80" />}
      count={count}
      busy={busy}
      title={`${p.name}${p.pinned ? ' (fixado)' : ''} · ${n}\n${p.path}${lastAt ? `\nÚltima atividade: ${new Date(lastAt).toLocaleString('pt-BR')} (${fmtRelative(lastAt)})` : ''}`}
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
  const activeId = useApp((s) => s.activeId);
  const activeProjectId = useApp((s) => s.activeProjectId);
  const orphansOpen = useOrphansOpen();
  // Groups showing all their sessions (the "+" was clicked), by project id ('' = "Sem projeto").
  const [showAll, setShowAll] = useState<ReadonlySet<string>>(() => new Set());
  const toggleAll = useCallback((key: string) => setShowAll((cur) => {
    const next = new Set(cur);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  }), []);
  // Relative times refresh every 30 s; while a session runs, re-sort by live activity every ~10 s.
  const now = useNow(30000);
  const liveTick = useApp((s) => Math.floor(s.clock / 20));

  const tree = useMemo(() => {
    const activity = projectActivity(projects, metas, sessions);
    const sorted = sortProjects(projects, sortMode, activity);
    const { byProject, orphans } = groupSessions(projects, metas);
    // Inside a project the most recently active session comes first (live events included).
    for (const list of byProject.values()) list.sort((a, b) => recency(b) - recency(a));
    orphans.sort((a, b) => recency(b) - recency(a));
    return { activity, sorted, byProject, orphans };
    // listTick / now / liveTick: the mutable session states changed (or time passed).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, metas, sortMode, listTick, now, liveTick]);

  // Context menu target: rows record it on right-click; the shared trigger opens only for rows.
  const pending = useRef<Target | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const projById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  // Stable handlers (memo rows keep skipping renders); they read the latest lists from the store.
  const onSessionMenu = useCallback((id: string) => {
    const meta = getApp().metas.find((m) => m.id === id);
    pending.current = meta ? { kind: 'session', meta } : null;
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

  const sessionRow = (m: SessionMeta, project: Project | null) => {
    const st = sessions.get(m.id);
    return (
      <SessionRow
        key={m.id}
        id={m.id}
        provider={m.provider}
        agentName={m.agentName}
        title={m.title}
        cwd={m.cwd}
        sub={project ? relativeTo(project.path, homeOf(m)) : ''}
        branch={m.worktree?.branch}
        time={fmtRelative(recency(m))}
        dot={liveDot(m.id)}
        state={st?.status?.state || 'idle'}
        active={m.id === activeId}
        archived={!!m.archivedAt}
        onMenu={onSessionMenu}
      />
    );
  };

  /** A group's rows: the recent sessions (or all of them), then its "+". */
  const groupRows = (key: string, list: SessionMeta[], project: Project | null) => {
    const { shown, hidden } = recentSplit(list, { now, recency, keep: (m) => m.id === activeId || !!liveDot(m.id) });
    const all = showAll.has(key);
    return (
      <>
        {(all ? list : shown).map((m) => sessionRow(m, project))}
        {hidden.length > 0 && <MoreRow open={all} count={hidden.length} onClick={() => toggleAll(key)} />}
      </>
    );
  };

  const empty = !projects.length && !metas.length;
  const orphans = tree.orphans;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild onContextMenu={onTriggerMenu}>
        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2" aria-label="Projetos e sessões" onKeyDown={onTreeKeys}>
          {empty && (
            <div className="px-3 py-2 text-xs text-muted-foreground">Nenhum projeto ainda. Use <Plus className="inline size-3" /> para abrir uma pasta como projeto.</div>
          )}
          {tree.sorted.map((p) => {
            const every = tree.byProject.get(p.id) || [];
            // Archived ones live on the project page; the open session stays in sight anyway.
            const list = every.filter((m) => !m.archivedAt || m.id === activeId);
            const archived = every.filter((m) => m.archivedAt).length;
            const open = expanded.includes(p.id);
            return (
              <div key={p.id} data-tree-group="" className={cn('mb-1', open && 'mb-2.5')}>
                <ProjectHead
                  project={p}
                  open={open}
                  count={every.length - archived}
                  archived={archived}
                  busy={groupBusy(list)}
                  lastAt={tree.activity.get(p.id) || 0}
                  active={p.id === activeProjectId && !activeId}
                  current={p.id === activeProjectId}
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
  return (
    <>
      <ContextMenuLabel className="truncate text-xs text-muted-foreground">{p.name}</ContextMenuLabel>
      <ContextMenuItem className={itemCls} onSelect={() => A.selectProject(p.id)}><FolderOpen />Abrir página do projeto</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => A.openNewSession({ cwd: p.path })}><Plus />Nova sessão neste projeto</ContextMenuItem>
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
  const orphan = !projectFor(homeOf(meta), projects);
  return (
    <>
      <ContextMenuLabel className="truncate text-xs text-muted-foreground">{sessionAgentLabel(meta)} · {meta.title}</ContextMenuLabel>
      <ContextMenuItem className={itemCls} onSelect={() => { A.selectSession(meta.id); }}><MessageSquare />Abrir</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => { api.openPath(meta.cwd); }}><ExternalLink />Abrir pasta no {FILE_MANAGER}</ContextMenuItem>
      {orphan && <ContextMenuItem className={itemCls} onSelect={() => { A.createProjectFromFolder(meta.cwd); }}><FolderPlus />Criar projeto com esta pasta</ContextMenuItem>}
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
