// Left sidebar, the whole workspace: brand, the workspace bar (agents, skills, terminals: WorkspaceBar),
// "Nova sessão", the project tree and,
// below it, "Atividade" (latest news across projects) or "Tarefas" (what the app runs: CLI updates,
// skills…), split vertically; the split and the tab are remembered.
// What belongs to the open session or project (work, files, details) is on the right panel.
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import { BookOpen, Loader2, ArrowDownAZ, ChevronsDownUp, ChevronsUpDown, Clock, Plus, Search, Settings } from 'lucide-react';
import { cn } from '@/lib/utils';
import { api } from '@/store/api';
import { getApp, setApp, useApp, useSidebarTab } from '@/store/app-store';
import * as A from '@/store/actions';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { openKb } from '@/features/knowledge/kb-store';
import { openSearch } from '@/features/search/search-store';
import { ThemeMenu } from '@/features/theme/ThemeMenu';
import { useWithShortcut } from '@/features/shortcuts/keymap';
import { IconButton, SectionTitle } from './IconButton';
import { ProjectTree, setOrphansOpen, useOrphansOpen } from './ProjectTree';
import { ActivityList, ActivityPills } from './ActivityList';
import { TasksPanel, useTasksBadge } from '@/features/tasks/TasksPanel';
import { WorkspaceBar } from './WorkspaceBar';

/** The tabs over the sidebar's lower part, with each one's counters. */
function LowerTabs({ tab }: { tab: 'activity' | 'tasks' }) {
  const badge = useTasksBadge();
  // Same look as the right panel's tabs (Inspector PanelTabs): the active one underlined.
  const btn = (on: boolean) => cn(
    'flex h-full shrink-0 items-center gap-1.5 px-3 text-[12.5px] text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground',
    on && 'text-foreground shadow-[inset_0_-2px_0_var(--info)]',
  );
  return (
    <div role="tablist" aria-label="Atividade e tarefas" className="flex h-8 shrink-0 items-stretch border-b border-border pr-2.5 pl-0.5">
      <button type="button" role="tab" aria-selected={tab === 'activity'} className={btn(tab === 'activity')} onClick={() => A.setSidebarTab('activity')}>
        Atividade
      </button>
      <button type="button" role="tab" aria-selected={tab === 'tasks'} className={btn(tab === 'tasks')} onClick={() => A.setSidebarTab('tasks')}>
        Tarefas
        {badge.running ? <Loader2 className="size-3 animate-spin text-info" aria-label="tarefa em andamento" /> : null}
        {badge.updates ? (
          <span className="rounded bg-warn/15 px-1 text-[10.5px] leading-4 font-medium text-warn" title={badge.updates === 1 ? '1 atualização de CLI disponível' : `${badge.updates} atualizações de CLI disponíveis`}>
            {badge.updates}
          </span>
        ) : null}
      </button>
      {/* Fixed height; the counters only fill the space to the right of the titles. */}
      {tab === 'activity' && <span className="flex min-w-0 flex-1 items-center justify-end gap-1 overflow-hidden pl-2"><ActivityPills /></span>}
    </div>
  );
}

/** Expands every project (and the "Sem projeto" group), or collapses them all if all are open. */
function setAllExpanded(open: boolean) {
  const ids = open ? getApp().projects.map((p) => p.id) : [];
  setApp({ expanded: ids });
  setOrphansOpen(open);
  api.setSettings({ expandedProjects: ids }).catch(() => {});
}

function ProjectsHeader() {
  const sort = useApp((s) => s.projectSort);
  const anyOpen = useApp((s) => s.projects.some((p) => s.expanded.includes(p.id)));
  const hasProjects = useApp((s) => s.projects.length > 0);
  const orphansOpen = useOrphansOpen();
  const collapse = anyOpen || (!hasProjects && orphansOpen);
  const byActivity = sort === 'activity';
  return (
    <SectionTitle title="Projetos">
      <IconButton
        tip={byActivity
          ? 'Ordenado por atividade recente (último evento de uma sessão) — clique para ordenar por nome'
          : 'Ordenado por nome — clique para ordenar por atividade recente'}
        onClick={() => A.setProjectSort(byActivity ? 'name' : 'activity')}
      >
        {byActivity ? <Clock /> : <ArrowDownAZ />}
      </IconButton>
      <IconButton tip={collapse ? 'Recolher todos' : 'Expandir todos'} onClick={() => setAllExpanded(!collapse)}>
        {collapse ? <ChevronsDownUp /> : <ChevronsUpDown />}
      </IconButton>
      <IconButton tip="Abrir uma pasta como projeto" onClick={() => A.addProjectFromFolder()}>
        <Plus />
      </IconButton>
    </SectionTitle>
  );
}

export function Sidebar() {
  const lowerTab = useSidebarTab();
  const layout = useDefaultLayout({ id: 'mw-sidebar-activity' });
  const newTip = useWithShortcut('Nova sessão', 'session.new');
  const searchTip = useWithShortcut('Buscar em todas as conversas', 'search.all');
  const settingsTip = useWithShortcut('Configurações', 'settings.open');
  return (
    <aside className="flex h-full min-h-0 flex-col overflow-hidden bg-sidebar text-foreground">
      <div className="shrink-0 px-3 pt-3 pb-2.5">
        <div className="flex items-center gap-2 text-sm font-semibold tracking-[.2px]">
          <span className="text-info">◆</span> Meu Workspace
          <ThemeMenu className="ml-auto" />
          <IconButton tip={settingsTip} onClick={() => A.openSettings()}>
            <Settings />
          </IconButton>
        </div>
        <WorkspaceBar />
      </div>
      <div className="flex shrink-0 gap-1.5 px-3 pb-2.5">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="sm" className="h-8 min-w-0 flex-1" onClick={() => A.openNewSession()}>
              <Plus /> Nova sessão
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">{newTip}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="sm" variant="secondary" className="h-8 px-2.5" onClick={() => openSearch()} aria-label="Buscar em todas as conversas">
              <Search />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">{searchTip}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="sm" variant="secondary" className="h-8 px-2.5" onClick={() => openKb()} aria-label="Base de conhecimento">
              <BookOpen />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">Base de conhecimento</TooltipContent>
        </Tooltip>
      </div>
      <Group
        orientation="vertical"
        id="mw-sidebar-activity"
        className="min-h-0 flex-1"
        defaultLayout={layout.defaultLayout}
        onLayoutChanged={layout.onLayoutChanged}
      >
        <Panel id="sb-projects" defaultSize="66%" minSize="60px">
          <div className="flex h-full min-h-0 flex-col">
            <ProjectsHeader />
            <ProjectTree />
          </div>
        </Panel>
        <Separator className="relative h-px bg-border transition-colors after:absolute after:inset-x-0 after:-top-1 after:-bottom-1 hover:bg-primary/60 data-[separator=active]:bg-primary" />
        <Panel id="sb-activity" minSize="60px">
          <div className="flex h-full min-h-0 flex-col">
            <LowerTabs tab={lowerTab} />
            {lowerTab === 'tasks' ? <TasksPanel /> : <ActivityList />}
          </div>
        </Panel>
      </Group>
    </aside>
  );
}
