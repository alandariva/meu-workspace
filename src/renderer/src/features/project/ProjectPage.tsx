// Project overview: shown in the main area when a project (a folder) is selected and no session
// is open. Header with inline rename, new-session buttons per CLI, numbers, the app's sessions
// (with "Arquivar" on hover), the archived ones ("Arquivadas") and the sessions found in the
// CLIs' own history ("Sessões nos CLIs").
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Virtuoso } from 'react-virtuoso';
import { Archive, ArchiveRestore, FolderOpen, FolderPen, Pencil, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { cn } from '@/lib/utils';
import { BUSY_STATES, FILE_MANAGER, PROVIDER_META, STATE_LABEL, basename, fmtRelative, fmtUsd } from '@/lib/format';
import { homeOf, projectFor } from '@/lib/projects.js';
import { api } from '@/store/api';
import { getApp, sessions, setApp, useActiveProject, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import { readProfiles } from '@/lib/profiles';
import { describeProfile } from '@/features/dialogs/profile-fields';
import type { ExternalSession, ExternalState, Project, Providers, SessionMeta } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { PlanningNotesBadge, PlanningNotesButton } from '@/features/planning/PlanningNotes';
import {
  PROVIDERS, PROV_BG, ProviderBadge, ProviderDot, StateDot, ago, fmtNum, fold, fullDate, providerStatus, subfolder, useNow,
} from './shared';

const FILTER_MIN = 8;   // the filter input appears above this many sessions
const EXT_PAGE = 12;    // external sessions shown before "Mostrar todas"
const VIRTUAL_MIN = 40; // virtualize the external list above this many rows
// Kept across re-renders and remounts (switching to a session and back), like the old UI.
const filterText = new Map<string, string>();
const extFilter = new Map<string, string>();
const extExpanded = new Set<string>();
const archivedOpen = new Set<string>();

type Summary = SessionMeta & { state: string };
const EMPTY_EXT: ExternalState = { loading: true, sessions: [] };

const sectionTitle = 'text-[11px] tracking-[.8px] text-muted-foreground uppercase';
const filterCls = 'h-7 w-full rounded-md border border-input bg-surface-2 pr-2 pl-7 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring';

function matcher(q: string, rootPath: string) {
  const words = fold(q).split(/\s+/).filter(Boolean);
  return (s: { title?: string; model?: string | null; resolvedModel?: string; provider: string; cwd: string; worktree?: { branch: string; from: string } }) => {
    const pm = PROVIDER_META[s.provider];
    const hay = fold([s.title, s.model, s.resolvedModel, s.provider, pm?.name, pm?.short, subfolder(rootPath, s.worktree?.from || s.cwd), s.worktree?.branch].join(' '));
    return words.every((w) => hay.includes(w));
  };
}

function modelLabel(s: SessionMeta) {
  if (s.resolvedModel) return s.resolvedModel;
  if (s.model && s.model !== 'default') return s.model;
  return s.model === 'default' ? 'modelo padrão' : '';
}

function FilterInput({ value, onChange, placeholder, label }: { value: string; onChange: (v: string) => void; placeholder: string; label: string }) {
  return (
    <div className="relative ml-auto w-60 max-w-[50%] @max-[600px]:w-auto @max-[600px]:max-w-none @max-[600px]:flex-1">
      <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-faint" />
      <input
        type="search"
        spellCheck={false}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape' && value) { e.stopPropagation(); onChange(''); } }}
        className={filterCls}
      />
    </div>
  );
}

// ------------------------------------------------------------------ header

function ProjectName({ project }: { project: Project }) {
  const label = project.name || basename(project.path) || 'Projeto';
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(label);
  const [optimistic, setOptimistic] = useState<string | null>(null);
  const done = useRef(false);
  useEffect(() => { setOptimistic(null); }, [project.name]);

  const start = () => { done.current = false; setDraft(optimistic || label); setEditing(true); };
  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    setEditing(false);
    const next = draft.replace(/\s+/g, ' ').trim();
    if (commit && next && next !== label) { setOptimistic(next); A.renameProject(project.id, next); }
  };

  return (
    <div className="flex min-w-0 items-center gap-1">
      {editing ? (
        <input
          autoFocus
          spellCheck={false}
          aria-label="Nome do projeto"
          value={draft}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
          }}
          onBlur={() => finish(true)}
          className="-ml-[7px] h-[34px] min-w-0 flex-1 rounded-md border border-ring bg-surface-2 px-1.5 text-[22px] leading-[1.35] font-semibold text-foreground outline-none"
        />
      ) : (
        <h1
          title="Duplo clique para renomear"
          onDoubleClick={start}
          className="-ml-[7px] min-w-0 cursor-default truncate rounded-md border border-transparent px-1.5 py-px text-[22px] leading-[1.35] font-semibold text-foreground hover:bg-surface-1"
        >
          {optimistic || label}
        </h1>
      )}
      {!editing && (
        <button
          type="button"
          title="Renomear projeto"
          aria-label="Renomear projeto"
          onClick={start}
          className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity group-hover/head:opacity-100 hover:bg-surface-3 hover:text-foreground focus-visible:opacity-100"
        >
          <Pencil className="size-3.5" />
        </button>
      )}
    </div>
  );
}

function Header({ project }: { project: Project }) {
  return (
    <header className="group/head flex items-start gap-4 border-b border-border pb-[18px] @max-[600px]:flex-wrap">
      <div className="min-w-0 flex-1">
        <div className={sectionTitle}>Projeto</div>
        <ProjectName project={project} />
        <div
          className="mt-[3px] font-mono text-xs break-all text-muted-foreground select-text"
          title={project.createdAt ? `${project.path}\nProjeto criado em ${fullDate(project.createdAt)}` : project.path}
        >
          {project.path}
        </div>
      </div>
      <div className="flex max-w-full flex-wrap gap-1.5 pt-5 @max-[600px]:pt-0">
        <PlanningNotesButton target={{ kind: 'project', id: project.id }} count={project.planningNotes?.length || 0} />
        <Button size="sm" variant="outline" className="h-7 text-xs" title={`Abrir a pasta do projeto no ${FILE_MANAGER}`} onClick={() => api.openPath(project.path)}>
          <FolderOpen /> Abrir pasta
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          title="Renomear ou mover a pasta do projeto no disco (ou atualizar o caminho, se ela já foi movida)"
          onClick={() => A.openMoveProject(project.id)}
        >
          <FolderPen /> Renomear/mover pasta
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs text-muted-foreground hover:bg-err/15 hover:text-err"
          title="Remove só o agrupamento do projeto. As sessões e os arquivos da pasta continuam intactos."
          onClick={() => A.removeProject(project.id)}
        >
          <Trash2 /> Remover projeto
        </Button>
      </div>
    </header>
  );
}

// ------------------------------------------------------------------ new session

const PROV_HOVER: Record<string, string> = {
  claude: 'hover:border-claude focus-visible:border-claude',
  codex: 'hover:border-codex focus-visible:border-codex',
  gemini: 'hover:border-gemini focus-visible:border-gemini',
  api: 'hover:border-api focus-visible:border-api',
};
const PROV_PLUS: Record<string, string> = { claude: 'group-hover:text-claude', codex: 'group-hover:text-codex', gemini: 'group-hover:text-gemini', api: 'group-hover:text-api' };
/** CLIs plus API agents, for the per-agent session counts. */
const ALL_PROVIDERS = [...PROVIDERS, 'api', 'manual'] as const;

/** The saved profiles: each opens "Nova sessão" already filled in for this folder. */
function ProfileShortcuts({ project }: { project: Project }) {
  const saved = useApp((s) => s.settings.sessionProfiles);
  const apiAgents = useApp((s) => s.apiAgents);
  const list = readProfiles(saved).filter((p) => p.provider !== 'api' || apiAgents.some((a) => a.id === p.agentId));
  const quiet = 'text-[11.5px] text-muted-foreground transition-colors hover:text-foreground';
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5" data-mw-profile-shortcuts="">
      {list.length > 0 && <span className="text-[11.5px] text-muted-foreground">Perfis:</span>}
      {list.map((p) => (
        <button
          key={p.id}
          type="button"
          title={describeProfile(p)}
          onClick={() => A.openNewSession({ profileId: p.id, cwd: project.path })}
          className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-border bg-surface-1 px-2.5 py-0.5 text-[12px] text-text-2 transition-colors outline-none hover:border-border-strong hover:bg-surface-2 hover:text-foreground focus-visible:border-ring"
        >
          <ProviderDot provider={p.provider} className="size-1.5" />
          <span className="truncate">{p.name}</span>
        </button>
      ))}
      <button type="button" className={cn(quiet, 'ml-1')} onClick={() => A.openProfiles()}>{list.length ? 'Gerenciar' : 'Criar perfis de sessão…'}</button>
    </div>
  );
}

function NewSessionButtons({ project, providers }: { project: Project; providers: Providers | null }) {
  const apiAgents = useApp((s) => s.apiAgents);
  return (
    <section className="flex min-w-0 flex-col">
      <div className={cn(sectionTitle, 'mb-2')}>Nova sessão neste projeto</div>
      <div className="grid grid-cols-3 gap-2.5 @max-[600px]:grid-cols-1">
        {PROVIDERS.map((id) => {
          const st = providerStatus(providers?.[id], id);
          return (
            <Tooltip key={id}>
              {/* The tooltip lives on a wrapper: a disabled button gets no hover events. */}
              <TooltipTrigger asChild>
                <span className={cn('block min-w-0', !st.ok && 'cursor-not-allowed')} tabIndex={st.ok ? undefined : 0}>
                  <button
                    type="button"
                    disabled={!st.ok}
                    onClick={() => A.openNewSession({ provider: id, cwd: project.path })}
                    className={cn(
                      'group flex w-full flex-col gap-[3px] rounded-[10px] border border-border bg-surface-1 px-3 py-2.5 text-left transition-colors outline-none hover:bg-surface-2 disabled:pointer-events-none disabled:opacity-50',
                      PROV_HOVER[id],
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2 font-semibold text-foreground">
                      <ProviderDot provider={id} />
                      <span className="min-w-0 flex-1 truncate">{PROVIDER_META[id].name}</span>
                      <Plus className={cn('size-3.5 text-faint transition-colors', PROV_PLUS[id])} />
                    </span>
                    <span className={cn('truncate pl-4 text-[11.5px]', st.level === 'warn' ? 'text-warn' : st.level === 'off' ? 'text-err' : 'text-muted-foreground')}>
                      {st.hint}
                    </span>
                  </button>
                </span>
              </TooltipTrigger>
              <TooltipContent className="max-w-[320px] whitespace-pre-line">{st.tip}</TooltipContent>
            </Tooltip>
          );
        })}
        {apiAgents.map((a) => (
          <button
            key={a.id}
            type="button"
            title={`Nova sessão com o agente de API "${a.name}" nesta pasta`}
            onClick={() => A.openNewSession({ provider: 'api', agentId: a.id, cwd: project.path })}
            className={cn('group flex w-full min-w-0 flex-col gap-[3px] rounded-[10px] border border-border bg-surface-1 px-3 py-2.5 text-left transition-colors outline-none hover:bg-surface-2', PROV_HOVER.api)}
          >
            <span className="flex min-w-0 items-center gap-2 font-semibold text-foreground">
              <ProviderDot provider="api" />
              <span className="min-w-0 flex-1 truncate">{a.name}</span>
              <Plus className={cn('size-3.5 text-faint transition-colors', PROV_PLUS.api)} />
            </span>
            <span className="truncate pl-4 text-[11.5px] text-muted-foreground">API · {a.model || 'sem modelo padrão'}</span>
          </button>
        ))}
        <button
          type="button"
          onClick={() => setApp({ apiAgentDialog: { mode: 'edit' } })}
          className="flex w-full min-w-0 items-center justify-center gap-1.5 rounded-[10px] border border-dashed border-border px-3 py-2.5 text-[12px] text-muted-foreground transition-colors outline-none hover:border-border-strong hover:text-foreground"
        >
          <Plus className="size-3.5" /> Agente de API
        </button>
      </div>
      <ProfileShortcuts project={project} />
    </section>
  );
}

// ------------------------------------------------------------------ stats

function Stat({ label, value, sub, subCls, title, wide, children }: {
  label: string; value?: string | null; sub?: string | null; subCls?: string; title?: string; wide?: boolean; children?: React.ReactNode;
}) {
  return (
    <div title={title} className={cn('min-w-0 rounded-[10px] border border-border bg-surface-1 px-3 py-2.5', wide ? 'flex-[2_1_210px]' : 'flex-[1_1_130px]')}>
      <div className="text-[11px] leading-[1.35] tracking-[.6px] text-muted-foreground uppercase">{label}</div>
      {value != null && <div className="mt-0.5 truncate font-mono text-lg font-semibold text-foreground">{value}</div>}
      {sub && <div className={cn('mt-px text-[11.5px] text-muted-foreground', subCls)}>{sub}</div>}
      {children}
    </div>
  );
}

function Stats({ list }: { list: Summary[] }) {
  const counts: Record<string, number> = { claude: 0, codex: 0, gemini: 0, api: 0, manual: 0 };
  let turns = 0; let anyTurns = false; let cost = 0; let last = 0; let busy = 0; let waiting = 0;
  for (const s of list) {
    if (s.provider in counts) counts[s.provider]++;
    if (typeof s.turns === 'number') { turns += s.turns; anyTurns = true; }
    if (typeof s.costUsd === 'number' && s.costUsd > 0) cost += s.costUsd;
    last = Math.max(last, s.updatedAt || s.createdAt || 0);
    if (BUSY_STATES.has(s.state)) busy++;
    else if (s.state === 'waiting') waiting++;
  }
  const live = [busy ? `${busy} em andamento` : null, waiting ? `${waiting} aguardando você` : null].filter(Boolean).join(' · ');
  const total = list.length;
  return (
    <div className="flex flex-wrap gap-2.5">
      <Stat label="Sessões" value={fmtNum(total)} sub={live || null} subCls={busy ? 'text-info' : waiting ? 'text-warn' : ''} />
      <Stat label="Por agente" wide>
        <div className="mt-[9px] mb-[7px] flex h-1.5 gap-0.5 overflow-hidden rounded-[3px] bg-surface-3">
          {ALL_PROVIDERS.filter((id) => counts[id]).map((id) => (
            <i key={id} className={cn('block h-full', PROV_BG[id])} style={{ width: `${(counts[id] / total) * 100}%` }} />
          ))}
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-text-2">
          {ALL_PROVIDERS.filter((id) => (id !== 'api' && id !== 'manual') || counts[id]).map((id) => (
            <span key={id} className={cn('inline-flex items-center gap-[5px] whitespace-nowrap', !counts[id] && 'opacity-45')}>
              <ProviderDot provider={id} />{PROVIDER_META[id].short}<b className="font-mono font-semibold text-foreground">{counts[id]}</b>
            </span>
          ))}
        </div>
      </Stat>
      <Stat label="Turnos" value={anyTurns ? fmtNum(turns) : '—'} />
      {cost > 0 && (
        <Stat label="Custo equivalente API" value={fmtUsd(cost)} title="Soma do custo informado pelos CLIs, calculado a preço de API (na assinatura você não paga esse valor), mais a estimativa das sessões de agentes de API (essas, sim, cobradas na sua conta da API)." />
      )}
      <Stat label="Última atividade" value={last ? ago(last) : '—'} title={last ? fullDate(last) : undefined} />
    </div>
  );
}

// ------------------------------------------------------------------ app sessions

const rowCls = 'grid w-full items-center gap-3 px-3 py-[9px] text-left text-text-2 outline-none hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:shadow-[inset_2px_0_0_var(--info)]';
const subSep = '[&>span+span]:before:mx-1.5 [&>span+span]:before:text-faint [&>span+span]:before:content-["·"]';

/** A button shown over the end of a row on hover (stable objects: the rows are memoized). */
interface RowAction { label: string; icon: ReactNode; run: (id: string) => void }
const ARCHIVE: RowAction = { label: 'Arquivar', icon: <Archive className="size-3.5" />, run: (id) => { void A.setArchived(id, true); } };
const UNARCHIVE: RowAction = { label: 'Desarquivar', icon: <ArchiveRestore className="size-3.5" />, run: (id) => { void A.setArchived(id, false); } };

const SessionRow = memo(function SessionRow({ s, rootPath, first, action, olderCount, onArchiveOlder }: { s: Summary; rootPath: string; first: boolean; action?: RowAction; olderCount?: number; onArchiveOlder?: (s: Summary) => void; v: number }) {
  const state = s.state || 'idle';
  const stateText = STATE_LABEL[state] || state;
  const showState = BUSY_STATES.has(state) || state === 'waiting' || state === 'error';
  const sub = subfolder(rootPath, homeOf(s));
  const branch = s.worktree?.branch;
  const model = modelLabel(s);
  const when = s.updatedAt || s.createdAt;
  const title = s.title || 'Sessão sem título';
  const menu = (
    <>
      <ContextMenuLabel className="max-w-60 truncate text-xs text-muted-foreground">{title}</ContextMenuLabel>
      {action && <ContextMenuItem className="text-[12.5px] py-1" onSelect={() => action.run(s.id)}>{action.icon}{action.label} esta sessão</ContextMenuItem>}
      {olderCount !== undefined && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem className="text-[12.5px] py-1" disabled={!olderCount} onSelect={() => onArchiveOlder?.(s)}>
            <Archive />Arquivar todas as sessões mais antigas que esta{olderCount ? ' (' + olderCount + ')' : ''}
          </ContextMenuItem>
        </>
      )}
    </>
  );
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
    <div className={cn('group/row relative', !first && 'border-t border-border')}>
    <button
      type="button"
      title={[title, s.worktree ? `worktree ⎇ ${s.worktree.branch}: ${s.cwd}` : s.cwd, model, stateText].filter(Boolean).join('\n')}
      onClick={() => A.selectSession(s.id)}
      className={cn(rowCls, 'grid-cols-[60px_minmax(0,1fr)_auto_58px_10px] @max-[600px]:grid-cols-[60px_minmax(0,1fr)_50px_10px]')}
    >
      <ProviderBadge provider={s.provider} className="min-w-14 justify-self-start" />
      <span className="flex min-w-0 flex-col gap-px">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-foreground">{title}</span>
          <PlanningNotesBadge count={s.planningNotes?.length || 0} />
        </span>
        {(sub || branch || model || showState) && (
          <span className={cn('flex min-w-0 text-[11.5px] whitespace-nowrap text-muted-foreground [&>span]:min-w-0 [&>span]:truncate', subSep)}>
            {sub && <span className="text-text-2">↳ {sub}</span>}
            {branch && <span className="text-info" title="Worktree do git: a sessão trabalha numa cópia própria do repositório">⎇ {branch}</span>}
            {model && <span className="shrink-[2] font-mono text-[11px]">{model}</span>}
            {showState && <span className={cn('shrink-0', state === 'waiting' ? 'text-warn' : state === 'error' ? 'text-err' : 'text-info')}>{stateText}</span>}
          </span>
        )}
      </span>
      <span className="text-right font-mono text-[11px] whitespace-nowrap text-muted-foreground @max-[600px]:hidden">
        {typeof s.turns === 'number' ? `${fmtNum(s.turns)} ${s.turns === 1 ? 'turno' : 'turnos'}` : ''}
      </span>
      <span className="text-right text-[11.5px] whitespace-nowrap text-muted-foreground" title={when ? fullDate(when) : undefined}>{when ? fmtRelative(when) : ''}</span>
      <StateDot state={state} title={stateText} className="justify-self-center" />
    </button>
    {action && (
      <button
        type="button"
        title={`${action.label} esta sessão`}
        onClick={() => action.run(s.id)}
        className="absolute top-1/2 right-2 hidden -translate-y-1/2 items-center gap-1 rounded-md border border-border bg-surface-2 px-2 py-0.5 text-[11.5px] text-text-2 outline-none group-focus-within/row:flex group-hover/row:flex hover:border-border-strong hover:text-foreground focus-visible:border-ring"
      >
        {action.icon}{action.label}
      </button>
    )}
    </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-72 text-[12.5px]">{menu}</ContextMenuContent>
    </ContextMenu>
  );
});

function SessionsSection({ list, project, liveKey }: { list: Summary[]; project: Project; liveKey: number }) {
  const sorted = useMemo(() => [...list].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)), [list]);
  const withFilter = sorted.length > FILTER_MIN;
  const [q, setQ] = useState(() => (withFilter ? filterText.get(project.id) || '' : ''));
  const query = withFilter ? q.trim() : '';
  const items = useMemo(() => (query ? sorted.filter(matcher(query, project.path)) : sorted), [sorted, query, project.path]);
  const change = (v: string) => { setQ(v); if (v) filterText.set(project.id, v); else filterText.delete(project.id); };
  const timeOf = (m: Summary) => m.updatedAt || m.createdAt || 0;
  const olderThan = (s: Summary) => sorted.filter((m) => !m.archivedAt && m.id !== s.id && (timeOf(m) < timeOf(s) || (timeOf(m) === timeOf(s) && m.id < s.id))).length;
  const onArchiveOlder = useCallback((row: Summary) => { void A.archiveOlderThan(row, sorted.map((m) => m.id)); }, [sorted]);
  return (
    <section className="flex min-w-0 flex-col">
      <div className="mb-2 flex min-h-7 items-center gap-2">
        <span className={sectionTitle}>Sessões</span>
        <span className="font-mono text-[11px] text-faint">{query ? `${items.length} de ${sorted.length}` : sorted.length}</span>
        {withFilter && <FilterInput value={q} onChange={change} label="Filtrar sessões" placeholder="Filtrar por título, modelo ou agente" />}
      </div>
      <div className="flex flex-col overflow-hidden rounded-[10px] border border-border bg-surface-1">
        {!items.length && (
          <div className="px-3 py-4 text-center text-[12.5px] text-muted-foreground">
            {sorted.length ? `Nenhuma sessão corresponde a “${query}”.` : 'Todas as sessões deste projeto estão arquivadas.'}
          </div>
        )}
        {items.map((s, i) => <SessionRow key={s.id} s={s} rootPath={project.path} first={i === 0} action={ARCHIVE} olderCount={olderThan(s)} onArchiveOlder={onArchiveOlder} v={liveKey} />)}
      </div>
    </section>
  );
}

/** Archived sessions: out of the sidebar; open one from here, or bring it back. */
function ArchivedSection({ list, project, liveKey }: { list: Summary[]; project: Project; liveKey: number }) {
  const [open, setOpen] = useState(() => archivedOpen.has(project.id));
  const sorted = useMemo(() => [...list].sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0)), [list]);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) archivedOpen.add(project.id); else archivedOpen.delete(project.id);
  };
  return (
    <section className="flex min-w-0 flex-col" data-section="archived">
      <div className="mb-2 flex min-h-7 flex-wrap items-center gap-2">
        <span className={sectionTitle}>Arquivadas</span>
        <span className="font-mono text-[11px] text-faint">{sorted.length}</span>
        <span className="text-[11.5px] text-faint">fora da barra lateral · voltam ao desarquivar ou ao enviar uma mensagem nelas</span>
        <Button size="sm" variant="outline" className="ml-auto h-7 text-xs" aria-expanded={open} onClick={toggle}>{open ? 'Ocultar' : 'Mostrar'}</Button>
      </div>
      {open && (
        <div className="flex flex-col overflow-hidden rounded-[10px] border border-border bg-surface-1">
          {sorted.map((s, i) => <SessionRow key={s.id} s={s} rootPath={project.path} first={i === 0} action={UNARCHIVE} v={liveKey} />)}
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ external CLI sessions

const ExternalRow = memo(function ExternalRow({ s, rootPath, first }: { s: ExternalSession; rootPath: string; first: boolean; v: number }) {
  const sub = subfolder(rootPath, s.cwd);
  const when = s.updatedAt || s.createdAt;
  const title = s.title || 'Sessão sem título';
  const bits = [s.model, s.gitBranch ? `⎇ ${s.gitBranch}` : null, s.source].filter(Boolean) as string[];
  return (
    <button
      type="button"
      title={[title, s.cwd, `id: ${s.nativeId}`, s.inUse ? 'Em uso agora em outro lugar — abrir cria uma cópia (fork).' : null].filter(Boolean).join('\n')}
      onClick={() => A.openExternal(s)}
      className={cn(rowCls, 'grid-cols-[60px_minmax(0,1fr)_auto_58px_auto] @max-[600px]:grid-cols-[60px_minmax(0,1fr)_50px_auto]', !first && 'border-t border-border')}
    >
      <ProviderBadge provider={s.provider} className="min-w-14 justify-self-start" />
      <span className="flex min-w-0 flex-col gap-px">
        <span className="truncate text-foreground">{title}</span>
        {(sub || bits.length > 0) && (
          <span className={cn('flex min-w-0 text-[11.5px] whitespace-nowrap text-muted-foreground [&>span]:min-w-0 [&>span]:truncate', subSep)}>
            {sub && <span className="text-text-2">↳ {sub}</span>}
            {bits.map((b) => <span key={b} className="shrink-[2] font-mono text-[11px]">{b}</span>)}
          </span>
        )}
      </span>
      <span className="inline-flex items-center justify-end gap-1.5 font-mono text-[11px] whitespace-nowrap text-muted-foreground @max-[600px]:hidden">
        {s.inUse && <span className="rounded-full bg-warn/20 px-1.5 font-sans text-[10.5px] text-warn">em uso</span>}
        {s.messageCount ? `${fmtNum(s.messageCount)} msgs` : ''}
      </span>
      <span className="text-right text-[11.5px] whitespace-nowrap text-muted-foreground" title={when ? fullDate(when) : undefined}>{when ? fmtRelative(when) : ''}</span>
      <span className={cn('text-[11.5px] whitespace-nowrap', s.importedId ? 'text-muted-foreground' : 'text-info')}>{s.importedId ? 'abrir' : 'continuar →'}</span>
    </button>
  );
});

function ExternalSection({ ext, project, scrollEl, now }: { ext: ExternalState; project: Project; scrollEl: HTMLElement | null; now: number }) {
  const pid = project.id;
  const all = useMemo(() => [...(ext.sessions || [])].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)), [ext.sessions]);
  const imported = all.filter((s) => s.importedId).length;
  const [q, setQ] = useState(() => extFilter.get(pid) || '');
  const [showAll, setShowAll] = useState(() => extExpanded.has(pid));
  const query = all.length > EXT_PAGE ? q.trim() : '';
  const items = useMemo(() => (query ? all.filter(matcher(query, project.path)) : all), [all, query, project.path]);
  const shown = showAll || query ? items : items.slice(0, EXT_PAGE);
  const change = (v: string) => { setQ(v); if (v) extFilter.set(pid, v); else extFilter.delete(pid); };
  const errors = Object.entries(ext.errors || {}).filter(([, msg]) => msg);

  let body: React.ReactNode;
  if (ext.loading && !all.length) body = <div className="px-3 py-4 text-center text-[12.5px] text-muted-foreground">Lendo o histórico do Claude Code e do Codex desta pasta…</div>;
  else if (!all.length) body = <div className="px-3 py-4 text-center text-[12.5px] text-muted-foreground">Nenhuma sessão do Claude Code ou do Codex nesta pasta.</div>;
  else {
    body = (
      <>
        <div className="flex flex-col overflow-hidden rounded-[10px] border border-border bg-surface-1">
          {!items.length && <div className="px-3 py-4 text-center text-[12.5px] text-muted-foreground">Nenhuma sessão corresponde a “{query}”.</div>}
          {shown.length > VIRTUAL_MIN && scrollEl ? (
            <Virtuoso
              customScrollParent={scrollEl}
              data={shown}
              computeItemKey={(_, s) => `${s.provider}:${s.nativeId}`}
              itemContent={(i, s) => <ExternalRow s={s} rootPath={project.path} first={i === 0} v={now} />}
            />
          ) : shown.map((s, i) => <ExternalRow key={`${s.provider}:${s.nativeId}`} s={s} rootPath={project.path} first={i === 0} v={now} />)}
        </div>
        {!query && items.length > shown.length && (
          <div>
            <Button size="sm" variant="outline" className="mt-2 h-7 text-xs" onClick={() => { extExpanded.add(pid); setShowAll(true); }}>
              Mostrar todas ({items.length})
            </Button>
          </div>
        )}
      </>
    );
  }

  return (
    <section className="flex min-w-0 flex-col">
      <div className="mb-2 flex min-h-7 flex-wrap items-center gap-2">
        <span className={sectionTitle}>Sessões nos CLIs</span>
        <span className="font-mono text-[11px] text-faint">
          {ext.loading ? 'procurando…' : `${all.length}${imported ? ` · ${imported} já no app` : ''}`}
        </span>
        <span className="text-[11.5px] text-faint">criadas no Claude Code / Codex, fora deste app</span>
        {all.length > EXT_PAGE && <FilterInput value={q} onChange={change} label="Filtrar sessões dos CLIs" placeholder="Filtrar sessões dos CLIs" />}
        <Button
          size="icon-sm"
          variant="ghost"
          className={cn('size-7', all.length <= EXT_PAGE && 'ml-auto')}
          title="Procurar de novo"
          aria-label="Procurar de novo"
          disabled={!!ext.loading}
          onClick={() => A.loadExternal(pid, true)}
        >
          <RefreshCw className={cn('size-3.5', ext.loading && 'animate-spin')} />
        </Button>
      </div>
      {errors.map(([prov, msg]) => (
        <div key={prov} className="mt-1 mb-2 text-xs text-warn">{PROVIDER_META[prov]?.short || prov}: {msg}</div>
      ))}
      {body}
    </section>
  );
}

// ------------------------------------------------------------------ page

function ProjectHome({ project }: { project: Project }) {
  const metas = useApp((s) => s.metas);
  const projects = useApp((s) => s.projects);
  const listTick = useApp((s) => s.listTick);
  const providers = useApp((s) => s.providers);
  const ext = useApp((s) => s.external[project.id]);
  const now = useNow(30000);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);

  // Scan the CLIs' history for this folder (cached for 30 s by the action; skip if a scan runs).
  useEffect(() => {
    if (!getApp().external[project.id]?.loading) A.loadExternal(project.id);
  }, [project.id]);

  const list = useMemo<Summary[]>(() => metas
    .filter((m) => projectFor(homeOf(m), projects)?.id === project.id)
    .map((m) => {
      const st = sessions.get(m.id);
      return { ...m, state: st?.permissions?.length ? 'waiting' : st?.status?.state || (m.running ? 'running' : 'idle') };
    }),
  // listTick: live session states changed.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [metas, projects, project.id, listTick]);
  const current = useMemo(() => list.filter((s) => !s.archivedAt), [list]);
  const archived = useMemo(() => list.filter((s) => s.archivedAt), [list]);

  return (
    <div ref={setScrollEl} className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="@container mx-auto flex max-w-[920px] flex-col gap-6 px-6 pt-[26px] pb-10 text-text-2">
        <Header project={project} />
        <NewSessionButtons project={project} providers={providers} />
        {list.length ? (
          <>
            <Stats list={list} />
            <SessionsSection list={current} project={project} liveKey={listTick * 1e6 + now} />
            {archived.length > 0 && <ArchivedSection list={archived} project={project} liveKey={listTick * 1e6 + now} />}
          </>
        ) : (
          <div className="rounded-[10px] border border-dashed border-border-strong px-5 py-[26px] text-center text-muted-foreground">
            <div className="mb-1 font-semibold text-text-2">Nenhuma sessão do app neste projeto ainda</div>
            <p className="mx-auto max-w-[470px] text-[12.5px]">
              Escolha um agente acima para começar a trabalhar nesta pasta, ou abra abaixo uma sessão que você já tem no Claude Code ou no Codex.
              Sessões abertas aqui ou em qualquer subpasta entram no projeto automaticamente.
            </p>
          </div>
        )}
        <ExternalSection key={project.id} ext={ext || EMPTY_EXT} project={project} scrollEl={scrollEl} now={now} />
      </div>
    </div>
  );
}

export function ProjectPage() {
  const project = useActiveProject();
  if (!project) return null;
  return <ProjectHome key={project.id} project={project} />;
}

