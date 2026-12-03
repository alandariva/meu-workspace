// Sidebar tree: projects (folders) with their sessions nested, then sessions outside any project.
// One shared context menu serves every row (rows record what was right-clicked).
import { memo, useCallback, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { ChevronRight, Folder, FolderOpen, FileText, ExternalLink, FolderPlus, Pin, PinOff, Plus, Power, Trash2, MessageSquare } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BUSY_STATES, PROVIDER_META, STATE_LABEL, fmtRelative } from '@/lib/format';
import { groupSessions, projectFor, relativeTo } from '@/lib/projects.js';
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

const onKeyActivate = (fn: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); }
};

// ------------------------------------------------------------------ rows

interface SessionRowProps {
  id: string; provider: string; title: string; cwd: string; sub: string; time: string;
  dot: string | null; state: string; active: boolean; nested: boolean;
  onMenu: (id: string) => void;
}

const SessionRow = memo(function SessionRow({ id, provider, title, cwd, sub, time, dot, state, active, nested, onMenu }: SessionRowProps) {
  const open = () => A.selectSession(id);
  return (
    <div
      role="button"
      tabIndex={0}
      title={`${title}\n${cwd}\n${STATE_LABEL[state] || state}`}
      onClick={open}
      onKeyDown={onKeyActivate(open)}
      onContextMenu={() => onMenu(id)}
      className={cn(
        'grid cursor-pointer grid-cols-[8px_minmax(0,1fr)_auto] items-center gap-2 rounded-md px-2 py-[5px] outline-none hover:bg-surface-2 focus-visible:ring-1 focus-visible:ring-ring',
        nested && 'ml-[18px] pl-1.5',
        active && 'bg-surface-3 hover:bg-surface-3',
      )}
    >
      <span className={cn('size-2 rounded-[2px]', PROV_BG[provider] || 'bg-faint')} />
      <div className="min-w-0">
        <div className={cn('truncate text-[12.5px] leading-[1.35]', active ? 'text-foreground' : 'text-text-2')}>{title}</div>
        <div className="truncate text-[11px] leading-[1.35] text-muted-foreground">{sub ? `↳ ${sub} · ${time}` : time}</div>
      </div>
      {dot ? <StateDot state={dot} title={STATE_LABEL[dot] || dot} /> : <span />}
    </div>
  );
});

interface ProjectRowProps {
  project: Project; open: boolean; count: number; busy: 'waiting' | 'running' | null;
  time: string | null; lastAt: number; active: boolean; current: boolean;
  onMenu: (id: string) => void;
}

const ProjectRow = memo(function ProjectRow({ project: p, open, count, busy, time, lastAt, active, current, onMenu }: ProjectRowProps) {
  const select = () => A.selectProject(p.id);
  const Icon = p.pinned ? Pin : open ? FolderOpen : Folder;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={open}
      title={`${p.path}${lastAt ? `\nÚltima atividade: ${new Date(lastAt).toLocaleString('pt-BR')}` : ''}`}
      onClick={select}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight' && !open) { e.preventDefault(); A.toggleProject(p.id); }
        else if (e.key === 'ArrowLeft' && open) { e.preventDefault(); A.toggleProject(p.id); }
        else onKeyActivate(select)(e);
      }}
      onContextMenu={() => onMenu(p.id)}
      className={cn(
        'group flex cursor-pointer items-center gap-1.5 rounded-md py-[5px] pr-1.5 pl-1 text-[12.5px] text-text-2 outline-none hover:bg-surface-2 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring',
        current && 'text-foreground',
        active && 'bg-surface-3 hover:bg-surface-3',
      )}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={open ? 'Recolher' : 'Expandir'}
        onClick={(e) => { e.stopPropagation(); A.toggleProject(p.id); }}
        className="flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-surface-hover hover:text-foreground"
      >
        <ChevronRight className={cn('size-3 transition-transform', open && 'rotate-90')} />
      </button>
      <Icon className={cn('size-3.5 shrink-0', p.pinned ? 'text-info' : 'text-warn/80')} />
      <span className="min-w-0 flex-1 truncate font-semibold">{p.name}</span>
      {busy && <StateDot state={busy} title={busy === 'waiting' ? 'Sessão aguardando você' : 'Sessão trabalhando'} />}
      {time != null && <span className="shrink-0 text-[10.5px] whitespace-nowrap text-faint">{time}</span>}
      <span className="shrink-0 rounded-full bg-surface-3 px-1.5 text-[10.5px] leading-4 text-muted-foreground">{count}</span>
      <button
        type="button"
        tabIndex={-1}
        title="Nova sessão neste projeto"
        aria-label="Nova sessão neste projeto"
        onClick={(e) => { e.stopPropagation(); A.openNewSession({ cwd: p.path }); }}
        className="flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100"
      >
        <Plus className="size-3.5" />
      </button>
    </div>
  );
});

// ------------------------------------------------------------------ tree

export function ProjectTree() {
  const projects = useApp((s) => s.projects);
  const metas = useApp((s) => s.metas);
  const listTick = useApp((s) => s.listTick);
  const sortMode = useApp((s) => s.projectSort);
  const expanded = useApp((s) => s.expanded);
  const activeId = useApp((s) => s.activeId);
  const activeProjectId = useApp((s) => s.activeProjectId);
  // Relative times refresh every 30 s; while a session runs, re-sort by live activity every ~10 s.
  const now = useNow(30000);
  const liveTick = useApp((s) => Math.floor(s.clock / 20));

  const tree = useMemo(() => {
    const activity = projectActivity(projects, metas, sessions);
    const sorted = sortProjects(projects, sortMode, activity);
    const { byProject, orphans } = groupSessions(projects, metas);
    // Inside a project the most recently active session comes first (live events included).
    for (const list of byProject.values()) list.sort((a, b) => recency(b) - recency(a));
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
        title={m.title}
        cwd={m.cwd}
        sub={project ? relativeTo(project.path, m.cwd) : ''}
        time={fmtRelative(recency(m))}
        dot={liveDot(m.id)}
        state={st?.status?.state || 'idle'}
        active={m.id === activeId}
        nested={!!project}
        onMenu={onSessionMenu}
      />
    );
  };

  const empty = !projects.length && !metas.length;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild onContextMenu={onTriggerMenu}>
        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5" aria-label="Projetos e sessões">
          {empty && (
            <div className="px-3 py-2 text-xs text-muted-foreground">Nenhum projeto ainda. Use <Plus className="inline size-3" /> para abrir uma pasta como projeto.</div>
          )}
          {tree.sorted.map((p) => {
            const list = tree.byProject.get(p.id) || [];
            const open = expanded.includes(p.id);
            let busy: 'waiting' | 'running' | null = null;
            for (const m of list) {
              const st = sessions.get(m.id);
              if (st?.permissions?.length) { busy = 'waiting'; break; }
              if (st?.turn) busy = 'running';
            }
            const lastAt = tree.activity.get(p.id) || 0;
            return (
              <div key={p.id}>
                <ProjectRow
                  project={p}
                  open={open}
                  count={list.length}
                  busy={busy}
                  time={sortMode === 'activity' ? (lastAt && list.length ? fmtRelative(lastAt) : '') : null}
                  lastAt={lastAt}
                  active={p.id === activeProjectId && !activeId}
                  current={p.id === activeProjectId}
                  onMenu={onProjectMenu}
                />
                {open && (list.length
                  ? list.map((m) => sessionRow(m, p))
                  : <div className="ml-[34px] pt-0.5 pb-1.5 text-xs text-muted-foreground">Sem sessões.</div>)}
              </div>
            );
          })}
          {tree.orphans.length > 0 && (
            <>
              <div className="px-2 pt-2.5 pb-1 text-[10.5px] tracking-[.7px] text-faint uppercase">Sem projeto ({tree.orphans.length})</div>
              {tree.orphans.map((m) => sessionRow(m, null))}
            </>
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
      <ContextMenuItem className={itemCls} onSelect={() => { api.openPath(p.path); }}><ExternalLink />Abrir pasta no Explorer</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => { A.pinProject(p.id, !p.pinned); }}>
        {p.pinned ? <><PinOff />Desafixar</> : <><Pin />Fixar no topo</>}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem className={itemCls} variant="destructive" onSelect={() => { A.removeProject(p.id); }}><Trash2 />Remover projeto</ContextMenuItem>
    </>
  );
}

function SessionMenu({ meta, projects }: { meta: SessionMeta; projects: Project[] }) {
  const orphan = !projectFor(meta.cwd, projects);
  return (
    <>
      <ContextMenuLabel className="truncate text-xs text-muted-foreground">{PROVIDER_META[meta.provider]?.short} · {meta.title}</ContextMenuLabel>
      <ContextMenuItem className={itemCls} onSelect={() => { A.selectSession(meta.id); }}><MessageSquare />Abrir</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => { api.openPath(meta.cwd); }}><ExternalLink />Abrir pasta no Explorer</ContextMenuItem>
      {orphan && <ContextMenuItem className={itemCls} onSelect={() => { A.createProjectFromFolder(meta.cwd); }}><FolderPlus />Criar projeto com esta pasta</ContextMenuItem>}
      <ContextMenuItem className={itemCls} onSelect={() => { A.openLog(meta.id); }}><FileText />Mostrar arquivo de log</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => { A.stopSession(meta.id); }}><Power />Parar processo do CLI</ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem className={itemCls} variant="destructive" onSelect={() => { A.removeSession(meta); }}><Trash2 />Excluir sessão</ContextMenuItem>
    </>
  );
}

